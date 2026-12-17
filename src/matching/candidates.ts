import type pg from "pg";
import { randomUUID } from "node:crypto";
import { captionKey, captionWords, scorePair, type PairScore } from "./signals.ts";

/**
 * Cross-platform creative matching (migration 0021). The worker proposes candidate pairs of publications that look
 * like the same video; nothing is linked until the owner confirms a pair. Confirming links both publications to one
 * master creative (an existing one, or a new 'historical_match' master). Every publication keeps its own id, metrics,
 * classification, URL and thumbnail. Matching never reads or writes the Instagram Reel classification.
 */
type Db = pg.PoolClient | pg.Client | pg.Pool;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export const VIDEO_KINDS = ["reel", "video", "short", "long_form"] as const;
const VIDEO_KINDS_SQL = VIDEO_KINDS.map((k) => `'${k}'`).join(",");
/** Publications this far apart are never compared. */
export const WINDOW_DAYS = 7;
/** Below this a pair is not stored. */
export const MIN_SCORE = 0.5;
/** Each publication keeps at most this many open candidates (its best ones). */
export const PER_PUBLICATION = 3;
/** A caption used word for word on more posts than this is a template (a standing call to action) and is ignored. */
export const TEMPLATE_CAPTION_POSTS = 5;

interface Pub {
  id: string; platform: string; published: Date; caption: string | null; dur: number | null; hash: string | null; master: string | null;
}

/** Scores every pair of owned videos published within WINDOW_DAYS of each other and stores the plausible ones. */
export async function generateCandidates(db: Db, opts: { windowDays?: number } = {}) {
  const windowMs = (opts.windowDays ?? WINDOW_DAYS) * 86_400_000;
  const pubs: Pub[] = (await db.query(
    `SELECT p.id, p.platform::text AS platform, p.published_at AS published,
            NULLIF(concat_ws(' ', p.title, p.caption), '') AS caption, p.duration_ms AS dur, p.thumb_dhash AS hash,
            p.master_content_id AS master
       FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
      WHERE a.is_owned AND p.deleted_on_platform_at IS NULL AND p.published_at IS NOT NULL AND p.media_kind IN (${VIDEO_KINDS_SQL})
      ORDER BY p.published_at`)).rows;
  // Pairs a reviewer already decided are never proposed again.
  const decided = new Set<string>((await db.query(
    "SELECT pub_a::text || '|' || pub_b::text AS k FROM creative_match_candidates WHERE status <> 'pending'")).rows.map((r) => r.k));

  // Template captions (the same words on many posts) say nothing about which video it is: compare without them.
  const keys = pubs.map((p) => captionKey(p.caption));
  const freq = new Map<string, number>();
  for (const k of keys) if (k) freq.set(k, (freq.get(k) ?? 0) + 1);
  const cap = pubs.map((p, i) => ((freq.get(keys[i]!) ?? 0) > TEMPLATE_CAPTION_POSTS ? null : p.caption));
  const templates = [...freq.values()].filter((v) => v > TEMPLATE_CAPTION_POSTS).length;
  const words = cap.map((c) => captionWords(c).length);
  const found: Array<{ a: string; b: string; relation: "cross_post" | "variant"; s: PairScore }> = [];
  let compared = 0;
  for (let i = 0; i < pubs.length; i++) {
    const x = pubs[i]!;
    for (let j = i + 1; j < pubs.length; j++) {
      const y = pubs[j]!;
      if (y.published.getTime() - x.published.getTime() > windowMs) break;
      if (x.master && x.master === y.master) continue;              // already the same creative
      const [a, b, ca, cb] = x.id < y.id ? [x, y, cap[i] ?? null, cap[j] ?? null] : [y, x, cap[j] ?? null, cap[i] ?? null];
      if (decided.has(`${a.id}|${b.id}`)) continue;
      // Without any caption words, a duration or a thumbnail there is nothing to compare but the date: skip.
      if (words[i]! < 3 && words[j]! < 3 && !(x.dur && y.dur) && !(x.hash && y.hash)) continue;
      compared++;
      const relation = x.platform === y.platform ? "variant" : "cross_post";
      const s = scorePair({
        relation, platformA: a.platform, platformB: b.platform, publishedA: a.published, publishedB: b.published,
        captionA: ca, captionB: cb, durA: a.dur, durB: b.dur, hashA: a.hash, hashB: b.hash,
      });
      if (s.score < MIN_SCORE) continue;
      // Timing or captions alone are never a match: a thumbnail or duration has to agree too. (Caption-only pairs were
      // mostly reworded calls to action on different videos.)
      if (s.signals.independent.length === 0) continue;
      found.push({ a: a.id, b: b.id, relation, s });
    }
  }
  // Keep each publication's best few.
  found.sort((p, q) => q.s.score - p.s.score);
  const per = new Map<string, number>();
  const keep = found.filter((f) => {
    const na = per.get(f.a) ?? 0, nb = per.get(f.b) ?? 0;
    if (na >= PER_PUBLICATION || nb >= PER_PUBLICATION) return false;
    per.set(f.a, na + 1); per.set(f.b, nb + 1);
    return true;
  });

  let stored = 0;
  for (let i = 0; i < keep.length; i += 500) {
    const chunk = keep.slice(i, i + 500);
    const r = await db.query(
      `INSERT INTO creative_match_candidates (pub_a, pub_b, relation, score, confidence, signals)
       SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::numeric[], $5::text[], $6::jsonb[])
       ON CONFLICT (pub_a, pub_b) DO UPDATE SET relation = EXCLUDED.relation, score = EXCLUDED.score,
         confidence = EXCLUDED.confidence, signals = EXCLUDED.signals
       WHERE creative_match_candidates.status = 'pending'
         AND (creative_match_candidates.score, creative_match_candidates.signals) IS DISTINCT FROM (EXCLUDED.score, EXCLUDED.signals)`,
      [chunk.map((c) => c.a), chunk.map((c) => c.b), chunk.map((c) => c.relation), chunk.map((c) => c.s.score),
        chunk.map((c) => c.s.confidence), chunk.map((c) => JSON.stringify(c.s.signals))]);
    stored += r.rowCount ?? 0;
  }
  // Open candidates that no longer qualify (new evidence lowered them, or the pair got linked another way).
  const stale = await db.query(
    `UPDATE creative_match_candidates c SET status = 'superseded'
      WHERE c.status = 'pending' AND NOT (c.pub_a::text || '|' || c.pub_b::text = ANY($1::text[]))`,
    [keep.map((k) => `${k.a}|${k.b}`)]);
  return { publications: pubs.length, templateCaptions: templates, compared, candidates: keep.length, written: stored, superseded: stale.rowCount ?? 0 };
}

