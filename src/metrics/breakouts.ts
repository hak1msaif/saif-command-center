import type pg from "pg";
import { VALID_OBS } from "./catalog.ts";
import { LONG_FORM_MIN_MS } from "./targets.ts";

/**
 * Breakout radar (directive section 13): recent posts whose views are far ahead of similar posts at the same age.
 * Computed on read from stored observations, so a post is flagged as soon as a sync stores a new view count (Instagram
 * is polled hourly for recent posts). Each post is compared with the median of similar posts from the 90 days before it,
 * each taken at an observation made at about the same age (75%-125% of it). Nothing is interpolated: a post without a
 * real observation at that age simply isn't a peer, and too few peers means "not enough history", never a guess.
 */
type Db = pg.Pool | pg.PoolClient | pg.Client;

export const BREAKOUT_RATIO = 3;
export const BREAKOUT_MIN_VIEWS = 1000;
export const MIN_PEERS = 5;

export type RadarStatus = "breakout" | "above" | "typical" | "below" | "too_early" | "not_enough_history" | "no_views";

export interface RadarRow {
  id: string; platform: "instagram" | "tiktok" | "youtube"; group: string; caption: string | null; permalink: string | null; thumbnailUrl: string | null;
  publishedAt: Date; views: number | null; observedAt: Date | null; ageH: number | null;
  peers: number; peerMedian: number | null; ratio: number | null; status: RadarStatus;
}

export function classify(r: { views: number | null; ageH: number | null; peers: number; peerMedian: number | null }): { ratio: number | null; status: RadarStatus } {
  if (r.views === null || r.ageH === null) return { ratio: null, status: "no_views" };
  if (r.ageH < 1) return { ratio: null, status: "too_early" };
  if (r.peers < MIN_PEERS || !r.peerMedian) return { ratio: null, status: "not_enough_history" };
  const ratio = r.views / r.peerMedian;
  if (ratio >= BREAKOUT_RATIO && r.views >= BREAKOUT_MIN_VIEWS) return { ratio, status: "breakout" };
  if (ratio >= 1.5) return { ratio, status: "above" };
  if (ratio <= 0.5) return { ratio, status: "below" };
  return { ratio, status: "typical" };
}

const VIEWS = `(CASE p.platform::text WHEN 'youtube' THEN 'data_viewCount' ELSE 'views' END)`;

/** Owned posts published in the last `windowH` hours (1-168), newest first, each with its standing against its peers. */
export async function breakoutRadar(db: Db, o: { windowH?: number; now?: Date } = {}): Promise<RadarRow[]> {
  const windowH = Math.min(Math.max(Math.trunc(o.windowH ?? 72), 1), 168);
  const now = o.now ?? new Date();
  const rows = (await db.query(
    `WITH c AS (
       SELECT p.id, p.platform, p.media_kind, p.is_trial_reel, p.profile_grid_visible AS grid, p.duration_ms, p.published_at,
              left(coalesce(p.title, p.caption), 200) AS caption, p.permalink, p.thumbnail_url, lv.views, lv.at,
              extract(epoch FROM lv.at - p.published_at) / 3600 AS age_h
       FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
       LEFT JOIN LATERAL (SELECT o.value::float8 AS views, o.observed_at AS at FROM metric_observations o
          WHERE o.publication_id = p.id AND o.metric_name = ${VIEWS} AND o.interval_start IS NULL AND o.breakdown = '{}'::jsonb AND ${VALID_OBS}
          ORDER BY o.observed_at DESC, o.id DESC LIMIT 1) lv ON true
       WHERE a.is_owned AND p.deleted_on_platform_at IS NULL AND p.media_kind NOT IN ('story', 'live')
         AND p.published_at > $1::timestamptz - make_interval(hours => $2::int) AND p.published_at <= $1::timestamptz)
     SELECT c.*, pr.n AS peers, pr.median
     FROM c LEFT JOIN LATERAL (
       SELECT count(*)::int AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY pv.views)::float8 AS median
       FROM publications q JOIN social_accounts qa ON qa.id = q.social_account_id AND qa.is_owned
       JOIN LATERAL (SELECT o.value::float8 AS views FROM metric_observations o
          WHERE o.publication_id = q.id AND o.metric_name = (CASE q.platform::text WHEN 'youtube' THEN 'data_viewCount' ELSE 'views' END)
            AND o.interval_start IS NULL AND o.breakdown = '{}'::jsonb AND ${VALID_OBS}
            AND o.observed_at BETWEEN q.published_at + make_interval(secs => c.age_h * 3600 * 0.75) AND q.published_at + make_interval(secs => c.age_h * 3600 * 1.25)
          ORDER BY abs(extract(epoch FROM o.observed_at - q.published_at) / 3600 - c.age_h), o.id DESC LIMIT 1) pv ON true
       WHERE c.age_h IS NOT NULL AND q.id <> c.id AND q.platform = c.platform AND q.media_kind = c.media_kind AND q.deleted_on_platform_at IS NULL
         AND q.published_at < c.published_at AND q.published_at >= c.published_at - interval '90 days'
         -- Instagram Reels: Trial Reels against Trial Reels, regular against regular. A Reel nobody has classified yet is
         -- compared with every Reel; classified Reels never use unclassified ones as peers.
         AND (c.platform <> 'instagram' OR c.media_kind <> 'reel'
              OR (NOT c.is_trial_reel AND c.grid IS NULL)
              OR (q.is_trial_reel = c.is_trial_reel AND (q.is_trial_reel OR q.profile_grid_visible IS NOT NULL)))
         AND (c.platform <> 'youtube' OR (coalesce(q.duration_ms, 0) > ${LONG_FORM_MIN_MS}) = (coalesce(c.duration_ms, 0) > ${LONG_FORM_MIN_MS}))
     ) pr ON true
     ORDER BY c.published_at DESC`, [now, windowH])).rows;
  return rows.map((r) => {
    const views = r.views === null ? null : Number(r.views);
    const ageH = r.age_h === null ? null : Number(r.age_h);
    const peers = Number(r.peers ?? 0);
    const peerMedian = r.median === null || r.median === undefined ? null : Number(r.median);
    const { ratio, status } = classify({ views, ageH, peers, peerMedian });
    return {
      id: r.id, platform: r.platform, group: groupLabel(r), caption: r.caption, permalink: r.permalink, thumbnailUrl: r.thumbnail_url,
      publishedAt: r.published_at, views, observedAt: r.at, ageH, peers, peerMedian, ratio, status,
    };
  });
}

function groupLabel(r: { platform: string; media_kind: string; is_trial_reel: boolean; grid: boolean | null; duration_ms: number | null }): string {
  if (r.platform === "instagram" && r.media_kind === "reel") return r.is_trial_reel ? "Trial Reels" : r.grid === null ? "all Reels (not classified yet)" : "regular Reels";
  if (r.platform === "instagram") return `Instagram ${r.media_kind}s`;
  if (r.platform === "tiktok") return "TikTok videos";
  return (r.duration_ms ?? 0) > LONG_FORM_MIN_MS ? "long-form YouTube videos" : "YouTube Shorts";
}
