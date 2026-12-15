import "server-only";
import { db } from "../db";
import { latestValueSql } from "./metrics";

export interface TrialClassification {
  trials: number; firstTrial: Date | null; lastTrial: Date | null; reels: number; reelsOnGrid: number; hiddenNotTrial: number;
  confirmedAt: Date | null; confirmedBy: string | null; confirmedDetail: Record<string, unknown> | null; reelsAfterConfirmation: number;
}

export async function trialClassification(): Promise<TrialClassification> {
  const r = (await db().query(
    `SELECT count(*) FILTER (WHERE p.is_trial_reel)::int AS trials, min(p.published_at) FILTER (WHERE p.is_trial_reel) AS "firstTrial",
            max(p.published_at) FILTER (WHERE p.is_trial_reel) AS "lastTrial", count(*) FILTER (WHERE p.media_kind = 'reel')::int AS reels,
            count(*) FILTER (WHERE p.media_kind = 'reel' AND p.profile_grid_visible)::int AS "reelsOnGrid",
            count(*) FILTER (WHERE p.profile_grid_visible = false AND NOT p.is_trial_reel)::int AS "hiddenNotTrial"
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id WHERE a.is_owned AND p.platform = 'instagram'`,
  )).rows[0];
  const audit = (await db().query(
    `SELECT l.created_at, l.detail, coalesce(u.display_name, l.actor_service) AS who FROM audit_log l LEFT JOIN app_users u ON u.id = l.actor_user_id
     WHERE l.action ILIKE '%trial%' ORDER BY l.created_at DESC LIMIT 1`,
  )).rows[0];
  const after = audit
    ? (await db().query(
      `SELECT count(*)::int AS n FROM publications p WHERE p.platform = 'instagram' AND p.media_kind = 'reel' AND p.published_at > $1 AND NOT p.is_trial_reel`, [audit.created_at],
    )).rows[0].n : 0;
  return { ...r, confirmedAt: audit?.created_at ?? null, confirmedBy: audit?.who ?? null, confirmedDetail: audit?.detail ?? null, reelsAfterConfirmation: after };
}

export interface TrialRow {
  id: string; caption: string | null; permalink: string | null; thumbnailUrl: string | null; publishedAt: Date; durationMs: number | null;
  views: number | null; reach: number | null; shares: number | null; saves: number | null; inter: number | null; avgWatchMs: number | null; skipRate: number | null;
  obsAgeH: number | null; bucket: string; bucketMedian: number | null; index: number | null; experiment: string | null;
}

export const AGE_BUCKETS = [
  { key: "0-2d", label: "Under 2 days", max: 48 }, { key: "2-7d", label: "2–7 days", max: 168 },
  { key: "7-30d", label: "7–30 days", max: 720 }, { key: "30d+", label: "30+ days", max: Infinity },
];

/** Trial Reels with their latest values and an index vs the median of trials observed at a similar age. */
export async function trialRows(o: { start: Date | null; end: Date }): Promise<TrialRow[]> {
  const params: unknown[] = [o.end];
  let w = "p.is_trial_reel AND p.published_at < $1";
  if (o.start) { params.push(o.start); w += " AND p.published_at >= $2"; }
  const rows = (await db().query(
    `WITH t AS (
       SELECT p.id, left(p.caption, 300) AS caption, p.permalink, p.thumbnail_url AS "thumbnailUrl", p.published_at AS "publishedAt", p.duration_ms AS "durationMs",
              ${latestValueSql("views")} AS views, ${latestValueSql("reach")} AS reach, ${latestValueSql("shares")} AS shares, ${latestValueSql("saves")} AS saves,
              ${latestValueSql("interactions")} AS inter, ${latestValueSql("avgWatchMs")} AS "avgWatchMs", ${latestValueSql("skipRate")} AS "skipRate",
              (SELECT extract(epoch FROM max(o.observed_at) - p.published_at) / 3600 FROM metric_observations o WHERE o.publication_id = p.id AND o.metric_name = 'views')::float8 AS "obsAgeH",
              (SELECT e.experiment_code FROM trial_variations v JOIN trial_experiments e ON e.id = v.experiment_id WHERE v.publication_id = p.id LIMIT 1) AS experiment
       FROM publications p WHERE ${w})
     SELECT * FROM t ORDER BY "publishedAt" DESC`,
    params,
  )).rows as TrialRow[];
  // Bucket medians come from ALL trials (not just the filtered period) so the index is stable.
  const all = (await db().query(
    `SELECT ${latestValueSql("views")} AS views,
            (SELECT extract(epoch FROM max(o.observed_at) - p.published_at) / 3600 FROM metric_observations o WHERE o.publication_id = p.id AND o.metric_name = 'views')::float8 AS age
     FROM publications p WHERE p.is_trial_reel`,
  )).rows as Array<{ views: number | null; age: number | null }>;
  const bucketOf = (h: number | null) => (h === null ? "unknown" : AGE_BUCKETS.find((b) => h < b.max)!.key);
  const medians = new Map<string, number>();
  for (const b of AGE_BUCKETS) {
    const v = all.filter((x) => x.views !== null && bucketOf(x.age) === b.key).map((x) => x.views as number).sort((a, b2) => a - b2);
    if (v.length) medians.set(b.key, v[Math.floor(v.length / 2)]);
  }
  for (const r of rows) {
    r.bucket = bucketOf(r.obsAgeH);
    r.bucketMedian = medians.get(r.bucket) ?? null;
    r.index = r.views !== null && r.bucketMedian ? r.views / r.bucketMedian : null;
  }
  return rows;
}

