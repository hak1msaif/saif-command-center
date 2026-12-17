/**
 * Instagram sync: account reconciliation, media discovery, media insights, account totals → append-only observations.
 */
import type pg from "pg";
import { getMetric } from "../platforms/registry.ts";
import { bucketOf, observationDedupeKey } from "../metrics/dedupe.ts";
import { describe } from "./http.ts";
import { type InstagramClient, type IgMedia, GRAPH_VERSION, mediaKindOf } from "./instagram.ts";

export interface IgSyncOptions {
  /** how many of the newest media items to discover/update */
  mediaLimit: number;
  /** of those, how many newest get insights calls (insights cost one call each) */
  insightsLimit: number;
  now?: Date;
  /** skip account-level totals (e.g. when testing) */
  skipAccountTotals?: boolean;
  /** Instagram-login tokens only: refresh to learn/extend lifetime (the caller must persist the new token) */
  allowTokenRefresh?: boolean;
  /** complete UTC days of account totals to fetch (default 1 = yesterday). Days already stored as final are skipped. */
  accountDays?: number;
}

export interface IgSyncSummary {
  accountId: string;
  username: string;
  reconciledPlaceholder: boolean;
  token: { valid: boolean; expiresAt: string | null; neverExpires: boolean; refreshed: boolean; note?: string; scopes: string[] };
  media: { seen: number; inserted: number; updated: number };
  insights: { mediaQueried: number; observations: number; rejectedMetrics: Record<string, number>; failures: string[] };
  account: { observations: number; error?: string };
  calls: number;
  rateLimitUsagePct: number | null;
}

const ACCOUNT_TOTAL_METRICS = ["reach", "views", "accounts_engaged", "total_interactions", "likes", "comments", "shares", "saves", "replies", "reposts"];
const PROVISIONAL_HOURS = 48;
/** Account insights for a day keep changing for ~2 days; after that a day is stored once as final. */
const ACCOUNT_SETTLE_HOURS = 48;
/** Meta accepts follow_type for all three (views rejects follower_type with #100). Buzzfy labels its views split follower_type. */
const ACCOUNT_BREAKDOWNS: Array<[string, string]> = [["views", "follow_type"], ["reach", "follow_type"], ["follows_and_unfollows", "follow_type"]];

