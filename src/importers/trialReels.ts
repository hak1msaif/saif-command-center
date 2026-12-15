import type pg from "pg";

/**
 * Instagram's API has no field that says a Reel is a Trial Reel. Trial Reels are hidden from the profile grid
 * until graduated, so once the account owner confirms that their hidden Reels are Trial Reels, we mark them.
 * This is owner-confirmed attribution, recorded in the audit log, never an automatic inference.
 *
 * Only Reels published after Trial Reels existed (default: 2024-12-01) are marked; earlier hidden Reels are reported.
 */
export async function confirmHiddenReelsAsTrials(
  db: pg.ClientBase,
  o: { socialAccountId: string; confirmedBy: string; note: string; trialsAvailableFrom?: Date; actorUserId?: string | null },
): Promise<{ marked: number; alreadyMarked: number; tooEarly: number }> {
  const from = o.trialsAvailableFrom ?? new Date("2024-12-01T00:00:00Z");
  const r = await db.query(
    `WITH candidates AS (
       SELECT id, is_trial_reel, published_at >= $2 AS eligible
       FROM publications
       WHERE social_account_id = $1 AND platform = 'instagram' AND media_kind = 'reel' AND profile_grid_visible = false
     ), upd AS (
       UPDATE publications p SET is_trial_reel = true, match_method = COALESCE(p.match_method, 'owner_confirmed_hidden_from_grid')
       FROM candidates c WHERE p.id = c.id AND c.eligible AND NOT c.is_trial_reel
       RETURNING p.id
     )
     SELECT (SELECT count(*) FROM upd)::int AS marked,
            (SELECT count(*) FROM candidates WHERE eligible AND is_trial_reel)::int AS already,
            (SELECT count(*) FROM candidates WHERE NOT eligible)::int AS too_early`,
    [o.socialAccountId, from],
  );
  const res = { marked: r.rows[0].marked, alreadyMarked: r.rows[0].already, tooEarly: r.rows[0].too_early };
  await db.query(
    `INSERT INTO audit_log (actor_user_id, actor_service, action, subject_type, subject_id, detail)
     VALUES ($1, 'importer', 'confirm_hidden_reels_as_trials', 'social_account', $2, $3)`,
    [o.actorUserId ?? null, o.socialAccountId, JSON.stringify({ ...res, confirmedBy: o.confirmedBy, note: o.note, trialsAvailableFrom: from })],
  );
  return res;
}