export interface CandidateFilter { status?: "pending" | "confirmed" | "rejected" | "all"; confidence?: "high" | "medium" | "low" | "all"; relation?: "cross_post" | "variant" | "all"; page?: number; perPage?: number }

const pubCols = (p: string) => `json_build_object('id', ${p}.id, 'platform', ${p}.platform, 'kind', ${p}.media_kind, 'publishedAt', ${p}.published_at,
  'caption', left(coalesce(${p}.title, ${p}.caption), 280), 'permalink', ${p}.permalink, 'durationMs', ${p}.duration_ms,
  'reelClass', ${p}.reel_class, 'master', (SELECT m.master_code FROM master_contents m WHERE m.id = ${p}.master_content_id),
  'hasThumb', EXISTS (SELECT 1 FROM thumbnail_cache t WHERE t.publication_id = ${p}.id AND t.bytes IS NOT NULL))`;

export async function listCandidates(db: Db, f: CandidateFilter = {}) {
  const where: string[] = [], args: unknown[] = [];
  const status = f.status ?? "pending";
  if (status !== "all") { args.push(status); where.push(`c.status = $${args.length}`); }
  if (f.confidence && f.confidence !== "all") { args.push(f.confidence); where.push(`c.confidence = $${args.length}`); }
  if (f.relation && f.relation !== "all") { args.push(f.relation); where.push(`c.relation = $${args.length}`); }
  const per = Math.min(Math.max(f.perPage ?? 50, 1), 200), page = Math.max(f.page ?? 1, 1);
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await db.query(`SELECT count(*)::int AS n FROM creative_match_candidates c ${w}`, args)).rows[0].n as number;
  const rows = (await db.query(
    `SELECT c.id::text AS id, c.relation, c.score::float AS score, c.confidence, c.signals, c.status, c.decided_at AS "decidedAt",
            ${pubCols("a")} AS a, ${pubCols("b")} AS b
       FROM creative_match_candidates c JOIN publications a ON a.id = c.pub_a JOIN publications b ON b.id = c.pub_b
       ${w} ORDER BY c.score DESC, c.id LIMIT ${per} OFFSET ${(page - 1) * per}`, args)).rows;
  return { total, page, perPage: per, rows };
}

async function audit(db: Db, userId: string, action: string, subjectId: string, detail: unknown) {
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'publication', $3, $4)",
    [userId, action, subjectId, JSON.stringify(detail)]);
}

/**
 * Owner decision on one candidate. confirm links both publications to the same master creative: an existing master of
 * either one, or a new 'historical_match' master. Refused when they already belong to two different masters.
 */
