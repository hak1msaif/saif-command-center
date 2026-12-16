/** Shared by the dashboard (web/lib/data) and the MCP analytics tools (src/mcp/analytics.ts). Pure: no database access. */
/** Canonical publication metrics shown across the dashboard, and which stored metric answers each one per platform.
 *  A missing entry means the platform's API (or our current connector) does not provide it: show "not available", never 0. */
/** A stored observation counts unless it was rejected or a later correction superseded it. Use with alias `o`. */
export const VALID_OBS = `o.quality <> 'rejected' AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)`;
/** When the same window was stored by the live API and by an import, use the live API row (then the latest of that source). Never sum across sources. */
export const PREFER_LIVE = `(o.source = 'instagram_api') DESC`;
/** Meta names the follower split "follower_type" for views and "follow_type" for reach (the Buzzfy import used follow_type too).
 *  Outside follows/unfollows both mean the same split, so they are one key before de-duplicating; otherwise one day could count twice. */
export const NORM_BD = `(CASE WHEN o.metric_name <> 'account_follows_and_unfollows' AND o.breakdown ? 'follow_type'
  THEN (o.breakdown - 'follow_type') || jsonb_build_object('follower_type', o.breakdown->'follow_type') ELSE o.breakdown END)`;
/** Stored follower/subscriber gauge per platform. */
export const FOLLOWER_METRIC = { instagram: "account_followers_count", tiktok: "account_follower_count", youtube: "data_subscriberCount" } as const;

export type MetricKey =
  | "views" | "reach" | "likes" | "comments" | "shares" | "saves" | "interactions" | "avgWatchMs" | "watchTotalMs" | "skipRate" | "follows" | "profileVisits";

export interface MetricMeta { key: MetricKey; label: string; short: string; unit: "count" | "ms" | "pct"; help: string; byPlatform: Partial<Record<"instagram" | "tiktok" | "youtube", string>> }

export const METRICS: MetricMeta[] = [
  { key: "views", label: "Views", short: "Views", unit: "count", help: "Lifetime plays/views as reported by the platform.", byPlatform: { instagram: "views", tiktok: "views", youtube: "data_viewCount" } },
  { key: "reach", label: "Reach", short: "Reach", unit: "count", help: "Unique accounts that saw the post (Instagram only).", byPlatform: { instagram: "reach" } },
  { key: "likes", label: "Likes", short: "Likes", unit: "count", help: "Lifetime likes.", byPlatform: { instagram: "likes", tiktok: "likes", youtube: "data_likeCount" } },
  { key: "comments", label: "Comments", short: "Comm.", unit: "count", help: "Lifetime comments.", byPlatform: { instagram: "comments", tiktok: "comments", youtube: "data_commentCount" } },
  { key: "shares", label: "Shares", short: "Shares", unit: "count", help: "Lifetime shares.", byPlatform: { instagram: "shares", tiktok: "shares" } },
  { key: "saves", label: "Saves", short: "Saves", unit: "count", help: "Lifetime saves (Instagram only).", byPlatform: { instagram: "saved" } },
  { key: "interactions", label: "Engagements", short: "Eng.", unit: "count", help: "Instagram total interactions; elsewhere likes + comments + shares.", byPlatform: { instagram: "total_interactions" } },
  { key: "avgWatchMs", label: "Avg watch time", short: "Avg watch", unit: "ms", help: "Average time a Reel was played (Instagram).", byPlatform: { instagram: "ig_reels_avg_watch_time" } },
  { key: "watchTotalMs", label: "Total watch time", short: "Watch time", unit: "ms", help: "Total time played including replays (Instagram).", byPlatform: { instagram: "ig_reels_video_view_total_time" } },
  { key: "skipRate", label: "Skip rate", short: "Skip %", unit: "pct", help: "Share of views skipped in the first seconds. Instagram marks this estimated.", byPlatform: { instagram: "reels_skip_rate" } },
  { key: "follows", label: "Follows", short: "Follows", unit: "count", help: "Follows from the post. Instagram gives this for feed/carousel posts only, not Reels.", byPlatform: { instagram: "follows" } },
  { key: "profileVisits", label: "Profile visits", short: "Visits", unit: "count", help: "Profile visits from the post. Instagram gives this for feed/carousel posts only, not Reels.", byPlatform: { instagram: "profile_visits" } },
];
export const METRIC_BY_KEY = Object.fromEntries(METRICS.map((m) => [m.key, m])) as Record<MetricKey, MetricMeta>;

