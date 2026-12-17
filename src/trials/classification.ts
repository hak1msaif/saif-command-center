import type pg from "pg";
import { randomUUID } from "node:crypto";
import { snapshotJoinSql } from "../metrics/catalog.ts";

/**
 * Instagram Reel classification (migration 0020). Instagram's API has no Trial Reel field, so a Reel is only
 * 'original', 'trial' or 'graduated_trial' when the owner said so (or the Command Center published it itself);
 * everything else is 'unclassified' and is left out of any benchmark that depends on the split.
 * Sync jobs never write these columns, so the owner's choices survive every sync.
 */
type Db = pg.PoolClient | pg.Client | pg.Pool;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export const REEL_CLASSES = ["original", "trial", "graduated_trial", "unclassified"] as const;
export type ReelClass = (typeof REEL_CLASSES)[number];
export const REEL_CLASS_LABEL: Record<ReelClass, string> = {
  original: "Original", trial: "Trial Reel", graduated_trial: "Graduated Trial Reel", unclassified: "Unclassified",
};

/** SQL: the publication counts as an original post (not a Trial Reel, and classified if it is an Instagram Reel). */
export const isOriginalSql = (p = "p") => `(${p}.platform <> 'instagram' OR ${p}.media_kind <> 'reel' OR ${p}.reel_class = 'original')`;
/** SQL: the publication is an Instagram Reel nobody has classified yet. */
export const isUnclassifiedSql = (p = "p") => `(${p}.reel_class = 'unclassified')`;

export interface ClassFilter {
  cls?: ReelClass | "all" | "flagged"; source?: "none" | "owner" | "publish_job" | "all"; locked?: "yes" | "no" | "all";
  shared?: "yes" | "no" | "all"; month?: string; q?: string; sort?: "new" | "old" | "views"; page?: number; perPage?: number;
}

const ownedReel = `a.is_owned AND p.platform = 'instagram' AND p.media_kind = 'reel' AND p.deleted_on_platform_at IS NULL`;

function where(f: ClassFilter, args: unknown[]): string {
  const w = [ownedReel];
  if (f.cls === "flagged") w.push("p.reel_class = 'trial' AND p.shared_to_feed IS TRUE");
  else if (f.cls && f.cls !== "all") { args.push(f.cls); w.push(`p.reel_class = $${args.length}::reel_class`); }
  if (f.source && f.source !== "all") { args.push(f.source); w.push(`p.reel_class_source = $${args.length}`); }
  if (f.locked === "yes") w.push("p.reel_class_locked");
  if (f.locked === "no") w.push("NOT p.reel_class_locked");
  if (f.shared === "yes") w.push("p.shared_to_feed IS TRUE");
  if (f.shared === "no") w.push("p.shared_to_feed IS FALSE");
  if (f.month && /^\d{4}-\d{2}$/.test(f.month)) { args.push(f.month); w.push(`to_char(p.published_at AT TIME ZONE 'America/New_York', 'YYYY-MM') = $${args.length}`); }
  if (f.q?.trim()) { args.push(`%${f.q.trim().slice(0, 100).replace(/[%_\\]/g, (c) => "\\" + c)}%`); w.push(`p.caption ILIKE $${args.length}`); }
  return w.join(" AND ");
}

export interface ClassRow {
  id: string; caption: string | null; permalink: string | null; thumbnailUrl: string | null; publishedAt: Date;
  cls: ReelClass; source: string; locked: boolean; note: string | null; setAt: Date | null; sharedToFeed: boolean | null;
  sharedChangedAt: Date | null; legacyTrial: boolean | null; views: number | null; observedAt: Date | null; masterCode: string | null;
}

/** Reels for the owner's review screen, newest first, with the evidence we have for each. */
export async function classificationRows(db: Db, f: ClassFilter = {}) {
  const args: unknown[] = [];
  const w = where(f, args);
  const per = Math.min(Math.max(f.perPage ?? 120, 1), 300);
  const page = Math.max(f.page ?? 1, 1);
  const total = (await db.query(`SELECT count(*)::int AS n FROM publications p JOIN social_accounts a ON a.id = p.social_account_id WHERE ${w}`, args)).rows[0].n as number;
  const order = f.sort === "old" ? "p.published_at ASC" : f.sort === "views" ? "s.views DESC NULLS LAST, p.published_at DESC" : "p.published_at DESC";
  const rows = (await db.query(
    `SELECT p.id, left(p.caption, 300) AS caption, p.permalink, p.thumbnail_url AS "thumbnailUrl", p.published_at AS "publishedAt",
            p.reel_class::text AS cls, p.reel_class_source AS source, p.reel_class_locked AS locked, p.reel_class_note AS note,
            p.reel_class_set_at AS "setAt", p.shared_to_feed AS "sharedToFeed", p.shared_to_feed_changed_at AS "sharedChangedAt",
            p.legacy_is_trial_reel AS "legacyTrial", s.views, s.at AS "observedAt", m.master_code AS "masterCode"
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id LEFT JOIN master_contents m ON m.id = p.master_content_id
     ${snapshotJoinSql()}
     WHERE ${w} ORDER BY ${order} LIMIT ${per} OFFSET ${(page - 1) * per}`, args)).rows as ClassRow[];
  return { total, page, perPage: per, rows };
}

