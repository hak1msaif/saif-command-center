/**
 * Publishing queue (directive section on automated publishing; approved by Hakim 2026-12-17 for Instagram, TikTok, YouTube).
 *
 * Rules this file keeps:
 * - A post goes out only for the exact approved version: the finished edit's SHA-256, the account, the caption, the time and
 *   every platform setting are hashed together (publishJobHash). The owner approves that hash; the database guard on
 *   publish_jobs refuses any posting state without it. Changing anything after approval withdraws the approval.
 * - The finished edit itself must carry the owner's final-edit approval, checked again right before posting.
 * - The emergency pause stops everything (the guard also refuses to start a post while paused).
 * - A publish call is never repeated blindly: when its answer is lost the job waits for a person (manual_required).
 * - YouTube uploads are held until Google's API audit passes (unaudited uploads are locked private for good).
 */
import type pg from "pg";
import { idempotencyKey, publishJobHash } from "./jobHash.ts";
import { type JobInput, type StepResult, TT_PRIVACY, type VideoSource } from "./platforms.ts";

type Db = pg.Pool | pg.PoolClient;
export type Platform = "instagram" | "tiktok" | "youtube";
export interface User { id: string; role: string }

export class PublishError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** Posts per account per 24 hours we allow ourselves (below each platform's own cap). */
export const DAILY_CAP: Record<Platform, number> = { instagram: 50, tiktok: 15, youtube: 50 };
export const CAPTION_MAX: Record<Platform, number> = { instagram: 2200, tiktok: 2200, youtube: 5000 };
const RETRY_BASE_MIN = 5;
const PROCESSING_LIMIT_H = 24;

const owner = (u: User) => { if (u.role !== "owner") throw new PublishError("Only the owner can do this", 403); };
const staff = (u: User) => { if (!["owner", "admin"].includes(u.role)) throw new PublishError("Not allowed", 403); };

async function audit(db: Db, user: string | null, action: string, subjectType: string, subjectId: string, detail: object) {
  await db.query("INSERT INTO audit_log (actor_user_id, actor_service, action, subject_type, subject_id, detail) VALUES ($1, $2, $3, $4, $5, $6)",
    [user, user ? null : "worker", action, subjectType, subjectId, JSON.stringify(detail)]);
}

export async function inTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Moves the content item along its lifecycle when the gates allow it; never blocks publishing if they don't. */
async function tryMove(c: pg.PoolClient, mcId: string, to: string, userId: string | null, reason: string): Promise<boolean> {
  await c.query("SAVEPOINT pub_move");
  try {
    const cur = (await c.query("SELECT lifecycle_state::text AS s FROM master_contents WHERE id = $1", [mcId])).rows[0]?.s as string | null;
    if (!cur) { await c.query("RELEASE SAVEPOINT pub_move"); return false; }
    const ahead = (await c.query("SELECT $1::content_state < $2::content_state AS ahead", [cur, to])).rows[0].ahead as boolean;
    if (!ahead) { await c.query("RELEASE SAVEPOINT pub_move"); return false; }
    await c.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, actor_service, reason) VALUES ($1, $2, $3, $4, $5)",
      [mcId, to, userId, userId ? null : "publishing", reason]);
    await c.query("RELEASE SAVEPOINT pub_move");
    return true;
  } catch {
    await c.query("ROLLBACK TO SAVEPOINT pub_move");
    return false;
  }
}

async function content(db: Db, code: string, lock = false) {
  const r = (await db.query(`SELECT id, master_code, working_title, lifecycle_state::text AS state FROM master_contents WHERE master_code = $1 ${lock ? "FOR UPDATE" : ""}`, [code])).rows[0];
  if (!r) throw new PublishError("Content not found", 404);
  return r as { id: string; master_code: string; working_title: string | null; state: string | null };
}

// ------------------------------------------------------------------------------------------------ finished edit

export interface FinalEdit { approvalId: string; assetId: string; sha256: string; version: number; storageUri: string; bytes: number; mime: string }

/** The finished edit the owner approved for this item, if the approval still stands (same rules as the lifecycle gate). */
export async function approvedFinalEdit(db: Db, mcId: string): Promise<FinalEdit | null> {
  const r = (await db.query(
    `SELECT a.id AS approval_id, ca.id AS asset_id, ca.sha256, ca.version, ca.storage_uri, ca.bytes, ca.mime_type
       FROM approvals a JOIN creative_assets ca ON ca.id = a.subject_id
      WHERE a.master_content_id = $1 AND a.subject_type = 'final_asset'
        AND NOT EXISTS (SELECT 1 FROM approval_revocations r WHERE r.approval_id = a.id)
      ORDER BY a.decided_at DESC, a.id DESC LIMIT 1`, [mcId])).rows[0];
  if (!r) return null;
  const ok = (await db.query("SELECT content_gate_passed($1, 'final_asset') AS ok", [mcId])).rows[0].ok as boolean;
  if (!ok) return null;
  return { approvalId: r.approval_id, assetId: r.asset_id, sha256: r.sha256, version: r.version, storageUri: r.storage_uri, bytes: Number(r.bytes ?? 0), mime: r.mime_type ?? "video/mp4" };
}

