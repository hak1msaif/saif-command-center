/**
 * YouTube audience retention curves (video intelligence foundation, free: YouTube Analytics API, no extra scope).
 *
 * The retention report only takes one video per call, so curves are fetched as snapshots instead of daily:
 *   d7        days 1–7 after publishing (how the launch week held viewers)
 *   d28       days 1–28
 *   lifetime  publish day → 3 days ago (refreshed every 30 days)
 * Each snapshot is ~100 points (0.01 … 1.00 of the video's length) stored as kind 'distribution' observations with
 * breakdown {elapsed, window}. A window is fetched only once its last day is outside YouTube's 72 h processing delay,
 * so stored curves are final. Videos with too few views return no rows; that is recorded in the audit log so the
 * same window isn't asked for again (lifetime: asked again after 30 days).
 */
import type pg from "pg";
import { getMetric } from "../platforms/registry.ts";
import { observationDedupeKey } from "../metrics/dedupe.ts";
import { describe } from "./http.ts";
import { pacificDayBounds } from "./youtubeSync.ts";
import type { RetentionPoint, YouTubeClient } from "./youtube.ts";

export type RetentionWindow = "d7" | "d28" | "lifetime";
export const RETENTION_WINDOWS: Array<{ key: RetentionWindow; days: number | null }> = [
  { key: "d7", days: 7 }, { key: "d28", days: 28 }, { key: "lifetime", days: null },
];
const LATENCY_DAYS = 3;
const LIFETIME_REFRESH_DAYS = 30;
const LIFETIME_MIN_AGE_DAYS = 10;
const DAY = 86_400_000;

const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const addDays = (day: string, n: number) => ymd(new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY));

export interface RetentionDue { publicationId: string; videoId: string; window: RetentionWindow; startDay: string; endDay: string }

interface VideoRow { id: string; platform_media_id: string; published_at: Date; done: Record<string, string | null> }

/** Which (video, window) snapshots are due now. Pure, for tests. */
export function dueSnapshots(videos: VideoRow[], now: Date): RetentionDue[] {
  const lastFinal = ymd(new Date(now.getTime() - LATENCY_DAYS * DAY));
  const out: RetentionDue[] = [];
  for (const v of videos) {
    const first = ymd(new Date(v.published_at));
    for (const w of RETENTION_WINDOWS) {
      const prev = v.done[w.key];
      if (w.days !== null) {
        if (prev) continue;
        const end = addDays(first, w.days - 1);
        if (end > lastFinal) continue;
        out.push({ publicationId: v.id, videoId: v.platform_media_id, window: w.key, startDay: first, endDay: end });
      } else {
        if (now.getTime() - new Date(v.published_at).getTime() < LIFETIME_MIN_AGE_DAYS * DAY) continue;
        if (prev && now.getTime() - Date.parse(prev) < LIFETIME_REFRESH_DAYS * DAY) continue;
        out.push({ publicationId: v.id, videoId: v.platform_media_id, window: "lifetime", startDay: first, endDay: lastFinal });
      }
    }
  }
  // Launch-week curves first (they say the most about a new upload), newest videos first within each window.
  const order: Record<RetentionWindow, number> = { d7: 0, d28: 1, lifetime: 2 };
  const pub = new Map(videos.map((v) => [v.id, new Date(v.published_at).getTime()]));
  return out.sort((a, b) => order[a.window] - order[b.window] || pub.get(b.publicationId)! - pub.get(a.publicationId)!);
}

export interface RetentionRunSummary { videos: number; due: number; fetched: number; empty: number; observations: number; analyticsCalls: number; failures: string[] }

