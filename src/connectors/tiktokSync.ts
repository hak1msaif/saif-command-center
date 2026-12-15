/**
 * TikTok sync (Display API): account reconciliation, account gauges, video discovery and public counters
 * → publications + append-only metric_observations. No reach / watch time / retention exists in this API.
 */
import type pg from "pg";
import { getMetric } from "../platforms/registry.ts";
import { bucketOf, observationDedupeKey } from "../metrics/dedupe.ts";
import { recordQuotaUse } from "./quota.ts";
import { describe } from "./http.ts";
import type { TikTokClient, TikTokVideo } from "./tiktok.ts";

export interface TikTokSyncOptions {
  /** newest videos to discover via /v2/video/list/ */
  videoLimit: number;
  now?: Date;
}

export interface TikTokSyncSummary {
  accountId: string;
  username: string | null;
  videos: { seen: number; inserted: number; updated: number };
  observations: number;
  calls: number;
}

/** Documented TTL of cover_image_url CDN links. Refresh with /v2/video/query/ before it lapses. */
export const COVER_TTL_MS = 6 * 3_600_000;
const PROVISIONAL_HOURS = 48;
const VIDEO_COUNTERS: Array<[keyof TikTokVideo, string]> = [
  ["view_count", "views"], ["like_count", "likes"], ["comment_count", "comments"], ["share_count", "shares"],
];
const ACCOUNT_GAUGES = ["follower_count", "following_count", "likes_count", "video_count"];

export async function syncTikTok(db: pg.ClientBase, client: TikTokClient, o: TikTokSyncOptions): Promise<TikTokSyncSummary> {
  const now = o.now ?? new Date();
  const user = await client.user();
  const username = typeof user.username === "string" ? user.username : null;

  const acct = await db.query(
    `INSERT INTO social_accounts (platform, platform_account_id, handle, display_name, account_type, profile_url)
     VALUES ('tiktok',$1,$2,$3,'personal',$4)
     ON CONFLICT (platform, platform_account_id) DO UPDATE SET handle=EXCLUDED.handle,
       display_name=COALESCE(EXCLUDED.display_name, social_accounts.display_name),
       profile_url=COALESCE(EXCLUDED.profile_url, social_accounts.profile_url)
     RETURNING id`,
    [user.open_id, username ?? user.open_id, (user.display_name as string) ?? null, (user.profile_deep_link as string) ?? null],
  );
  const accountId: string = acct.rows[0].id;

  const bucket = bucketOf(now, 60);
  let obs = 0;
  const insertObs = async (publicationId: string | null, metric: string, value: number, quality: string) => {
    const def = getMetric("tiktok", "tiktok_display", metric);
    if (!def) throw new Error(`metric ${metric} missing from registry`);
    const key = observationDedupeKey({
      platform: "tiktok", socialAccountId: accountId, publicationId, metricName: metric, source: "tiktok_display_api", bucketTime: bucket,
    });
    const r = await db.query(
      `INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, native_name, kind, value, observed_at,
         source, provider_detail, quality, dedupe_key)
       VALUES ('tiktok',$1,$2,$3,$4,$5,$6,$7,'tiktok_display_api','tiktok_display v2',$8,$9) ON CONFLICT (dedupe_key) DO NOTHING`,
      [accountId, publicationId, metric, def.nativeName, def.kind, value, now, quality, key],
    );
    obs += r.rowCount ?? 0;
  };

  for (const g of ACCOUNT_GAUGES) {
    const v = user[g];
    if (typeof v === "number") await insertObs(null, `account_${g}`, v, "ok");
  }

  const listed = await client.listVideosPaged(o.videoLimit);
  const videos = listed.videos;
  const partialError = listed.error ? `video list stopped after ${videos.length} videos: ${describe(listed.error)}` : null;
  let inserted = 0;
  let updated = 0;
  for (const v of videos) {
    const r = await db.query(
      `INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, caption, title, permalink,
                                 thumbnail_url, thumbnail_fetched_at, thumbnail_expires_at, duration_ms, published_at)
       VALUES ($1,'tiktok',$2,'video',$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (platform, platform_media_id) DO UPDATE SET
         caption = COALESCE(EXCLUDED.caption, publications.caption),
         title = COALESCE(EXCLUDED.title, publications.title),
         permalink = COALESCE(EXCLUDED.permalink, publications.permalink),
         thumbnail_url = COALESCE(EXCLUDED.thumbnail_url, publications.thumbnail_url),
         thumbnail_fetched_at = COALESCE(EXCLUDED.thumbnail_fetched_at, publications.thumbnail_fetched_at),
         thumbnail_expires_at = COALESCE(EXCLUDED.thumbnail_expires_at, publications.thumbnail_expires_at),
         duration_ms = COALESCE(EXCLUDED.duration_ms, publications.duration_ms),
         published_at = COALESCE(publications.published_at, EXCLUDED.published_at),
         deleted_on_platform_at = NULL
       RETURNING id, (xmax = 0) AS inserted`,
      [
        accountId, v.id, v.video_description || null, v.title || null, v.share_url ?? null,
        v.cover_image_url ?? null, v.cover_image_url ? now : null, v.cover_image_url ? new Date(now.getTime() + COVER_TTL_MS) : null,
        typeof v.duration === "number" ? Math.round(v.duration * 1000) : null, new Date(v.create_time * 1000),
      ],
    );
    if (r.rows[0].inserted) inserted++;
    else updated++;
    const ageH = (now.getTime() - v.create_time * 1000) / 3_600_000;
    const quality = ageH < PROVISIONAL_HOURS ? "provisional" : "ok";
    for (const [field, metric] of VIDEO_COUNTERS) {
      const val = v[field];
      if (typeof val === "number") await insertObs(r.rows[0].id, metric, val, quality);
    }
  }

  await recordQuotaUse(db, "tiktok_display", "minute", now, client.calls, 600);
  await db.query(
    "UPDATE platform_integrations SET status='active', last_sync_at=$2, consecutive_failures=0, last_error=$3 WHERE social_account_id=$1 AND provider='tiktok_display'",
    [accountId, now, partialError],
  );
  await db.query(
    "INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('connector:tiktok','sync','social_account',$1,$2)",
    [accountId, JSON.stringify({ videos: videos.length, partial: partialError, inserted, updated, observations: obs, calls: client.calls })],
  );
  return { accountId, username, videos: { seen: videos.length, inserted, updated }, observations: obs, calls: client.calls, ...(partialError ? { error: partialError } : {}) };
}