/** Owner approves one uploaded finished edit, bound to the SHA-256 the server confirmed. */
export async function approveFinalEdit(pool: pg.Pool, user: User, code: string, assetId: string, expectSha: string) {
  owner(user);
  return inTx(pool, async (c) => {
    const mc = await content(c, code, true);
    const a = (await c.query(
      `SELECT id, sha256, version, kind::text AS kind,
              (SELECT max(version) FROM creative_assets WHERE master_content_id = $2 AND kind = 'final_master') AS latest
         FROM creative_assets WHERE id = $1 AND master_content_id = $2`, [assetId, mc.id])).rows[0];
    if (!a || a.kind !== "final_master") throw new PublishError("Finished edit not found", 404);
    if (!a.sha256) throw new PublishError("This file hasn't been checked yet; wait for the check to finish", 409);
    if (a.sha256 !== expectSha) throw new PublishError("The file's fingerprint doesn't match what you reviewed", 409);
    if (a.version !== a.latest) throw new PublishError("A newer version was uploaded; review that one", 409);
    const ap = (await c.query(
      `INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, master_content_id)
       VALUES ('final_asset', $1, $2, 'approved', $3, $4) RETURNING id`, [a.id, a.sha256, user.id, mc.id])).rows[0];
    const moved = await tryMove(c, mc.id, "final_edit_approved", user.id, `Final edit v${a.version} approved`);
    await audit(c, user.id, "final_edit_approved", "master_content", mc.id, { asset_id: a.id, version: a.version, sha256: a.sha256, approval_id: ap.id, moved });
    return { approvalId: ap.id as string };
  });
}

/** Withdraws the final-edit approval. Approved posts of that file lose their approval too. */
export async function revokeFinalEdit(pool: pg.Pool, user: User, code: string, reason: string | null) {
  owner(user);
  return inTx(pool, async (c) => {
    const mc = await content(c, code, true);
    const fe = await approvedFinalEdit(c, mc.id);
    if (!fe) throw new PublishError("There is no standing final-edit approval", 409);
    const inFlight = (await c.query("SELECT count(*)::int AS n FROM publish_jobs WHERE asset_id = $1 AND status IN ('uploading','processing','verifying')", [fe.assetId])).rows[0].n as number;
    if (inFlight) throw new PublishError("A post of this edit is going out right now; pause publishing first", 409);
    await c.query("INSERT INTO approval_revocations (approval_id, revoked_by, reason) VALUES ($1, $2, $3)", [fe.approvalId, user.id, reason]);
    const jobs = (await c.query("SELECT id FROM publish_jobs WHERE asset_id = $1 AND status IN ('approved','queued') FOR UPDATE", [fe.assetId])).rows;
    for (const j of jobs) await withdraw(c, user.id, j.id, "Final edit approval withdrawn");
    await tryMove(c, mc.id, "edit_under_review", user.id, `Final edit approval withdrawn${reason ? `: ${reason}` : ""}`);
    await audit(c, user.id, "final_edit_approval_revoked", "master_content", mc.id, { approval_id: fe.approvalId, asset_id: fe.assetId, reason, posts_withdrawn: jobs.length });
    return { postsWithdrawn: jobs.length };
  });
}

// ------------------------------------------------------------------------------------------------ job options

export interface JobFields { socialAccountId: string; caption: string; scheduledFor: Date; options: Record<string, unknown> }

const bool = (v: unknown, d = false) => (typeof v === "boolean" ? v : d);

/** Keeps only the settings each platform takes, with safe defaults. Interaction switches default off (TikTok rule). */
export function cleanOptions(platform: Platform, raw: Record<string, unknown>): Record<string, unknown> {
  if (platform === "instagram") {
    const trial = raw.trial === "MANUAL" || raw.trial === "SS_PERFORMANCE" ? raw.trial : null;
    return { shareToFeed: bool(raw.shareToFeed, true), trial };
  }
  if (platform === "tiktok") {
    const privacy = TT_PRIVACY.includes(raw.privacy as never) ? raw.privacy : null;
    const commercial = bool(raw.commercial);
    return {
      privacy, allowComment: bool(raw.allowComment), allowDuet: bool(raw.allowDuet), allowStitch: bool(raw.allowStitch),
      commercial, yourBrand: commercial && bool(raw.yourBrand), brandedContent: commercial && bool(raw.brandedContent),
      musicConsent: bool(raw.musicConsent), aigc: bool(raw.aigc),
    };
  }
  const privacy = ["public", "unlisted", "private"].includes(String(raw.privacy)) ? raw.privacy : "private";
  return { title: String(raw.title ?? "").trim().slice(0, 100), privacy, madeForKids: bool(raw.madeForKids), syntheticMedia: bool(raw.syntheticMedia) };
}