export async function syncRetention(db: pg.ClientBase, client: YouTubeClient, o: { now?: Date; limit?: number } = {}): Promise<RetentionRunSummary> {
  const now = o.now ?? new Date();
  const limit = o.limit ?? 60;
  const acct = (await db.query(`SELECT id FROM social_accounts WHERE platform = 'youtube' AND is_owned ORDER BY created_at LIMIT 1`)).rows[0] as { id: string } | undefined;
  if (!acct) return { videos: 0, due: 0, fetched: 0, empty: 0, observations: 0, analyticsCalls: 0, failures: [] };
  const videos = (await db.query(
    `SELECT p.id, p.platform_media_id, p.published_at,
       coalesce((SELECT jsonb_object_agg(w, at) FROM (
          SELECT o.breakdown->>'window' AS w, max(o.observed_at)::text AS at FROM metric_observations o
          WHERE o.publication_id = p.id AND o.metric_name = 'yta_audienceWatchRatio' GROUP BY 1
          UNION ALL
          SELECT a.detail->>'window', max(a.created_at)::text FROM audit_log a
          WHERE a.action = 'youtube_retention_empty' AND a.subject_type = 'publication' AND a.subject_id = p.id::text GROUP BY 1) x), '{}'::jsonb) AS done
     FROM publications p
     WHERE p.social_account_id = $1 AND p.platform = 'youtube' AND p.published_at IS NOT NULL AND p.deleted_on_platform_at IS NULL
       AND p.media_kind <> 'live'`, [acct.id])).rows as VideoRow[];
  const due = dueSnapshots(videos, now);
  const sum: RetentionRunSummary = { videos: videos.length, due: due.length, fetched: 0, empty: 0, observations: 0, analyticsCalls: 0, failures: [] };
  const defs = {
    watch: getMetric("youtube", "youtube_analytics", "yta_audienceWatchRatio"),
    relative: getMetric("youtube", "youtube_analytics", "yta_relativeRetentionPerformance"),
  };
  if (!defs.watch || !defs.relative) throw new Error("retention metrics missing from registry");
  for (const d of due.slice(0, limit)) {
    let points: RetentionPoint[];
    try {
      points = await client.retention(d.videoId, d.startDay, d.endDay);
    } catch (e) {
      sum.failures.push(`${d.videoId} ${d.window}: ${describe(e)}`);
      continue;
    }
    if (!points.length) {
      sum.empty++;
      await db.query(
        `INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('connector:youtube', 'youtube_retention_empty', 'publication', $1, $2)`,
        [d.publicationId, JSON.stringify({ window: d.window, start: d.startDay, end: d.endDay, note: "YouTube returned no retention rows (too few views in this range)" })]);
      continue;
    }
    sum.fetched++;
    const start = pacificDayBounds(d.startDay).start;
    const end = pacificDayBounds(d.endDay).end;
    for (const p of points) {
      for (const [def, value] of [[defs.watch, p.watch], [defs.relative, p.relative]] as const) {
        if (!Number.isFinite(value)) continue;
        const breakdown = { elapsed: p.ratio.toFixed(2), window: d.window };
        const key = observationDedupeKey({
          platform: "youtube", socialAccountId: acct.id, publicationId: d.publicationId, metricName: def.metricName, breakdown,
          source: "youtube_analytics_api", bucketTime: end, intervalStart: start, intervalEnd: end,
        });
        const r = await db.query(
          `INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, native_name, kind, value, breakdown, observed_at,
             interval_start, interval_end, source, provider_detail, quality, dedupe_key)
           VALUES ('youtube',$1,$2,$3,$4,'distribution',$5,$6,$7,$8,$9,'youtube_analytics_api','youtube_analytics v2 retention','ok',$10)
           ON CONFLICT (dedupe_key) DO NOTHING`,
          [acct.id, d.publicationId, def.metricName, def.nativeName, value, JSON.stringify(breakdown), now, start, end, key]);
        sum.observations += r.rowCount ?? 0;
      }
    }
  }
  sum.analyticsCalls = client.analyticsCalls;
  await db.query(
    "INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('connector:youtube','retention_sync','social_account',$1,$2)",
    [acct.id, JSON.stringify({ ...sum, failures: sum.failures.slice(0, 5) })]);
  return sum;
}

// ---------------------------------------------------------------- reading

export interface RetentionCurve {
  window: RetentionWindow;
  start: string; end: string; observedAt: string;
  points: Array<{ ratio: number; watch: number; relative: number | null }>;
}