/** Counts behind every classification-dependent number, with where each label came from. */
export async function classificationSummary(db: Db) {
  const r = (await db.query(
    `SELECT count(*)::int AS reels,
            count(*) FILTER (WHERE p.reel_class = 'original')::int AS original,
            count(*) FILTER (WHERE p.reel_class = 'trial')::int AS trial,
            count(*) FILTER (WHERE p.reel_class = 'graduated_trial')::int AS graduated,
            count(*) FILTER (WHERE p.reel_class = 'unclassified')::int AS unclassified,
            count(*) FILTER (WHERE p.reel_class_locked)::int AS locked,
            count(*) FILTER (WHERE p.reel_class_source = 'owner')::int AS by_owner,
            count(*) FILTER (WHERE p.reel_class_source = 'publish_job')::int AS by_publish_job,
            count(*) FILTER (WHERE p.shared_to_feed IS TRUE)::int AS shared_to_feed,
            count(*) FILTER (WHERE p.shared_to_feed IS FALSE)::int AS not_shared_to_feed,
            count(*) FILTER (WHERE p.shared_to_feed IS NULL)::int AS shared_unknown,
            count(*) FILTER (WHERE p.legacy_is_trial_reel)::int AS legacy_trial_labels,
            count(*) FILTER (WHERE p.reel_class = 'trial' AND p.shared_to_feed IS TRUE)::int AS flagged
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id WHERE ${ownedReel}`)).rows[0];
  const last = (await db.query(
    `SELECT e.created_at AS at, e.source, count(*)::int AS changed, e.batch_id AS batch, min(e.note) AS note
     FROM publication_class_events e GROUP BY e.batch_id, e.created_at, e.source ORDER BY e.created_at DESC LIMIT 5`)).rows;
  return { ...r, recent_changes: last } as Record<string, any>;
}

export interface SetClassResult { changed: number; skippedLocked: number; unchanged: number; batchId: string }

/**
 * Owner classifies (or corrects) Instagram Reels and/or locks them. A locked Reel keeps its class until it is
 * unlocked: pass lock=false with the new class to unlock and correct in one explicit step.
 */
export async function setReelClassification(db: Db, user: { id: string; role: string },
  ids: string[], o: { to?: ReelClass; lock?: boolean; note?: string | null; onlyUnclassified?: boolean }): Promise<SetClassResult> {
  if (user.role !== "owner") throw fail("Only the owner can classify Reels");
  if (o.to && !REEL_CLASSES.includes(o.to)) throw fail("Unknown classification");
  if (!o.to && o.lock === undefined) throw fail("Choose a classification or lock/unlock");
  const clean = [...new Set(ids.filter((x) => /^[0-9a-f-]{36}$/i.test(x)))].slice(0, 500);
  if (!clean.length) throw fail("Select at least one Reel");
  const note = o.note?.trim().slice(0, 500) || null;
  const rows = (await db.query(
    `SELECT p.id, p.reel_class::text AS cls, p.reel_class_locked AS locked
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
     WHERE p.id = ANY($1::uuid[]) AND ${ownedReel} FOR UPDATE OF p`, [clean])).rows as Array<{ id: string; cls: ReelClass; locked: boolean }>;
  if (!rows.length) throw fail("None of those are your Instagram Reels");
  const batchId = randomUUID();
  let changed = 0, skippedLocked = 0, unchanged = 0;
  for (const r of rows) {
    const toLocked = o.lock ?? r.locked;
    let toCls = o.to ?? r.cls;
    if (o.onlyUnclassified && r.cls !== "unclassified") toCls = r.cls;
    if (r.locked && toLocked && toCls !== r.cls) { skippedLocked++; continue; }
    if (toCls === r.cls && toLocked === r.locked) { unchanged++; continue; }
    await db.query(
      `UPDATE publications SET reel_class = $2::reel_class, reel_class_locked = $3,
              reel_class_source = CASE WHEN $2::reel_class = reel_class THEN reel_class_source WHEN $2 = 'unclassified' THEN 'none' ELSE 'owner' END,
              reel_class_set_by = CASE WHEN $2::reel_class = reel_class THEN reel_class_set_by ELSE $4::uuid END,
              reel_class_set_at = CASE WHEN $2::reel_class = reel_class THEN reel_class_set_at ELSE now() END,
              reel_class_note = coalesce($5, CASE WHEN $2::reel_class = reel_class THEN reel_class_note END)
       WHERE id = $1`, [r.id, toCls, toLocked, user.id, note]);
    await db.query(
      `INSERT INTO publication_class_events (publication_id, from_class, to_class, from_locked, to_locked, source, actor_user_id, batch_id, note)
       VALUES ($1, $2::reel_class, $3::reel_class, $4, $5, 'owner', $6, $7, $8)`, [r.id, r.cls, toCls, r.locked, toLocked, user.id, batchId, note]);
    changed++;
  }
  if (changed) await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'reels_classified', 'publication', NULL, $2)",
    [user.id, JSON.stringify({ batch: batchId, to: o.to ?? null, lock: o.lock ?? null, changed, skippedLocked, unchanged, ids: rows.map((x) => x.id).slice(0, 500) })]);
  return { changed, skippedLocked, unchanged, batchId };
}

/** The change history of one Reel's classification, newest first. */
export async function classificationHistory(db: Db, publicationId: string) {
  return (await db.query(
    `SELECT e.created_at AS at, e.from_class::text AS "from", e.to_class::text AS "to", e.from_locked AS "fromLocked", e.to_locked AS "toLocked",
            e.source, u.display_name AS actor, e.note
     FROM publication_class_events e LEFT JOIN app_users u ON u.id = e.actor_user_id
     WHERE e.publication_id = $1 ORDER BY e.created_at DESC, e.id DESC LIMIT 50`, [publicationId])).rows;
}