/** What still blocks approval of these settings; empty when they can be approved. */
export function optionProblems(platform: Platform, caption: string, o: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (caption.length > CAPTION_MAX[platform]) out.push(`The caption is longer than ${CAPTION_MAX[platform]} characters`);
  if (platform === "tiktok") {
    if (!o.privacy) out.push("Choose who can see the TikTok post");
    if (o.commercial && !o.yourBrand && !o.brandedContent) out.push("Commercial content is on: choose Your brand, Branded content, or both");
    if (o.brandedContent && o.privacy === "SELF_ONLY") out.push("Branded content can't be private on TikTok");
    if (!o.musicConsent) out.push("Agree to TikTok's Music Usage Confirmation");
  }
  if (platform === "youtube") {
    if (!o.title) out.push("Give the YouTube video a title");
    if (/[<>]/.test(String(o.title ?? "")) || /[<>]/.test(caption)) out.push("YouTube doesn't allow < or > in the title or description");
  }
  return out;
}

async function ownedAccount(db: Db, id: string) {
  const a = (await db.query("SELECT id, platform::text AS platform, handle FROM social_accounts WHERE id = $1 AND is_owned AND is_active", [id])).rows[0];
  if (!a) throw new PublishError("Pick one of your own connected accounts");
  return a as { id: string; platform: Platform; handle: string };
}

function hashFor(fe: { sha256: string }, f: JobFields) {
  return publishJobHash({ assetSha256: fe.sha256, socialAccountId: f.socialAccountId, caption: f.caption, scheduledFor: f.scheduledFor, platformOptions: f.options });
}

function checkTime(at: Date, now: Date) {
  if (Number.isNaN(at.getTime())) throw new PublishError("Pick a valid time");
  if (at.getTime() < now.getTime() - 5 * 60_000) throw new PublishError("That time has passed; pick now or a later time");
  if (at.getTime() > now.getTime() + 90 * 86400_000) throw new PublishError("Schedule at most 90 days ahead");
}

// ------------------------------------------------------------------------------------------------ jobs

/** A post waiting for the owner's approval, for the approved finished edit of this item. */
export async function createPublishJob(pool: pg.Pool, user: User, code: string, f: JobFields, now = new Date()) {
  staff(user);
  return inTx(pool, async (c) => {
    const mc = await content(c, code, true);
    const fe = await approvedFinalEdit(c, mc.id);
    if (!fe) throw new PublishError("Approve the finished edit first", 409);
    if (!fe.sha256) throw new PublishError("The finished edit hasn't been checked yet", 409);
    const acct = await ownedAccount(c, f.socialAccountId);
    const caption = f.caption.normalize("NFC").trim();
    const options = cleanOptions(acct.platform, f.options);
    checkTime(f.scheduledFor, now);
    if (caption.length > CAPTION_MAX[acct.platform]) throw new PublishError(`The caption is longer than ${CAPTION_MAX[acct.platform]} characters`);
    const fields = { ...f, caption, options };
    const hash = hashFor(fe, fields);
    const key = idempotencyKey(hash, mc.id);
    const dup = (await c.query("SELECT id FROM publish_jobs WHERE idempotency_key = $1", [key])).rows[0];
    if (dup) throw new PublishError("This exact post is already in the queue", 409);
    const job = (await c.query(
      `INSERT INTO publish_jobs (master_content_id, social_account_id, platform, asset_id, caption, platform_options, scheduled_for, job_hash,
                                 idempotency_key, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'awaiting_approval', $10) RETURNING id`,
      [mc.id, acct.id, acct.platform, fe.assetId, caption, JSON.stringify(options), f.scheduledFor, hash, key, user.id])).rows[0];
    await audit(c, user.id, "post_created", "publish_job", job.id, { content: mc.master_code, platform: acct.platform, account: acct.handle, asset_version: fe.version, scheduled_for: f.scheduledFor.toISOString(), job_hash: hash });
    return { id: job.id as string, hash };
  });
}

async function lockJob(c: pg.PoolClient, id: string) {
  const j = (await c.query(
    `SELECT j.*, j.status::text AS status, mc.master_code FROM publish_jobs j JOIN master_contents mc ON mc.id = j.master_content_id
      WHERE j.id = $1 FOR UPDATE OF j`, [id])).rows[0];
  if (!j) throw new PublishError("Post not found", 404);
  return j;
}