export async function syncInstagram(db: pg.ClientBase, client: InstagramClient, o: IgSyncOptions): Promise<IgSyncSummary> {
  const now = o.now ?? new Date();
  const provider = client.flavor === "instagram" ? "instagram_login" : "instagram_facebook_login";
  const token = await client.checkToken(now, { allowRefresh: o.allowTokenRefresh ?? true });
  if (!token.valid) throw new Error(`Instagram token is invalid or expired: ${token.note ?? ""}`);

  const acct = await client.account();
  // Reconcile: real id row > placeholder created by an import (same handle) > new row.
  let reconciledPlaceholder = false;
  let accountId: string;
  const real = await db.query("SELECT id FROM social_accounts WHERE platform='instagram' AND platform_account_id=$1", [acct.id]);
  if (real.rowCount) {
    accountId = real.rows[0].id;
  } else {
    const ph = await db.query(
      "UPDATE social_accounts SET platform_account_id=$1, id_is_placeholder=false WHERE platform='instagram' AND id_is_placeholder AND lower(handle)=lower($2) RETURNING id",
      [acct.id, acct.username],
    );
    if (ph.rowCount) {
      accountId = ph.rows[0].id;
      reconciledPlaceholder = true;
    } else {
      accountId = (
        await db.query("INSERT INTO social_accounts (platform, platform_account_id, handle, account_type) VALUES ('instagram',$1,$2,'creator') RETURNING id", [acct.id, acct.username])
      ).rows[0].id;
    }
  }
  await db.query(
    `INSERT INTO platform_integrations (social_account_id, provider, status, api_version, access_expires_at, last_refreshed_at, last_sync_at, consecutive_failures, last_error)
     VALUES ($1,$2,'active',$3,$4,$5,$6,0,NULL)
     ON CONFLICT (social_account_id, provider) DO UPDATE SET status='active', api_version=EXCLUDED.api_version,
       access_expires_at=EXCLUDED.access_expires_at, last_refreshed_at=COALESCE(EXCLUDED.last_refreshed_at, platform_integrations.last_refreshed_at),
       last_sync_at=EXCLUDED.last_sync_at, consecutive_failures=0, last_error=NULL`,
    [accountId, provider, GRAPH_VERSION, token.expiresAt, token.refreshed ? now : null, now],
  );

  const bucket = bucketOf(now, 60);
  let obsCount = 0;
  const insertObs = async (p: { publicationId: string | null; metric: string; value: number; quality: string; intervalStart?: Date; intervalEnd?: Date; bucketTime?: Date; breakdown?: Record<string, string> }) => {
    const def = getMetric("instagram", "instagram_login", p.metric);
    if (!def) throw new Error(`metric ${p.metric} missing from registry`);
    const key = observationDedupeKey({
      platform: "instagram", socialAccountId: accountId, publicationId: p.publicationId, metricName: p.metric, source: "instagram_api",
      bucketTime: p.bucketTime ?? p.intervalStart ?? bucket, intervalStart: p.intervalStart, intervalEnd: p.intervalEnd, breakdown: p.breakdown,
    });
    const r = await db.query(
      `INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, native_name, kind, value, observed_at,
         interval_start, interval_end, source, provider_detail, quality, dedupe_key, breakdown)
       VALUES ('instagram',$1,$2,$3,$4,$5,$6,$7,$8,$9,'instagram_api',$10,$11,$12,$13) ON CONFLICT (dedupe_key) DO NOTHING`,
      [accountId, p.publicationId, p.metric, def.nativeName, def.kind, p.value, now, p.intervalStart ?? null, p.intervalEnd ?? null, `${provider} ${GRAPH_VERSION}`, p.quality, key, JSON.stringify(p.breakdown ?? {})],
    );
    obsCount += r.rowCount ?? 0;
  };

  if (typeof acct.followers_count === "number") {
    await insertObs({ publicationId: null, metric: "account_followers_count", value: acct.followers_count, quality: "ok" });
  }

  // Media discovery
  const media: IgMedia[] = await client.listMedia({ limit: o.mediaLimit });
  const pubIds = new Map<string, string>();
  let inserted = 0;
  let updated = 0;
  for (const m of media) {
    const kind = mediaKindOf(m);
    const r = await db.query(
      `INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, media_product_type, caption, permalink,
                                 thumbnail_url, thumbnail_fetched_at, published_at, shared_to_feed, shared_to_feed_seen_at,
                                 video_url, video_url_seen_at)
       VALUES ($1,'instagram',$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $10::boolean IS NULL THEN NULL ELSE $11::timestamptz END,
               $12, CASE WHEN $12::text IS NULL THEN NULL ELSE $11::timestamptz END)
       ON CONFLICT (platform, platform_media_id) DO UPDATE SET
         media_product_type = EXCLUDED.media_product_type,
         shared_to_feed = COALESCE(EXCLUDED.shared_to_feed, publications.shared_to_feed),
         shared_to_feed_seen_at = COALESCE(EXCLUDED.shared_to_feed_seen_at, publications.shared_to_feed_seen_at),
         video_url = COALESCE(EXCLUDED.video_url, publications.video_url),
         video_url_seen_at = COALESCE(EXCLUDED.video_url_seen_at, publications.video_url_seen_at),
         caption = COALESCE(EXCLUDED.caption, publications.caption),
         permalink = COALESCE(EXCLUDED.permalink, publications.permalink),
         thumbnail_url = COALESCE(EXCLUDED.thumbnail_url, publications.thumbnail_url),
         thumbnail_fetched_at = COALESCE(EXCLUDED.thumbnail_fetched_at, publications.thumbnail_fetched_at),
         published_at = COALESCE(publications.published_at, EXCLUDED.published_at)
       RETURNING id, (xmax = 0) AS inserted`,
      [
        accountId, m.id, kind, m.media_product_type ?? null, m.caption ?? null, m.permalink ?? null,
        m.thumbnail_url ?? (m.media_type !== "VIDEO" ? m.media_url : null) ?? null, m.thumbnail_url || m.media_url ? now : null, new Date(m.timestamp),
        typeof m.is_shared_to_feed === "boolean" ? m.is_shared_to_feed : null, now,
        // The playable file (expires within days). Kept server-side only, for reading the duration; never shown.
        m.media_type === "VIDEO" && m.media_url && /^https:\/\//.test(m.media_url) ? m.media_url : null,
      ],
    );
    pubIds.set(m.id, r.rows[0].id);
    if (r.rows[0].inserted) inserted++;
    else updated++;
  }

  // Insights for the newest N
  const rejectedMetrics: Record<string, number> = {};
  const failures: string[] = [];
  let mediaQueried = 0;
  const beforeInsights = obsCount;
  for (const m of media.slice(0, o.insightsLimit)) {
    const pid = pubIds.get(m.id)!;
    const ageH = (now.getTime() - new Date(m.timestamp).getTime()) / 3_600_000;
    const quality = ageH < PROVISIONAL_HOURS ? "provisional" : "ok";
    try {
      const { values, rejected } = await client.mediaInsights(m.id, mediaKindOf(m));
      mediaQueried++;
      for (const r of rejected) rejectedMetrics[r] = (rejectedMetrics[r] ?? 0) + 1;
      for (const [metric, value] of Object.entries(values)) await insertObs({ publicationId: pid, metric, value, quality });
    } catch (e) {
      failures.push(`${m.id}: ${describe(e)}`);
    }
  }
  const insightObs = obsCount - beforeInsights;
  // Media-field counters for items without insights this run
  for (const m of media.slice(o.insightsLimit)) {
    const pid = pubIds.get(m.id)!;
    if (typeof m.like_count === "number") await insertObs({ publicationId: pid, metric: "likes", value: m.like_count, quality: "ok" });
    if (typeof m.comments_count === "number") await insertObs({ publicationId: pid, metric: "comments", value: m.comments_count, quality: "ok" });
  }

  // Account totals per complete UTC day. Days older than the settling window are stored once as final ('ok');
  // recent days are re-read each run as new provisional observations (never overwritten).
  const account: IgSyncSummary["account"] = { observations: 0 };
  if (!o.skipAccountTotals) {
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const before = obsCount;
    const errors: string[] = [];
    for (let d = 1; d <= Math.max(1, o.accountDays ?? 1); d++) {
      const start = new Date(today - d * 86_400_000);
      const end = new Date(start.getTime() + 86_400_000);
      const settled = now.getTime() - end.getTime() > ACCOUNT_SETTLE_HOURS * 3_600_000;
      if (settled) {
        const have = await db.query(
          "SELECT 1 FROM metric_observations WHERE social_account_id=$1 AND metric_name='account_views' AND source='instagram_api' AND interval_start=$2 AND quality='ok' AND breakdown='{}'::jsonb LIMIT 1",
          [accountId, start],
        );
        if (have.rowCount) continue;
      }
      const quality = settled ? "ok" : "provisional";
      const bucketTime = settled ? start : bucket;
      try {
        const totals = await client.accountTotals(ACCOUNT_TOTAL_METRICS, start, end);
        for (const [name, v] of Object.entries(totals)) {
          await insertObs({ publicationId: null, metric: `account_${name}`, value: v, quality, intervalStart: start, intervalEnd: end, bucketTime });
        }
        for (const [metric, dim] of ACCOUNT_BREAKDOWNS) {
          try {
            const split = await client.accountBreakdown(metric, dim, start, end);
            for (const [k, v] of Object.entries(split)) {
              await insertObs({ publicationId: null, metric: `account_${metric}`, value: v, quality, intervalStart: start, intervalEnd: end, bucketTime, breakdown: { [dim]: k } });
            }
          } catch (e) {
            errors.push(`${start.toISOString().slice(0, 10)} ${metric}/${dim}: ${describe(e)}`);
          }
        }
      } catch (e) {
        errors.push(`${start.toISOString().slice(0, 10)}: ${describe(e)}`);
      }
    }
    if (errors.length) account.error = errors.slice(0, 3).join(" | ") + (errors.length > 3 ? ` (+${errors.length - 3} more)` : "");
    account.observations = obsCount - before;
  }

  await db.query(
    `INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('connector:instagram','sync','social_account',$1,$2)`,
    [accountId, JSON.stringify({ media: media.length, inserted, updated, observations: obsCount, calls: client.calls, failures: failures.length })],
  );
  if (failures.length) {
    await db.query("UPDATE platform_integrations SET last_error=$3 WHERE social_account_id=$1 AND provider=$2", [accountId, provider, failures.slice(0, 5).join(" | ")]);
  }
  return {
    accountId,
    username: acct.username,
    reconciledPlaceholder,
    token: { valid: token.valid, expiresAt: token.expiresAt?.toISOString() ?? null, neverExpires: token.neverExpires, refreshed: token.refreshed, note: token.note, scopes: token.scopes },
    media: { seen: media.length, inserted, updated },
    insights: { mediaQueried, observations: insightObs, rejectedMetrics, failures },
    account,
    calls: client.calls,
    rateLimitUsagePct: client.usage?.maxPercent ?? null,
  };
}