/** SQL expression giving the stored metric name for a canonical key, given a `platform` column expression. */
export function metricNameSql(key: MetricKey, platformCol = "p.platform"): string | null {
  const m = METRIC_BY_KEY[key].byPlatform;
  const cases = Object.entries(m).map(([pl, name]) => `WHEN '${pl}' THEN '${name}'`);
  if (!cases.length) return null;
  return `CASE ${platformCol}::text ${cases.join(" ")} END`;
}

/** Latest valid (not rejected, not superseded, lifetime, unbroken-down) value of one metric for publication `p`. */
export function latestValueSql(key: MetricKey, pubCol = "p.id", platformCol = "p.platform"): string {
  const name = metricNameSql(key, platformCol);
  if (!name) return "NULL::float8";
  return `(SELECT o.value::float8 FROM metric_observations o
    WHERE o.publication_id = ${pubCol} AND o.metric_name = ${name} AND o.quality <> 'rejected' AND o.breakdown = '{}'::jsonb AND o.interval_start IS NULL
      AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)
    ORDER BY o.observed_at DESC, o.id DESC LIMIT 1)`;
}

/** Value of one metric recorded in the same collection run (same observed_at and source) as a reference observation.
 *  Used for ratios so numerator and denominator always come from the same reporting moment. */
export function valueAtSql(key: MetricKey, pubCol: string, platformCol: string, atCol: string, sourceCol: string): string {
  const name = metricNameSql(key, platformCol);
  if (!name) return "NULL::float8";
  return `(SELECT o.value::float8 FROM metric_observations o
    WHERE o.publication_id = ${pubCol} AND o.metric_name = ${name} AND o.quality <> 'rejected' AND o.breakdown = '{}'::jsonb AND o.interval_start IS NULL
      AND o.observed_at = ${atCol} AND o.source = ${sourceCol}
      AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)
    ORDER BY o.id DESC LIMIT 1)`;
}

/** LATERAL join exposing one consistent snapshot per publication: the latest valid views observation plus the
 *  interaction counts recorded in that same run. Columns: <alias>.views, .at, .source, .quality, .inter, .likes,
 *  .comments, .shares, .saves, .eng (interactions, else likes+comments+shares+saves). Ratios must use these. */
export function snapshotJoinSql(pubCol = "p.id", platformCol = "p.platform", alias = "s"): string {
  const at = (k: MetricKey) => valueAtSql(k, pubCol, platformCol, "vo.observed_at", "vo.source");
  return `LEFT JOIN LATERAL (
    SELECT x.*, coalesce(x.inter, CASE WHEN x.likes IS NULL THEN NULL ELSE x.likes + coalesce(x.comments,0) + coalesce(x.shares,0) + coalesce(x.saves,0) END) AS eng
    FROM (SELECT vo.value::float8 AS views, vo.observed_at AS at, vo.source::text AS source, vo.quality::text AS quality,
                 ${at("interactions")} AS inter, ${at("likes")} AS likes, ${at("comments")} AS comments, ${at("shares")} AS shares, ${at("saves")} AS saves
          FROM metric_observations vo
          WHERE vo.publication_id = ${pubCol} AND vo.metric_name = ${metricNameSql("views", platformCol)} AND vo.quality <> 'rejected'
            AND vo.interval_start IS NULL AND vo.breakdown = '{}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = vo.id)
          ORDER BY vo.observed_at DESC, vo.id DESC LIMIT 1) x
  ) ${alias} ON true`;
}

export function metricValueText(unit: MetricMeta["unit"], v: number | null | undefined, fmt: { num: (n: number) => string; dur: (s: number) => string; pct: (n: number) => string }): string {
  if (v === null || v === undefined) return "—";
  if (unit === "ms") return fmt.dur(v / 1000);
  if (unit === "pct") return fmt.pct(v);
  return fmt.num(v);
}