/** Records that an approval no longer stands and puts the post back in the approval queue. */
async function withdraw(c: pg.PoolClient, userId: string | null, id: string, reason: string) {
  const j = (await c.query("SELECT id, job_hash, approval_id, master_content_id FROM publish_jobs WHERE id = $1", [id])).rows[0];
  if (j?.approval_id) {
    // Approvals are permanent; a 'revoked' decision after it makes the guard refuse the old approval.
    const approver = userId ?? (await c.query("SELECT approver_id FROM approvals WHERE id = $1", [j.approval_id])).rows[0].approver_id;
    await c.query(
      `INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, comment, master_content_id)
       VALUES ('publish_job', $1, $2, 'revoked', $3, $4, $5)`, [j.id, j.job_hash, approver, reason.slice(0, 500), j.master_content_id]);
  }
  await c.query(`UPDATE publish_jobs SET status = 'awaiting_approval', approval_id = NULL, approved_at = NULL, hold_reason = $2, next_attempt_at = NULL WHERE id = $1`, [id, reason]);
}

/** Edits a post. If it was approved, the approval is withdrawn: the owner approves the new version. */
export async function updatePublishJob(pool: pg.Pool, user: User, id: string, f: Omit<JobFields, "socialAccountId">, now = new Date()) {
  staff(user);
  return inTx(pool, async (c) => {
    const j = await lockJob(c, id);
    if (!["draft", "awaiting_approval", "approved", "queued", "failed"].includes(j.status)) throw new PublishError("This post can't be edited now", 409);
    const fe = await approvedFinalEdit(c, j.master_content_id);
    if (!fe) throw new PublishError("Approve the finished edit first", 409);
    const caption = f.caption.normalize("NFC").trim();
    const options = cleanOptions(j.platform, f.options);
    checkTime(f.scheduledFor, now);
    if (caption.length > CAPTION_MAX[j.platform as Platform]) throw new PublishError(`The caption is longer than ${CAPTION_MAX[j.platform as Platform]} characters`);
    const fields = { socialAccountId: j.social_account_id, caption, scheduledFor: f.scheduledFor, options };
    const hash = hashFor(fe, fields);
    if (hash === j.job_hash && fe.assetId === j.asset_id) return { id, hash, changed: false };
    const wasApproved = ["approved", "queued"].includes(j.status);
    if (wasApproved) await withdraw(c, user.id, id, "Edited after approval");
    await c.query(
      `UPDATE publish_jobs SET asset_id = $2, caption = $3, platform_options = $4, scheduled_for = $5, job_hash = $6, idempotency_key = $7,
              status = 'awaiting_approval', approval_id = NULL, approved_at = NULL, hold_reason = $8, last_error = NULL, attempts = 0, next_attempt_at = NULL
        WHERE id = $1`,
      [id, fe.assetId, caption, JSON.stringify(options), f.scheduledFor, hash, idempotencyKey(hash, j.master_content_id),
        wasApproved ? "Edited after approval; approve this version" : null]);
    await audit(c, user.id, wasApproved ? "post_edited_approval_withdrawn" : "post_edited", "publish_job", id, { old_hash: j.job_hash, new_hash: hash });
    return { id, hash, changed: true };
  });
}

/** The owner approves the exact version on screen (its hash). */
export async function approvePublishJob(pool: pg.Pool, user: User, id: string, expectHash: string, now = new Date()) {
  owner(user);
  return inTx(pool, async (c) => {
    const j = await lockJob(c, id);
    if (j.status !== "awaiting_approval") throw new PublishError("This post isn't waiting for approval", 409);
    if (j.job_hash !== expectHash) throw new PublishError("The post changed since you opened it; review it again", 409);
    const fe = await approvedFinalEdit(c, j.master_content_id);
    if (!fe || fe.assetId !== j.asset_id) throw new PublishError("The finished edit's approval changed; edit the post to use the approved file", 409);
    const fields = { socialAccountId: j.social_account_id, caption: j.caption, scheduledFor: new Date(j.scheduled_for), options: j.platform_options };
    if (hashFor(fe, fields) !== j.job_hash) throw new PublishError("The file or post changed since it was created; edit it and approve again", 409);
    const problems = optionProblems(j.platform, j.caption, j.platform_options);
    if (problems.length) throw new PublishError(problems.join(". "), 409);
    if (new Date(j.scheduled_for).getTime() < now.getTime() - 24 * 3600_000) throw new PublishError("The scheduled time is more than a day old; edit the time first", 409);
    const ap = (await c.query(
      `INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, master_content_id)
       VALUES ('publish_job', $1, $2, 'approved', $3, $4) RETURNING id`, [j.id, j.job_hash, user.id, j.master_content_id])).rows[0];
    await c.query("UPDATE publish_jobs SET status = 'approved', approval_id = $2, approved_at = now(), hold_reason = NULL, last_error = NULL, attempts = 0 WHERE id = $1", [j.id, ap.id]);
    // The content item's own "main publication" gate, recorded once, with the first approved post.
    const gate = (await c.query("SELECT content_gate_passed($1, 'main_distribution') AS ok", [j.master_content_id])).rows[0].ok as boolean;
    if (!gate) {
      await c.query(`INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, master_content_id)
                     VALUES ('main_distribution', $1, $2, 'approved', $3, $1)`, [j.master_content_id, j.job_hash, user.id]);
    }
    await tryMove(c, j.master_content_id, "main_publication_approved", user.id, "Post approved");
    await tryMove(c, j.master_content_id, "scheduled", user.id, `Scheduled on ${j.platform}`);
    await audit(c, user.id, "post_approved", "publish_job", j.id, { content: j.master_code, platform: j.platform, job_hash: j.job_hash, approval_id: ap.id, scheduled_for: new Date(j.scheduled_for).toISOString() });
    return { approvalId: ap.id as string };
  });
}

