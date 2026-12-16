import type pg from "pg";
import { snapshotJoinSql } from "../metrics/catalog.ts";
import { recommend } from "../metrics/trials.ts";
import { canonicalSha } from "../agents/hash.ts";

/**
 * The owner's Trial Reel decisions:
 * - deciding an experiment (pick the winning variant, or record that there is none), bound to the exact numbers shown;
 * - classifying new Instagram Reels as Trial Reels or regular posts, since Instagram's API has no Trial Reel flag.
 * Neither publishes anything. Sharing a winning Trial Reel with followers is done in Instagram by Hakim.
 */
type Db = pg.PoolClient | pg.Client;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export interface Evidence {
  id: string; code: string; status: string; masterContentId: string;
  variations: Array<{ id: string; code: string; publicationId: string | null; views: number | null; obsAgeH: number | null; observedAt: string | null }>;
  ready: boolean; verdict: string; tone: "good" | "warn" | "neutral"; suggested: string | null; sha: string;
}

/** What the owner sees before deciding: each variant's latest views and age, the evidence rule's verdict, and a hash of it. */
export async function experimentEvidence(db: Db | pg.Pool, ref: { id?: string; code?: string }, lock = false): Promise<Evidence | null> {
  const e = (await db.query(
    `SELECT id, experiment_code AS code, status, master_content_id FROM trial_experiments WHERE ${ref.id ? "id = $1::uuid" : "experiment_code = $1"}${lock ? " FOR UPDATE" : ""}`,
    [ref.id ?? ref.code])).rows[0];
  if (!e) return null;
  const vars = (await db.query(
    `SELECT v.id, v.variation_code AS code, v.publication_id AS "publicationId", s.views, s.at,
            (extract(epoch FROM s.at - p.published_at) / 3600)::float8 AS "obsAgeH"
     FROM trial_variations v LEFT JOIN publications p ON p.id = v.publication_id ${snapshotJoinSql()}
     WHERE v.experiment_id = $1 ORDER BY v.variation_code`, [e.id])).rows;
  const variations = vars.map((v) => ({
    id: v.id, code: v.code, publicationId: v.publicationId, views: v.views === null ? null : Number(v.views),
    obsAgeH: v.obsAgeH === null ? null : Math.round(Number(v.obsAgeH) * 10) / 10, observedAt: v.at ? new Date(v.at).toISOString() : null,
  }));
  const rec = recommend({ variations });
  const withData = variations.filter((v) => v.views !== null && v.obsAgeH !== null);
  const ready = withData.length >= 2 && Math.min(...withData.map((v) => v.obsAgeH as number)) >= 24;
  const sha = canonicalSha({ experiment: e.code, variations: variations.map(({ code, views, obsAgeH, observedAt }) => ({ code, views, obsAgeH, observedAt })) });
  return { id: e.id, code: e.code, status: e.status, masterContentId: e.master_content_id, variations, ready, verdict: rec.verdict, tone: rec.tone, suggested: rec.winner, sha };
}

/**
 * Owner decides an open experiment once every variant with data is at least 24 hours old. `choice` is a variant code
 * (the winner) or "none". The decision is refused if the numbers changed since the owner looked (a newer sync arrived).
 */