export interface Experiment {
  id: string; code: string; title: string; variable: string; hypothesis: string | null; status: string; createdAt: Date; recommendation: string | null;
  original: { id: string; caption: string | null; views: number | null } | null;
  variations: Array<{ code: string; publicationId: string | null; caption: string | null; thumbnailUrl: string | null; publishedAt: Date | null; status: string;
    views: number | null; shares: number | null; saves: number | null; obsAgeH: number | null }>;
}

export async function experiments(): Promise<Experiment[]> {
  const ex = (await db().query(
    `SELECT e.id, e.experiment_code AS code, mc.working_title AS title, e.tested_variable AS variable, e.hypothesis, e.status, e.created_at AS "createdAt",
            e.director_recommendation AS recommendation, e.master_content_id AS mcid
     FROM trial_experiments e JOIN master_contents mc ON mc.id = e.master_content_id ORDER BY e.created_at DESC LIMIT 50`,
  )).rows;
  return Promise.all(ex.map(async (e) => {
    const vars = (await db().query(
      `SELECT v.variation_code AS code, v.publication_id AS "publicationId", left(p.caption, 160) AS caption, p.thumbnail_url AS "thumbnailUrl", p.published_at AS "publishedAt",
              v.performance_status AS status, ${latestValueSql("views")} AS views, ${latestValueSql("shares")} AS shares, ${latestValueSql("saves")} AS saves,
              (SELECT extract(epoch FROM max(o.observed_at) - p.published_at) / 3600 FROM metric_observations o WHERE o.publication_id = p.id AND o.metric_name = 'views')::float8 AS "obsAgeH"
       FROM trial_variations v LEFT JOIN publications p ON p.id = v.publication_id WHERE v.experiment_id = $1 ORDER BY v.variation_code`, [e.id],
    )).rows;
    const orig = (await db().query(
      `SELECT p.id, left(p.caption, 160) AS caption, ${latestValueSql("views")} AS views FROM publications p
       WHERE p.master_content_id = $1 AND NOT p.is_trial_reel ORDER BY p.published_at LIMIT 1`, [e.mcid],
    )).rows[0] ?? null;
    return { ...e, original: orig, variations: vars };
  }));
}

/** Evidence rule for a winner: all variants observed at similar ages (within 25%, at least 24 h old) and the leader
 *  has ≥20% more views than the runner-up. Otherwise no winner is declared. */
export function recommend(e: Experiment): { verdict: string; tone: "good" | "warn" | "neutral"; winner: string | null } {
  const v = e.variations.filter((x) => x.views !== null && x.obsAgeH !== null);
  if (v.length < 2) return { verdict: "Needs at least two variants with view data.", tone: "neutral", winner: null };
  const ages = v.map((x) => x.obsAgeH as number);
  if (Math.min(...ages) < 24) return { verdict: "Too early: wait until every variant is at least 24 hours old.", tone: "neutral", winner: null };
  if (Math.max(...ages) > Math.min(...ages) * 1.25) return { verdict: "Variants were last observed at different ages, so totals aren't comparable yet.", tone: "warn", winner: null };
  const s = [...v].sort((a, b) => (b.views as number) - (a.views as number));
  const lift = (s[0].views as number) / Math.max(1, s[1].views as number);
  if (lift < 1.2) return { verdict: `No clear winner: ${s[0].code} leads by only ${((lift - 1) * 100).toFixed(0)}% (needs 20%).`, tone: "neutral", winner: null };
  return { verdict: `${s[0].code} leads with ${((lift - 1) * 100).toFixed(0)}% more views than ${s[1].code} at a similar age. Consider graduating it (manual approval).`, tone: "good", winner: s[0].code };
}