export async function revokePublishJob(pool: pg.Pool, user: User, id: string, reason: string | null) {
  owner(user);
  return inTx(pool, async (c) => {
    const j = await lockJob(c, id);
    if (!["approved", "queued"].includes(j.status)) throw new PublishError(j.status === "uploading" || j.status === "processing" ? "This post is going out right now; pause publishing to stop what hasn't started" : "This post isn't approved", 409);
    await withdraw(c, user.id, id, reason ? `Approval withdrawn: ${reason}` : "Approval withdrawn");
    await audit(c, user.id, "post_approval_withdrawn", "publish_job", id, { reason });
  });
}

export async function cancelPublishJob(pool: pg.Pool, user: User, id: string) {
  staff(user);
  return inTx(pool, async (c) => {
    const j = await lockJob(c, id);
    if (!["draft", "awaiting_approval", "approved", "queued", "failed", "paused"].includes(j.status)) throw new PublishError("This post can't be cancelled now", 409);
    if (j.approval_id) await withdraw(c, user.id, id, "Cancelled");
    await c.query("UPDATE publish_jobs SET status = 'cancelled', hold_reason = NULL WHERE id = $1", [id]);
    await audit(c, user.id, "post_cancelled", "publish_job", id, { was: j.status });
  });
}

/** After a lost answer: the owner checked the platform. Either it went out (record the link) or it didn't (try again). */
export async function resolveUncertain(pool: pg.Pool, user: User, id: string, outcome: { posted: true; permalink: string } | { posted: false }) {
  owner(user);
  return inTx(pool, async (c) => {
    const j = await lockJob(c, id);
    if (j.status !== "manual_required") throw new PublishError("This post isn't waiting for a check", 409);
    if (outcome.posted) {
      const link = outcome.permalink.trim();
      if (!/^https:\/\/[^\s]+$/.test(link)) throw new PublishError("Paste the post's https link");
      await c.query(`UPDATE publish_jobs SET status = 'published', permalink = $2, published_at = coalesce(published_at, now()), hold_reason = NULL WHERE id = $1`, [id, link.slice(0, 500)]);
      await tryMove(c, j.master_content_id, "published", user.id, `Posted on ${j.platform} (confirmed by hand)`);
      await audit(c, user.id, "post_confirmed_by_hand", "publish_job", id, { permalink: link });
    } else {
      await c.query(`UPDATE publish_jobs SET status = 'approved', attempts = 0, platform_container_id = NULL, hold_reason = NULL, next_attempt_at = NULL WHERE id = $1`, [id]);
      await audit(c, user.id, "post_retry_after_check", "publish_job", id, {});
    }
  });
}