export async function decideExperiment(db: Db, user: { id: string; role: string }, id: string, choice: string, expectSha: string, note?: string) {
  if (user.role !== "owner") throw fail("Only the owner can decide an experiment");
  const ev = await experimentEvidence(db, { id }, true);
  if (!ev) throw fail("Experiment not found");
  if (!["running", "analysing"].includes(ev.status)) throw fail("This experiment was already decided or cancelled");
  if (ev.sha !== expectSha) throw fail("New numbers arrived since you looked. Review the experiment again and decide on the current numbers.");
  if (!ev.ready) throw fail("Too early: every variant needs view data from at least 24 hours after publishing.");
  const winner = choice === "none" ? null : ev.variations.find((v) => v.code === choice);
  if (choice !== "none" && !winner) throw fail("Pick one of this experiment's variants, or no winner");
  if (winner && winner.views === null) throw fail("That variant has no view data yet");
  const agreed = (winner?.code ?? null) === ev.suggested;
  const comment = [
    winner ? `Winner: ${winner.code}` : "No winner",
    `Evidence rule: ${ev.verdict}`,
    agreed ? null : "The owner's choice differs from the evidence rule.",
    note?.trim() ? `Note: ${note.trim().slice(0, 1000)}` : null,
  ].filter(Boolean).join("\n");
  // master_content_id stays empty on purpose: a content item's 'trial_experiment' approval is the lifecycle gate that lets
  // its trial variants be scheduled. Deciding a finished experiment must never open that gate.
  const ap = (await db.query(
    `INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, comment)
     VALUES ('trial_experiment', $1, $2, 'approved', $3, $4) RETURNING id`, [ev.id, ev.sha, user.id, comment])).rows[0];
  await db.query("UPDATE trial_experiments SET status = 'decided', owner_approval_id = $2 WHERE id = $1", [ev.id, ap.id]);
  await db.query(
    `UPDATE trial_variations SET performance_status = CASE WHEN id = $2 THEN 'winner' ELSE 'neutral' END
     WHERE experiment_id = $1 AND performance_status NOT IN ('graduated', 'retired')`, [ev.id, winner?.id ?? null]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'trial_experiment_decided', 'trial_experiment', $2, $3)",
    [user.id, ev.id, JSON.stringify({ code: ev.code, winner: winner?.code ?? null, suggested: ev.suggested, agreed, sha: ev.sha, approval: ap.id })]);
  return winner ? `${ev.code}: ${winner.code} is the winner. Share it with your followers in Instagram when you're ready.` : `${ev.code}: decided with no winner.`;
}

/** Instagram Reels the live API returned that haven't been classified as Trial Reels or regular posts. */
export async function unclassifiedReels(db: Db | pg.Pool, limit = 60) {
  const total = (await db.query(
    `SELECT count(*)::int AS n FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
     WHERE a.is_owned AND p.platform = 'instagram' AND p.media_kind = 'reel' AND NOT p.is_trial_reel AND p.profile_grid_visible IS NULL
       AND p.deleted_on_platform_at IS NULL`)).rows[0].n as number;
  const rows = (await db.query(
    `SELECT p.id, left(p.caption, 200) AS caption, p.permalink, p.thumbnail_url AS "thumbnailUrl", p.published_at AS "publishedAt", s.views, s.at AS "observedAt"
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id ${snapshotJoinSql()}
     WHERE a.is_owned AND p.platform = 'instagram' AND p.media_kind = 'reel' AND NOT p.is_trial_reel AND p.profile_grid_visible IS NULL
       AND p.deleted_on_platform_at IS NULL
     ORDER BY p.published_at DESC LIMIT $1`, [limit])).rows as Array<{ id: string; caption: string | null; permalink: string | null; thumbnailUrl: string | null; publishedAt: Date; views: number | null; observedAt: Date | null }>;
  return { total, rows };
}

/**
 * Owner records which new Reels are Trial Reels (hidden from the grid until shared to followers) and which are regular
 * posts. Only unclassified Reels change; a Reel already classified keeps its classification.
 */
export async function classifyReels(db: Db, user: { id: string; role: string }, ids: string[], as: "trial" | "regular") {
  if (user.role !== "owner") throw fail("Only the owner can classify Reels");
  const clean = [...new Set(ids.filter((x) => /^[0-9a-f-]{36}$/i.test(x)))].slice(0, 200);
  if (!clean.length) throw fail("Select at least one Reel");
  const r = await db.query(
    `UPDATE publications p SET is_trial_reel = $2, profile_grid_visible = $3
     FROM social_accounts a WHERE a.id = p.social_account_id AND a.is_owned AND p.id = ANY($1::uuid[])
       AND p.platform = 'instagram' AND p.media_kind = 'reel' AND NOT p.is_trial_reel AND p.profile_grid_visible IS NULL
     RETURNING p.id`, [clean, as === "trial", as !== "trial"]);
  if (!r.rowCount) throw fail("Those Reels were already classified");
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'reels_classified', 'publication', NULL, $2)",
    [user.id, JSON.stringify({ as, count: r.rowCount, ids: r.rows.map((x) => x.id) })]);
  return r.rowCount as number;
}
