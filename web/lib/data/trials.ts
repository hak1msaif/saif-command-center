import "server-only";
import { db } from "../db";
import { latestValueSql, snapshotJoinSql } from "./metrics";
import { AGE_BUCKETS } from "../../../src/metrics/trials";
import { productionProgress as progressOf } from "../../../src/metrics/targets";
import { breakoutRadar as radarOf } from "../../../src/metrics/breakouts";
import { experimentEvidence as evidenceOf, unclassifiedReels as unclassifiedOf } from "../../../src/trials/decisions";
import { classificationSummary, isOriginalSql } from "../../../src/trials/classification";
export type { RadarRow } from "../../../src/metrics/breakouts";
export type { Progress, ProductionTargets } from "../../../src/metrics/targets";
export type { Evidence } from "../../../src/trials/decisions";

export interface TrialClassification {
  reels: number; original: number; trial: number; graduated: number; unclassified: number; locked: number; by_owner: number; by_publish_job: number;
  shared_to_feed: number; not_shared_to_feed: number; shared_unknown: number; legacy_trial_labels: number; flagged: number;
  firstTrial: Date | null; lastTrial: Date | null;
}

/** Where every Instagram Reel's classification comes from (migration 0020: only the owner or our own publishing sets it). */
export async function trialClassification(): Promise<TrialClassification> {
  const sum = await classificationSummary(db());
  const span = (await db().query(
    `SELECT min(p.published_at) AS "firstTrial", max(p.published_at) AS "lastTrial" FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
     WHERE a.is_owned AND p.is_trial_reel`)).rows[0];
  return { ...(sum as unknown as TrialClassification), ...span };
}

export interface TrialRow {
  id: string; caption: string | null; permalink: string | null; thumbnailUrl: string | null; publishedAt: Date; durationMs: number | null;
  views: number | null; reach: number | null; shares: number | null; saves: number | null; inter: number | null; avgWatchMs: number | null; skipRate: number | null;
  obsAgeH: number | null; bucket: string; bucketMedian: number | null; index: number | null; experiment: string | null;
}

export { AGE_BUCKETS } from "../../../src/metrics/trials";

/** Trial Reels with their latest values and an index vs the median of trials observed at a similar age. */
export async function trialRows(o: { start: Date | null; end: Date }): Promise<TrialRow[]> {
  const params: unknown[] = [o.end];
  let w = "p.is_trial_reel AND p.published_at < $1";
  if (o.start) { params.push(o.start); w += " AND p.published_at >= $2"; }
  const rows = (await db().query(
    `WITH t AS (
       SELECT p.id, left(p.caption, 300) AS caption, p.permalink, p.thumbnail_url AS "thumbnailUrl", p.published_at AS "publishedAt", p.duration_ms AS "durationMs",
              -- views, shares, saves and interactions come from one collection run, so ratios and age refer to the same moment
              s.views, ${latestValueSql("reach")} AS reach, s.shares, s.saves, s.inter,
              ${latestValueSql("avgWatchMs")} AS "avgWatchMs", ${latestValueSql("skipRate")} AS "skipRate",
              (extract(epoch FROM s.at - p.published_at) / 3600)::float8 AS "obsAgeH",
              (SELECT e.experiment_code FROM trial_variations v JOIN trial_experiments e ON e.id = v.experiment_id WHERE v.publication_id = p.id LIMIT 1) AS experiment
       FROM publications p ${snapshotJoinSql()} WHERE ${w})
     SELECT * FROM t ORDER BY "publishedAt" DESC`,
    params,
  )).rows as TrialRow[];
  // Bucket medians come from ALL trials (not just the filtered period) so the index is stable.
  const all = (await db().query(
    `SELECT s.views, (extract(epoch FROM s.at - p.published_at) / 3600)::float8 AS age
     FROM publications p ${snapshotJoinSql()} WHERE p.is_trial_reel`,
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
              v.performance_status AS status, s.views, s.shares, s.saves,
              (extract(epoch FROM s.at - p.published_at) / 3600)::float8 AS "obsAgeH"
       FROM trial_variations v LEFT JOIN publications p ON p.id = v.publication_id ${snapshotJoinSql()} WHERE v.experiment_id = $1 ORDER BY v.variation_code`, [e.id],
    )).rows;
    const orig = (await db().query(
      `SELECT p.id, left(p.caption, 160) AS caption, ${latestValueSql("views")} AS views FROM publications p
       WHERE p.master_content_id = $1 AND ${isOriginalSql("p")} ORDER BY p.published_at LIMIT 1`, [e.mcid],
    )).rows[0] ?? null;
    return { ...e, original: orig, variations: vars };
  }));
}

export { recommend } from "../../../src/metrics/trials";

export async function productionProgress() { return progressOf(db()); }
export async function breakoutRadar(windowH = 72) { return radarOf(db(), { windowH }); }
export async function unclassifiedReels(limit = 60) { return unclassifiedOf(db(), limit); }
export async function experimentEvidence(id: string) { return evidenceOf(db(), { id }); }