export async function setPublishingPaused(pool: pg.Pool, user: User, paused: boolean) {
  owner(user);
  await pool.query("INSERT INTO app_settings (key, value, updated_at) VALUES ('publishing_paused', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(paused)]);
  await audit(pool, user.id, paused ? "publishing_paused" : "publishing_resumed", "app_settings", "publishing_paused", {});
}

/** Turned on by the owner once Google's YouTube API audit has passed. */
export async function setYoutubeUploads(pool: pg.Pool, user: User, enabled: boolean) {
  owner(user);
  await pool.query("INSERT INTO app_settings (key, value, updated_at) VALUES ('youtube_uploads_enabled', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [JSON.stringify(enabled)]);
  await audit(pool, user.id, enabled ? "youtube_uploads_enabled" : "youtube_uploads_disabled", "app_settings", "youtube_uploads_enabled", {});
}

export async function setting(db: Db, key: string): Promise<boolean> {
  return (await db.query("SELECT value = 'true'::jsonb AS on FROM app_settings WHERE key = $1", [key])).rows[0]?.on === true;
}

// ------------------------------------------------------------------------------------------------ worker

export interface PublisherLike {
  start(job: JobInput, video: VideoSource): Promise<StepResult>;
  poll(job: JobInput): Promise<StepResult>;
}

export interface PublishDeps {
  /** The publisher for an account, or why it can't post yet (held). */
  publisherFor: (db: pg.PoolClient, platform: Platform, account: { id: string; handle: string }) => Promise<{ publisher: PublisherLike } | { hold: string }>;
  /** The finished edit as the platforms need it, or null if it isn't in our bucket. */
  video: (asset: { storage_uri: string; bytes: number; mime_type: string }) => VideoSource | null;
}

const minutes = (n: number) => n * 60_000;

async function hold(c: Db, id: string, reason: string, retryInMin = 15, now = new Date()) {
  await c.query("UPDATE publish_jobs SET hold_reason = $2, next_attempt_at = $3 WHERE id = $1", [id, reason, new Date(now.getTime() + minutes(retryInMin))]);
}

/** Applies a platform answer to the job. Runs in its own transaction. */
async function apply(pool: pg.Pool, jobId: string, attemptNo: number, r: StepResult, now: Date) {
  await inTx(pool, async (c) => {
    const j = await lockJob(c, jobId);
    const attempt = async (outcome: string | null, summary: object) => {
      await c.query("UPDATE publish_attempts SET finished_at = CASE WHEN $3::text IS NULL THEN finished_at ELSE now() END, outcome = coalesce($3, outcome), response_summary = $4 WHERE publish_job_id = $1 AND attempt_no = $2",
        [jobId, attemptNo, outcome, JSON.stringify(summary)]);
    };
    switch (r.kind) {
      case "processing":
        await c.query("UPDATE publish_jobs SET status = 'processing', platform_container_id = $2, step_started_at = coalesce(CASE WHEN status = 'processing' THEN step_started_at END, $3), hold_reason = $4 WHERE id = $1",
          [jobId, r.containerId, now, r.note ?? null]);
        await attempt(null, { step: "processing", container: r.containerId, note: r.note ?? null });
        return;
      case "published": {
        const acct = (await c.query("SELECT platform::text AS platform FROM social_accounts WHERE id = $1", [j.social_account_id])).rows[0];
        const o = j.platform_options ?? {};
        const kind = acct.platform === "instagram" ? "reel" : "video";
        const pub = (await c.query(
          `INSERT INTO publications (master_content_id, social_account_id, platform, platform_media_id, media_kind, media_product_type, is_trial_reel,
                                     caption, title, permalink, published_at, match_confidence, match_method, reel_class, reel_class_source, reel_class_set_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, 'publish_job',
                   CASE WHEN $3::platform = 'instagram' THEN (CASE WHEN $7 THEN 'trial' ELSE 'original' END)::reel_class END,
                   CASE WHEN $3::platform = 'instagram' THEN 'publish_job' END, now())
           ON CONFLICT (platform, platform_media_id) DO UPDATE SET master_content_id = EXCLUDED.master_content_id, match_method = 'publish_job', match_confidence = 1,
             permalink = coalesce(publications.permalink, EXCLUDED.permalink),
             reel_class = CASE WHEN publications.reel_class_locked OR publications.reel_class_source = 'owner' THEN publications.reel_class ELSE EXCLUDED.reel_class END,
             reel_class_source = CASE WHEN publications.reel_class_locked OR publications.reel_class_source = 'owner' THEN publications.reel_class_source ELSE EXCLUDED.reel_class_source END
           RETURNING id`,
          [j.master_content_id, j.social_account_id, acct.platform, r.mediaId, kind, acct.platform === "instagram" ? "REELS" : null,
            acct.platform === "instagram" && !!o.trial, j.caption, acct.platform === "youtube" ? o.title ?? null : null, r.permalink, r.publishedAt ?? now])).rows[0];
        await c.query(`UPDATE publish_jobs SET status = 'published', publication_id = $2, platform_media_id = $3, permalink = $4, published_at = $5,
                              hold_reason = NULL, last_error = NULL WHERE id = $1`, [jobId, pub.id, r.mediaId, r.permalink, r.publishedAt ?? now]);
        await attempt("success", { media_id: r.mediaId, permalink: r.permalink });
        await tryMove(c, j.master_content_id, "published", null, `Posted on ${acct.platform}`);
        await audit(c, null, "post_published", "publish_job", jobId, { content: j.master_code, platform: acct.platform, media_id: r.mediaId, permalink: r.permalink });
        return;
      }
      case "retry": {
        const attempts = Number(j.attempts);
        if (attempts >= Number(j.max_attempts)) {
          await c.query("UPDATE publish_jobs SET status = 'failed', last_error = $2, platform_container_id = NULL, hold_reason = NULL WHERE id = $1", [jobId, r.error]);
          await audit(c, null, "post_failed", "publish_job", jobId, { error: r.error, attempts });
        } else {
          const next = new Date(now.getTime() + minutes(RETRY_BASE_MIN * 2 ** (attempts - 1)));
          await c.query("UPDATE publish_jobs SET status = 'approved', last_error = $2, platform_container_id = NULL, next_attempt_at = $3, hold_reason = NULL WHERE id = $1", [jobId, r.error, next]);
        }
        await attempt("failed", { error: r.error });
        return;
      }
      case "failed":
        await c.query("UPDATE publish_jobs SET status = 'failed', last_error = $2, platform_container_id = NULL, hold_reason = NULL WHERE id = $1", [jobId, r.error]);
        await attempt("failed", { error: r.error });
        await audit(c, null, "post_failed", "publish_job", jobId, { error: r.error });
        return;
      case "uncertain":
        await c.query("UPDATE publish_jobs SET status = 'manual_required', hold_reason = $2 WHERE id = $1", [jobId, r.error]);
        await attempt("uncertain", { error: r.error });
        await audit(c, null, "post_needs_check", "publish_job", jobId, { error: r.error });
        return;
    }
  });
}

function jobInput(j: { caption: string; platform_options: Record<string, unknown> | null; platform_container_id: string | null }): JobInput {
  return { caption: j.caption, options: j.platform_options ?? {}, containerId: j.platform_container_id };
}

/**
 * One worker pass: checks posts the platforms are still processing, then starts posts that are due. Nothing runs while
 * publishing is paused. Each post is claimed in its own transaction (the database guard re-checks its approval), sent
 * outside any transaction, and its result saved in another.
 */
export async function runPublishing(pool: pg.Pool, deps: PublishDeps, now = new Date(), o: { maxStarts?: number } = {}) {
  const out = { paused: false, polled: 0, started: 0, published: 0, held: 0, failed: 0, needsCheck: 0, stuck: 0 };
  if (await setting(pool, "publishing_paused")) return { ...out, paused: true };
  const tally = async (id: string) => {
    const s = (await pool.query("SELECT status::text AS s FROM publish_jobs WHERE id = $1", [id])).rows[0]?.s;
    if (s === "published") out.published++;
    else if (s === "failed") out.failed++;
    else if (s === "manual_required") out.needsCheck++;
  };

  // A start that never reported back (worker stopped mid-call). Instagram and TikTok starts post nothing, so they go back
  // in line; a YouTube upload may have finished, so a person checks.
  const stuck = (await pool.query(
    `SELECT id, platform::text AS platform, attempts FROM publish_jobs WHERE status = 'uploading' AND step_started_at < $1`, [new Date(now.getTime() - 2 * 3600_000)])).rows;
  for (const s of stuck) {
    out.stuck++;
    await apply(pool, s.id, Number(s.attempts), s.platform === "youtube"
      ? { kind: "uncertain", error: "The upload stopped without an answer. Check YouTube Studio before trying again." }
      : { kind: "retry", error: "The upload stopped without an answer; trying again" }, now);
  }

  // Posts the platforms are still working on.
  const processing = (await pool.query(
    `SELECT j.*, j.status::text AS status, a.handle FROM publish_jobs j JOIN social_accounts a ON a.id = j.social_account_id
      WHERE j.status = 'processing' ORDER BY j.step_started_at LIMIT 20`)).rows;
  for (const j of processing) {
    if (await setting(pool, "publishing_paused")) return { ...out, paused: true };
    if (j.step_started_at && new Date(j.step_started_at).getTime() < now.getTime() - PROCESSING_LIMIT_H * 3600_000) {
      await apply(pool, j.id, Number(j.attempts), { kind: "uncertain", error: `The platform has been processing for over ${PROCESSING_LIMIT_H} hours. Check it before trying again.` }, now);
      out.needsCheck++;
      continue;
    }
    const c = await pool.connect();
    let p: Awaited<ReturnType<PublishDeps["publisherFor"]>>;
    try { p = await deps.publisherFor(c, j.platform, { id: j.social_account_id, handle: j.handle }); } finally { c.release(); }
    if ("hold" in p) { await pool.query("UPDATE publish_jobs SET hold_reason = $2 WHERE id = $1", [j.id, p.hold]); out.held++; continue; }
    out.polled++;
    const r = await p.publisher.poll(jobInput(j)).catch((e): StepResult => ({ kind: "processing", containerId: j.platform_container_id, note: `Check failed: ${(e as Error).message}` }));
    await apply(pool, j.id, Number(j.attempts), r, now);
    await tally(j.id);
  }

  // Posts that are due.
  const youtubeOn = await setting(pool, "youtube_uploads_enabled");
  const due = (await pool.query(
    `SELECT j.id FROM publish_jobs j WHERE j.status = 'approved' AND j.scheduled_for <= $1 AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= $1)
      ORDER BY j.scheduled_for, j.created_at LIMIT 20`, [now])).rows;
  let starts = 0;
  for (const { id } of due) {
    if (starts >= (o.maxStarts ?? 3)) break;
    if (await setting(pool, "publishing_paused")) return { ...out, paused: true };
    const claim = await inTx(pool, async (c) => {
      const j = (await c.query(
        `SELECT j.*, j.status::text AS status, a.handle, ca.sha256 AS asset_sha, ca.storage_uri, ca.bytes AS asset_bytes, ca.mime_type
           FROM publish_jobs j JOIN social_accounts a ON a.id = j.social_account_id JOIN creative_assets ca ON ca.id = j.asset_id
          WHERE j.id = $1 FOR UPDATE OF j SKIP LOCKED`, [id])).rows[0];
      if (!j || j.status !== "approved") return null;
      // The exact approved version, still: same file fingerprint, and the finished edit's approval still stands.
      const fe = await approvedFinalEdit(c, j.master_content_id);
      const fields = { socialAccountId: j.social_account_id, caption: j.caption, scheduledFor: new Date(j.scheduled_for), options: j.platform_options };
      if (!fe || fe.assetId !== j.asset_id || !j.asset_sha || hashFor({ sha256: j.asset_sha }, fields) !== j.job_hash) {
        await withdraw(c, null, j.id, "The file or its approval changed after this post was approved; approve it again");
        await audit(c, null, "post_approval_invalidated", "publish_job", j.id, {});
        return { held: true };
      }
      if (j.platform === "youtube" && !youtubeOn) {
        await hold(c, j.id, "Waiting for YouTube's API audit: uploads from an unaudited app stay private for good, so this post waits.", 60, now);
        return { held: true };
      }
      const recent = (await c.query(
        `SELECT count(*)::int AS n FROM publish_jobs WHERE social_account_id = $1 AND id <> $2 AND status IN ('uploading','processing','published')
            AND coalesce(published_at, step_started_at) > $3`, [j.social_account_id, j.id, new Date(now.getTime() - 24 * 3600_000)])).rows[0].n as number;
      if (recent >= DAILY_CAP[j.platform as Platform]) {
        await hold(c, j.id, `Daily limit reached (${DAILY_CAP[j.platform as Platform]} posts in 24 hours on this account); it will go out when there's room.`, 60, now);
        return { held: true };
      }
      const p = await deps.publisherFor(c, j.platform, { id: j.social_account_id, handle: j.handle });
      if ("hold" in p) { await hold(c, j.id, p.hold, 15, now); return { held: true }; }
      const video = deps.video({ storage_uri: j.storage_uri, bytes: Number(j.asset_bytes ?? 0), mime_type: j.mime_type ?? "video/mp4" });
      if (!video) { await hold(c, j.id, "The finished edit isn't in our storage, so it can't be sent to the platform. Upload it here.", 60, now); return { held: true }; }
      // `attempts` counts tries since the last approval (it drives the back-off and resets on edit); the attempt log keeps
      // every try the job ever made, so its number continues from the log, not from `attempts`.
      const tries = Number(j.attempts) + 1;
      const attemptNo = (await c.query("SELECT coalesce(max(attempt_no), 0) + 1 AS n FROM publish_attempts WHERE publish_job_id = $1", [j.id])).rows[0].n as number;
      // The guard checks the approval (and the pause) again on this change.
      await c.query("UPDATE publish_jobs SET status = 'uploading', attempts = $2, step_started_at = $3, hold_reason = NULL, next_attempt_at = NULL WHERE id = $1", [j.id, tries, now]);
      await c.query("INSERT INTO publish_attempts (publish_job_id, attempt_no, request_summary) VALUES ($1, $2, $3)",
        [j.id, attemptNo, JSON.stringify({ platform: j.platform, account: j.handle, asset_sha256: j.asset_sha, job_hash: j.job_hash, bytes: video.size })]);
      return { job: j, publisher: p.publisher, video, attemptNo };
    }).catch(async (e) => {
      // The guard refused (approval missing or publishing paused): leave the job as it is.
      await pool.query("UPDATE publish_jobs SET hold_reason = $2 WHERE id = $1 AND status = 'approved'", [id, `Couldn't start: ${(e as Error).message.slice(0, 300)}`]);
      return { held: true };
    });
    if (!claim) continue;
    if ("held" in claim) { out.held++; continue; }
    starts++;
    out.started++;
    const r = await claim.publisher.start(jobInput(claim.job), claim.video).catch((e): StepResult => ({ kind: "retry", error: `Unexpected error: ${(e as Error).message}` }));
    await apply(pool, id, claim.attemptNo, r, now);
    // Instagram containers are often ready within seconds; one immediate check saves a minute.
    if (r.kind === "processing") {
      const fresh = (await pool.query("SELECT * FROM publish_jobs WHERE id = $1", [id])).rows[0];
      if (!(await setting(pool, "publishing_paused"))) {
        const r2 = await claim.publisher.poll(jobInput(fresh)).catch((e): StepResult => ({ kind: "processing", containerId: fresh.platform_container_id, note: `Check failed: ${(e as Error).message}` }));
        if (r2.kind !== "processing") await apply(pool, id, claim.attemptNo, r2, now);
      }
    }
    await tally(id);
  }
  return out;
}
