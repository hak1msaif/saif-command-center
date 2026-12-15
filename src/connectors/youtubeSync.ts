/**
 * YouTube sync: channel reconciliation, upload discovery + public counters (Data API) and daily per-video
 * Analytics intervals for the newest uploads → publications + append-only metric_observations.
 */
import type pg from "pg";
import { getMetric, type Provider } from "../platforms/registry.ts";
import { bucketOf, observationDedupeKey } from "../metrics/dedupe.ts";
import { describe } from "./http.ts";
import { pacificMidnight, quotaRemaining, recordQuotaUse } from "./quota.ts";
import { DAILY_QUOTA, type YouTubeClient } from "./youtube.ts";

export interface YtSyncOptions {
  /** newest uploads to discover and refresh counters for */
  videoLimit: number;
  /** of those, how many newest get daily Analytics reports */
  analyticsLimit: number;
  /** days of daily Analytics to (re)fetch, ending yesterday (Pacific) */
  analyticsDays: number;
  /** fetch each video's full daily history from its publish day, incrementally: days already stored as final are
   *  skipped and only the latency window (last ~3 days) is re-fetched. Overrides analyticsDays. */
  fullHistory?: boolean;
  now?: Date;
  /** stop before spending Data API units below this reserve */
  quotaReserve?: number;
}

export interface YtSyncSummary {
  accountId: string;
  channelTitle: string;
  videos: { seen: number; inserted: number; updated: number };
  observations: { data: number; analytics: number };
  analyticsFailures: string[];
  dataUnits: number;
  analyticsCalls: number;
}

/** YouTube documents 48-72 h of Analytics latency; days ending inside this window are provisional. */
export const ANALYTICS_LATENCY_HOURS = 72;
const DATA_PROVISIONAL_HOURS = 48;

/** Pacific-time day bounds for a YYYY-MM-DD Analytics day. */
export function pacificDayBounds(day: string): { start: Date; end: Date } {
  const noon = new Date(`${day}T12:00:00Z`);
  const start = pacificMidnight(noon);
  const end = pacificMidnight(new Date(noon.getTime() + 86_400_000));
  return { start, end };
}

const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