/** Latest stored curve per window for each publication. */
export async function retentionCurves(db: pg.ClientBase | pg.Pool | pg.Client, publicationIds: string[]): Promise<Map<string, RetentionCurve[]>> {
  const out = new Map<string, RetentionCurve[]>();
  if (!publicationIds.length) return out;
  const rows = (await db.query(
    `WITH latest AS (
       SELECT DISTINCT ON (o.publication_id, o.breakdown->>'window') o.publication_id, o.breakdown->>'window' AS w, o.interval_end
       FROM metric_observations o
       WHERE o.publication_id = ANY($1::uuid[]) AND o.metric_name = 'yta_audienceWatchRatio' AND o.kind = 'distribution' AND o.quality <> 'rejected'
       ORDER BY o.publication_id, o.breakdown->>'window', o.interval_end DESC)
     SELECT l.publication_id AS pub, l.w, o.interval_start, o.interval_end, max(o.observed_at) AS observed_at,
            (o.breakdown->>'elapsed')::float8 AS ratio,
            max(o.value::float8) FILTER (WHERE o.metric_name = 'yta_audienceWatchRatio') AS watch,
            max(o.value::float8) FILTER (WHERE o.metric_name = 'yta_relativeRetentionPerformance') AS relative
     FROM latest l JOIN metric_observations o ON o.publication_id = l.publication_id AND o.breakdown->>'window' = l.w AND o.interval_end = l.interval_end
       AND o.metric_name IN ('yta_audienceWatchRatio','yta_relativeRetentionPerformance') AND o.kind = 'distribution' AND o.quality <> 'rejected'
     GROUP BY 1, 2, 3, 4, 6 ORDER BY 1, 2, 6`, [publicationIds])).rows as Array<{ pub: string; w: RetentionWindow; interval_start: Date; interval_end: Date; observed_at: Date; ratio: number; watch: number | null; relative: number | null }>;
  for (const r of rows) {
    const list = out.get(r.pub) ?? [];
    let c = list.find((x) => x.window === r.w);
    if (!c) {
      c = { window: r.w, start: ymd(new Date(r.interval_start)), end: ymd(new Date(new Date(r.interval_end).getTime() - 1)), observedAt: new Date(r.observed_at).toISOString(), points: [] };
      list.push(c);
      out.set(r.pub, list);
    }
    if (r.watch !== null) c.points.push({ ratio: r.ratio, watch: r.watch, relative: r.relative });
  }
  return out;
}

export interface CurveSummary {
  /** share of viewers still watching at 25 / 50 / 75 / 100 % of the length, in percent (can exceed 100 with rewatches) */
  at25: number | null; at50: number | null; at75: number | null; atEnd: number | null;
  /** viewers still there after about 3 seconds, percent; null when no curve point is within 1.5 s of 3 s (long videos) */
  after3s: number | null;
  /** steepest fall between neighbouring points: where (seconds into the video, if the length is known) and how much */
  steepestDrop: { atRatio: number; atSeconds: number | null; points: number } | null;
  /** mean relative retention (0–1, 0.5 = median of similar-length YouTube videos) */
  relative: number | null;
}

export function summarizeCurve(points: RetentionCurve["points"], durationS: number | null): CurveSummary {
  if (!points.length) return { at25: null, at50: null, at75: null, atEnd: null, after3s: null, steepestDrop: null, relative: null };
  const near = (ratio: number) => points.reduce((b, p) => (Math.abs(p.ratio - ratio) < Math.abs(b.ratio - ratio) ? p : b));
  const pct = (ratio: number) => Math.round(near(ratio).watch * 1000) / 10;
  let drop: CurveSummary["steepestDrop"] = null;
  for (let i = 1; i < points.length; i++) {
    const d = points[i - 1]!.watch - points[i]!.watch;
    if (d > 0 && (!drop || d * 100 > drop.points)) drop = { atRatio: points[i]!.ratio, atSeconds: durationS ? Math.round(points[i]!.ratio * durationS) : null, points: Math.round(d * 1000) / 10 };
  }
  const rel = points.map((p) => p.relative).filter((x): x is number => x !== null && Number.isFinite(x));
  return {
    at25: pct(0.25), at50: pct(0.5), at75: pct(0.75), atEnd: pct(1),
    // Points are 1 % of the length apart, so "after 3 s" is only honest when a point lands within 1.5 s of 3 s
    // (videos up to about 2.5 minutes); longer videos show null instead of a value from much later.
    after3s: durationS && durationS > 3 && Math.abs(near(3 / durationS).ratio * durationS - 3) <= 1.5 ? pct(3 / durationS) : null,
    steepestDrop: drop,
    relative: rel.length ? Math.round((rel.reduce((s, x) => s + x, 0) / rel.length) * 100) / 100 : null,
  };
}