export async function decideCandidate(db: pg.PoolClient | pg.Client, user: { id: string; role: string }, candidateId: string, decision: "confirm" | "reject") {
  if (user.role !== "owner") throw fail("Only the owner can review matches");
  await db.query("BEGIN");
  try {
    const c = (await db.query("SELECT * FROM creative_match_candidates WHERE id = $1 FOR UPDATE", [candidateId])).rows[0];
    if (!c) throw fail("That match no longer exists");
    if (c.status !== "pending") throw fail(`That match was already ${c.status}`);
    const batch = randomUUID();
    if (decision === "reject") {
      await db.query("UPDATE creative_match_candidates SET status = 'rejected', decided_by = $2, decided_at = now() WHERE id = $1", [c.id, user.id]);
      await audit(db, user.id, "creative_match_rejected", c.pub_a, { candidate: c.id, pub_b: c.pub_b, score: c.score, batch });
      await db.query("COMMIT");
      return { status: "rejected" as const, master: null };
    }
    const ps = (await db.query(
      `SELECT p.id, p.platform::text AS platform, p.published_at, p.master_content_id, p.variant_of, coalesce(p.title, p.caption) AS caption
         FROM publications p WHERE p.id = ANY($1::uuid[]) ORDER BY p.published_at NULLS LAST, p.id FOR UPDATE`, [[c.pub_a, c.pub_b]])).rows;
    if (ps.length !== 2) throw fail("One of those posts no longer exists");
    const masters = [...new Set(ps.map((p) => p.master_content_id).filter(Boolean))];
    if (masters.length > 1) throw fail("Those posts already belong to two different master creatives; unlink one first");
    let master = masters[0] as string | undefined;
    if (!master) {
      const words = captionWords(ps[0].caption).slice(0, 10).join(" ");
      master = (await db.query(
        `INSERT INTO master_contents (working_title, origin, created_by, concept_summary)
         VALUES ($1, 'historical_match', $2, 'Matched from published posts by the owner') RETURNING id`,
        [words ? `Published: ${words}` : `Published ${ps[0].platform} post`, user.id])).rows[0].id as string;
    }
    for (const p of ps) {
      if (p.master_content_id) continue;
      await db.query("UPDATE publications SET master_content_id = $2, match_method = 'manual', match_confidence = $3 WHERE id = $1", [p.id, master, c.score]);
    }
    // A same-platform pair is a variant: the later post is recorded as a variant of the earlier one.
    if (c.relation === "variant" && !ps[1].variant_of) {
      await db.query("UPDATE publications SET variant_of = $2 WHERE id = $1", [ps[1].id, ps[0].id]);
    }
    await db.query("UPDATE creative_match_candidates SET status = 'confirmed', decided_by = $2, decided_at = now() WHERE id = $1", [c.id, user.id]);
    // Other open candidates that would now join two different masters can't be confirmed any more.
    await db.query(
      `UPDATE creative_match_candidates x SET status = 'superseded'
         FROM publications a, publications b
        WHERE x.status = 'pending' AND a.id = x.pub_a AND b.id = x.pub_b
          AND (a.master_content_id = b.master_content_id OR (a.master_content_id IS NOT NULL AND b.master_content_id IS NOT NULL))`);
    const code = (await db.query("SELECT master_code FROM master_contents WHERE id = $1", [master])).rows[0].master_code as string;
    await audit(db, user.id, "creative_match_confirmed", c.pub_a, { candidate: c.id, pub_b: c.pub_b, score: c.score, master: code, relation: c.relation, batch });
    await db.query("COMMIT");
    return { status: "confirmed" as const, master: code };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
}

/**
 * Owner confirms every pending high-confidence cross-post at once (caption, timing and a thumbnail or length all agree).
 * Each pair goes through decideCandidate on its own, so the same checks and audit rows apply and one refusal (say, two
 * different masters) only skips that pair. Variants and lower confidence always stay one by one.
 */
export async function confirmHighConfidence(pool: pg.Pool, user: { id: string; role: string }, limit = 500) {
  if (user.role !== "owner") throw fail("Only the owner can review matches");
  const ids = (await pool.query(
    `SELECT id::text FROM creative_match_candidates WHERE status = 'pending' AND confidence = 'high' AND relation = 'cross_post'
      ORDER BY score DESC, id LIMIT $1`, [limit])).rows.map((r) => r.id as string);
  let confirmed = 0, skipped = 0;
  const reasons: string[] = [];
  for (const id of ids) {
    const c = await pool.connect();
    try {
      const st = (await c.query("SELECT status FROM creative_match_candidates WHERE id = $1", [id])).rows[0]?.status;
      if (st !== "pending") { skipped++; continue; }   // superseded by an earlier confirm in this run
      await decideCandidate(c, user, id, "confirm");
      confirmed++;
    } catch (e) {
      skipped++;
      if (reasons.length < 5) reasons.push(`${id}: ${(e as Error).message}`);
    } finally {
      c.release();
    }
  }
  return { considered: ids.length, confirmed, skipped, reasons };
}

/** Takes one publication out of a master the owner matched it to. Production masters (made by the pipeline) are refused. */
export async function unlinkPublication(db: pg.PoolClient | pg.Client, user: { id: string; role: string }, publicationId: string) {
  if (user.role !== "owner") throw fail("Only the owner can unlink matches");
  await db.query("BEGIN");
  try {
    const p = (await db.query(
      `SELECT p.id, p.master_content_id, p.match_method, m.origin, m.master_code FROM publications p
         LEFT JOIN master_contents m ON m.id = p.master_content_id WHERE p.id = $1 FOR UPDATE OF p`, [publicationId])).rows[0];
    if (!p) throw fail("That post doesn't exist");
    if (!p.master_content_id) throw fail("That post isn't linked to a master creative");
    if (p.match_method !== "manual" || p.origin !== "historical_match") throw fail("Only links made by match review can be undone here");
    await db.query("UPDATE publications SET master_content_id = NULL, match_method = NULL, match_confidence = NULL WHERE id = $1", [p.id]);
    await db.query("UPDATE publications SET variant_of = NULL WHERE variant_of = $1 OR (id = $1)", [p.id]);
    // Confirmed pairs that involved it go back to review.
    await db.query("UPDATE creative_match_candidates SET status = 'pending', decided_by = NULL, decided_at = NULL WHERE status = 'confirmed' AND (pub_a = $1 OR pub_b = $1)", [p.id]);
    const left = (await db.query("SELECT count(*)::int AS n FROM publications WHERE master_content_id = $1", [p.master_content_id])).rows[0].n as number;
    if (left <= 1) {
      await db.query("UPDATE publications SET master_content_id = NULL, match_method = NULL, match_confidence = NULL, variant_of = NULL WHERE master_content_id = $1", [p.master_content_id]);
      await db.query("DELETE FROM master_contents WHERE id = $1 AND origin = 'historical_match'", [p.master_content_id]);
    }
    await audit(db, user.id, "creative_match_unlinked", p.id, { master: p.master_code, master_removed: left <= 1 });
    await db.query("COMMIT");
    return { master: p.master_code as string, masterRemoved: left <= 1 };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
}

/**
 * Uploads vs unique creatives. Until every candidate is reviewed, an unlinked post counts as its own creative, so
 * "unique creatives" is an upper bound; the confirmed figure only counts posts the owner (or the publishing queue)
 * linked.
 */
export async function matchingSummary(db: Db) {
  const per = (await db.query(
    `SELECT p.platform::text AS platform, count(*)::int AS uploads,
            count(*) FILTER (WHERE p.master_content_id IS NOT NULL)::int AS linked,
            count(*) FILTER (WHERE p.thumb_dhash IS NOT NULL)::int AS fingerprinted,
            count(*) FILTER (WHERE p.duration_ms IS NOT NULL)::int AS with_duration
       FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
      WHERE a.is_owned AND p.deleted_on_platform_at IS NULL AND p.media_kind IN (${VIDEO_KINDS_SQL})
      GROUP BY 1 ORDER BY 1`)).rows;
  const t = (await db.query(
    `SELECT count(*)::int AS uploads,
            count(DISTINCT coalesce(p.master_content_id::text, p.id::text))::int AS unique_upper_bound,
            count(DISTINCT p.master_content_id)::int AS linked_masters,
            count(DISTINCT p.master_content_id) FILTER (WHERE (SELECT count(DISTINCT q.platform) FROM publications q WHERE q.master_content_id = p.master_content_id) > 1)::int AS cross_platform_masters,
            count(*) FILTER (WHERE p.variant_of IS NOT NULL)::int AS variants
       FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
      WHERE a.is_owned AND p.deleted_on_platform_at IS NULL AND p.media_kind IN (${VIDEO_KINDS_SQL})`)).rows[0];
  const c = (await db.query(
    `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE status = 'pending' AND confidence = 'high')::int AS pending_high,
            count(*) FILTER (WHERE status = 'pending' AND confidence = 'high' AND relation = 'cross_post')::int AS pending_high_cross,
            count(*) FILTER (WHERE status = 'pending' AND confidence = 'medium')::int AS pending_medium,
            count(*) FILTER (WHERE status = 'pending' AND confidence = 'low')::int AS pending_low,
            count(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
            count(*) FILTER (WHERE status = 'rejected')::int AS rejected
       FROM creative_match_candidates`)).rows[0];
  return { platforms: per, totals: t, candidates: c };
}