export async function syncYouTube(db: pg.ClientBase, client: YouTubeClient, o: YtSyncOptions): Promise<YtSyncSummary> {
  const now = o.now ?? new Date();
  const quotaWindow = pacificMidnight(now);
  const reserve = o.quotaReserve ?? 500;
  // Worst case for this run: channel + playlist pages + videos.list batches.
  const planned = 1 + Math.ceil(o.videoLimit / 50) * 2;
  const remaining = await quotaRemaining(db, "youtube_data", "day", quotaWindow, DAILY_QUOTA);
  if (remaining - planned < reserve) throw new Error(`YouTube Data API budget: ${remaining} units left today, run needs ${planned} + reserve ${reserve}`);

  try {
    const ch = await client.myChannel();
    const acct = await db.query(
      `INSERT INTO social_accounts (platform, platform_account_id, handle, display_name, account_type, profile_url)
       VALUES ('youtube',$1,$2,$3,'creator',$4)
       ON CONFLICT (platform, platform_account_id) DO UPDATE SET handle=EXCLUDED.handle, display_name=EXCLUDED.display_name
       RETURNING id`,
      [ch.id, ch.customUrl ?? ch.id, ch.title, `https://www.youtube.com/channel/${ch.id}`],
    );
    const accountId: string = acct.rows[0].id;
    const bucket = bucketOf(now, 60);
    let dataObs = 0;
    let analyticsObs = 0;

    const insertObs = async (p: { provider: Provider; publicationId: string | null; metric: string; value: number; quality: string; intervalStart?: Date; intervalEnd?: Date }) => {
      const def = getMetric("youtube", p.provider, p.metric);
      if (!def) throw new Error(`metric ${p.metric} missing from registry`);
      if (!Number.isFinite(p.value)) return 0;
      const source = p.provider === "youtube_data" ? "youtube_data_api" : "youtube_analytics_api";
      // Bucket = observation time, so a later (more complete) value for the same day is a new row, never an overwrite.
      const key = observationDedupeKey({
        platform: "youtube", socialAccountId: accountId, publicationId: p.publicationId, metricName: p.metric, source,
        bucketTime: bucket, intervalStart: p.intervalStart, intervalEnd: p.intervalEnd,
      });
      const r = await db.query(
        `INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, native_name, kind, value, observed_at,
           interval_start, interval_end, source, provider_detail, quality, dedupe_key)
         VALUES ('youtube',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (dedupe_key) DO NOTHING`,
        [accountId, p.publicationId, p.metric, def.nativeName, def.kind, p.value, now, p.intervalStart ?? null, p.intervalEnd ?? null,
          source, p.provider === "youtube_data" ? "youtube_data v3" : "youtube_analytics v2", p.quality, key],
      );
      return r.rowCount ?? 0;
    };

    if (ch.subscriberCount !== undefined) {
      dataObs += await insertObs({ provider: "youtube_data", publicationId: null, metric: "data_subscriberCount", value: ch.subscriberCount, quality: "estimated" });
    }

    const ids = await client.uploadIds(ch.uploadsPlaylistId, o.videoLimit);
    const videos = await client.videos(ids);
    videos.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    const pubIds = new Map<string, string>();
    let inserted = 0;
    let updated = 0;
    for (const v of videos) {
      const r = await db.query(
        `INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, media_product_type, caption, title, permalink,
                                   thumbnail_url, thumbnail_fetched_at, duration_ms, published_at)
         VALUES ($1,'youtube',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (platform, platform_media_id) DO UPDATE SET
           caption = COALESCE(EXCLUDED.caption, publications.caption),
           title = COALESCE(EXCLUDED.title, publications.title),
           thumbnail_url = COALESCE(EXCLUDED.thumbnail_url, publications.thumbnail_url),
           thumbnail_fetched_at = COALESCE(EXCLUDED.thumbnail_fetched_at, publications.thumbnail_fetched_at),
           duration_ms = COALESCE(EXCLUDED.duration_ms, publications.duration_ms),
           published_at = COALESCE(publications.published_at, EXCLUDED.published_at)
         RETURNING id, (xmax = 0) AS inserted`,
        [
          // The Data API has no Shorts flag: keep the generic kind until a reliable signal (owner tag / import) says otherwise.
          accountId, v.id, v.liveBroadcastContent && v.liveBroadcastContent !== "none" ? "live" : "video", v.privacyStatus ?? null,
          v.description || null, v.title, `https://www.youtube.com/watch?v=${v.id}`, v.thumbnailUrl ?? null, v.thumbnailUrl ? now : null,
          v.durationMs, new Date(v.publishedAt),
        ],
      );
      pubIds.set(v.id, r.rows[0].id);
      if (r.rows[0].inserted) inserted++;
      else updated++;
      const quality = (now.getTime() - Date.parse(v.publishedAt)) / 3_600_000 < DATA_PROVISIONAL_HOURS ? "provisional" : "ok";
      for (const [field, metric] of [["viewCount", "data_viewCount"], ["likeCount", "data_likeCount"], ["commentCount", "data_commentCount"]] as const) {
        const val = v[field];
        if (val !== undefined) dataObs += await insertObs({ provider: "youtube_data", publicationId: r.rows[0].id, metric, value: val, quality });
      }
    }

    // Daily Analytics for the newest uploads, ending yesterday (Pacific). Never before the video existed.
    const analyticsFailures: string[] = [];
    if (o.analyticsLimit > 0 && (o.analyticsDays > 0 || o.fullHistory)) {
      const endDay = ymd(new Date(quotaWindow.getTime() - 3_600_000));
      for (const v of videos.slice(0, o.analyticsLimit)) {
        const firstDay = ymd(new Date(v.publishedAt));
        let wantStart: string;
        if (o.fullHistory) {
          // Resume after the last day already stored as final; always re-fetch the provider's latency window.
          const lastFinal = (await db.query(
            `SELECT max(interval_start) AS d FROM metric_observations
             WHERE publication_id=$1 AND metric_name='yta_views' AND source='youtube_analytics_api' AND quality='ok'`, [pubIds.get(v.id)],
          )).rows[0].d as Date | null;
          const latencyStart = ymd(new Date(quotaWindow.getTime() - (Math.ceil(ANALYTICS_LATENCY_HOURS / 24) + 1) * 86_400_000 + 3_600_000));
          const afterFinal = lastFinal ? ymd(new Date(new Date(lastFinal).getTime() + 86_400_000 + 3_600_000)) : firstDay;
          wantStart = afterFinal < latencyStart ? afterFinal : latencyStart;
        } else {
          wantStart = ymd(new Date(quotaWindow.getTime() - o.analyticsDays * 86_400_000 + 3_600_000));
        }
        const startDay = wantStart > firstDay ? wantStart : firstDay;
        if (startDay > endDay) continue;
        try {
          const rows = await client.videoDaily(v.id, startDay, endDay);
          for (const row of rows) {
            const { start, end } = pacificDayBounds(row.day);
            const quality = now.getTime() - end.getTime() < ANALYTICS_LATENCY_HOURS * 3_600_000 ? "provisional" : "ok";
            for (const [name, value] of Object.entries(row.values)) {
              analyticsObs += await insertObs({ provider: "youtube_analytics", publicationId: pubIds.get(v.id)!, metric: `yta_${name}`, value, quality, intervalStart: start, intervalEnd: end });
            }
          }
        } catch (e) {
          analyticsFailures.push(`${v.id}: ${describe(e)}`);
        }
      }
    }

    await db.query(
      `UPDATE platform_integrations SET status='active', last_sync_at=$2, consecutive_failures=0, last_error=$3
       WHERE social_account_id=$1 AND provider IN ('youtube_data','youtube_analytics')`,
      [accountId, now, analyticsFailures.length ? analyticsFailures.slice(0, 5).join(" | ") : null],
    );
    await db.query(
      "INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('connector:youtube','sync','social_account',$1,$2)",
      [accountId, JSON.stringify({ videos: videos.length, inserted, updated, dataObs, analyticsObs, dataUnits: client.dataUnits, analyticsCalls: client.analyticsCalls, failures: analyticsFailures.length })],
    );
    return {
      accountId, channelTitle: ch.title, videos: { seen: videos.length, inserted, updated }, observations: { data: dataObs, analytics: analyticsObs },
      analyticsFailures, dataUnits: client.dataUnits, analyticsCalls: client.analyticsCalls,
    };
  } finally {
    await recordQuotaUse(db, "youtube_data", "day", now, client.dataUnits, DAILY_QUOTA, quotaWindow);
  }
}
