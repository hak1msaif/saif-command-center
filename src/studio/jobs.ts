import { randomUUID } from "node:crypto";
import type pg from "pg";
import { enqueue, sha256Json } from "./outbox.ts";

/**
 * Command Center decisions that go to SAIF Studio. Each runs inside the caller's transaction and writes:
 * the record here (job, approval, revocation, change request), an audit entry, and the signed call in studio_outbox.
 * Sending happens after commit (sendNow) or by the worker; nothing here talks to the network.
 */
type Db = pg.PoolClient | pg.Client;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export const TEMPLATES = ["talking_head", "diary", "whiteboard", "podcast_clip", "driving", "montage", "long_form_rough_cut"] as const;
const ROLE: Record<string, string> = { main: "a_roll", broll: "b_roll", supplemental: "b_roll" };

/** A lifecycle move that may be refused (e.g. not a permitted backward step); a refusal leaves the state as it is. */
async function tryMove(db: Db, contentId: string, to: string, userId: string, reason: string) {
  await db.query("SAVEPOINT studio_try_move");
  try {
    await db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, $2, $3, $4)", [contentId, to, userId, reason]);
    await db.query("RELEASE SAVEPOINT studio_try_move");
  } catch {
    await db.query("ROLLBACK TO SAVEPOINT studio_try_move");
  }
}

const audit = (db: Db, user: string, action: string, contentId: string, detail: object) =>
  db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'master_content', $3, $4)", [user, action, contentId, JSON.stringify(detail)]);

async function content(db: Db, code: string) {
  const mc = (await db.query(
    `SELECT id, master_code, workflow::text AS workflow, lifecycle_state::text AS state, current_script_id, priority::text AS priority, deadline_at
     FROM master_contents WHERE master_code = $1 FOR UPDATE`, [code])).rows[0];
  if (!mc) throw fail("Content not found");
  return mc;
}

/** Create an editing job from the approved script and the takes linked from Google Drive. */
export async function createStudioJob(db: Db, userId: string, code: string, o: { template: string; callbackUrl: string; notes?: string | null }) {
  if (!(TEMPLATES as readonly string[]).includes(o.template)) throw fail("Pick one of Studio's templates");
  const mc = await content(db, code);
  if (!["raw_footage_uploaded", "editing_queued", "edit_revisions_requested"].includes(mc.state)) {
    throw fail("A job can be sent once the item is at Raw footage uploaded");
  }
  const open = (await db.query(
    "SELECT job_id FROM studio_jobs WHERE master_content_id = $1 AND status NOT IN ('approved','rejected','failed','cancelled') LIMIT 1", [mc.id])).rows[0];
  if (open) throw fail(`Job ${open.job_id} is still open for this item`);
  const gate = (await db.query("SELECT content_gate_passed($1, 'script_version') AS ok", [mc.id])).rows[0].ok;
  if (!gate) throw fail("The current script isn't approved");
  const script = (await db.query("SELECT version, body, content_sha256 FROM scripts WHERE id = $1", [mc.current_script_id])).rows[0];
  const approver = (await db.query(
    `SELECT u.email FROM approvals a JOIN app_users u ON u.id = a.approver_id
     WHERE a.subject_type = 'script_version' AND a.subject_id = $1 AND a.decision = 'approved' ORDER BY a.decided_at DESC LIMIT 1`, [mc.current_script_id])).rows[0];
  const takes = (await db.query(
    `SELECT k.name, k.kind, k.preferred, ca.storage_uri FROM takes k JOIN creative_assets ca ON ca.id = k.asset_id
     WHERE k.master_content_id = $1 AND ca.storage_uri LIKE 'gdrive://%' ORDER BY k.preferred DESC, k.created_at`, [mc.id])).rows;
  if (!takes.length) throw fail("Link at least one take's footage from Google Drive first");

  const jobId = (await db.query(
    "SELECT 'JOB-' || to_char(now() AT TIME ZONE 'UTC', 'YYYY') || '-' || lpad(nextval('studio_job_seq')::text, 6, '0') AS id")).rows[0].id as string;
  const request = {
    job_id: jobId,
    content_id: mc.master_code,
    brief_id: mc.master_code,
    job_type: mc.workflow === "long_form" ? "long_form" : mc.workflow === "repurposed" ? "repurpose" : "short_form",
    format_template: o.template,
    script: { version: script.version, sha256: script.content_sha256, text: script.body, approved_by: approver?.email ?? null },
    sources: takes.map((t: { name: string; kind: string; preferred: boolean; storage_uri: string }) => ({
      role: ROLE[t.kind] ?? "a_roll", drive_file_id: t.storage_uri.slice("gdrive://".length), label: t.name, preferred: t.preferred,
    })),
    outputs: [{ output_id: "master-9x16", aspect_ratio: "9:16" }],
    priority: mc.priority,
    deadline: mc.deadline_at ? new Date(mc.deadline_at).toISOString() : null,
    notes: o.notes ?? null,
    callback_url: o.callbackUrl,
  };
  await db.query(
    `INSERT INTO studio_jobs (job_id, master_content_id, job_type, format_template, request, request_sha256, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [jobId, mc.id, request.job_type, o.template, JSON.stringify(request), sha256Json(request), userId]);
  const outboxId = await enqueue(db, { kind: "job", path: "/v1/jobs", body: request, key: jobId, jobId });
  if (mc.state === "raw_footage_uploaded") {
    await db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, 'editing_queued', $2, $3)",
      [mc.id, userId, `Sent to SAIF Studio as ${jobId}`]);
  }
  await audit(db, userId, "studio_job_created", mc.id, { job_id: jobId, template: o.template, sources: request.sources.length, script_version: script.version });
  return { jobId, outboxId };
}

async function renderRow(db: Db, code: string, renderId: string) {
  const r = (await db.query(
    `SELECT r.render_id, r.job_id, r.version, r.sha256, r.asset_id, r.master_content_id, mc.master_code
     FROM studio_renders r JOIN master_contents mc ON mc.id = r.master_content_id WHERE r.render_id = $1`, [renderId])).rows[0];
  if (!r || r.master_code !== code) throw fail("Render not found for this item");
  return r;
}

/** Hakim approves one exact render (render_id + the sha256 he reviewed). Owner only; checked by the caller and the gate. */
export async function approveRender(db: Db, user: { id: string; email: string; role: string }, code: string, renderId: string, expectSha: string, comment: string | null) {
  if (user.role !== "owner") throw fail("Only the owner can approve a final edit");
  await content(db, code);
  const r = await renderRow(db, code, renderId);
  if (expectSha !== r.sha256) throw fail("That render's fingerprint doesn't match what you reviewed");
  const newer = (await db.query("SELECT 1 FROM studio_renders WHERE job_id = $1 AND version > $2 AND kind = 'master' LIMIT 1", [r.job_id, r.version])).rowCount;
  if (newer) throw fail("A newer version exists; review that one");
  const approval = (await db.query(
    `INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, comment, master_content_id)
     VALUES ('final_asset', $1, $2, 'approved', $3, $4, $5) RETURNING id, decided_at`,
    [r.asset_id, r.sha256, user.id, comment, r.master_content_id])).rows[0];
  const body = { approval_id: approval.id, render_id: r.render_id, sha256: r.sha256, approved_by: user.email, approved_at: new Date(approval.decided_at).toISOString() };
  const outboxId = await enqueue(db, { kind: "approval", path: "/v1/approvals", body, key: approval.id, jobId: r.job_id, approvalId: approval.id });
  await audit(db, user.id, "final_edit_approved", r.master_content_id, { render_id: r.render_id, sha256: r.sha256, version: r.version, approval_id: approval.id });
  return { approvalId: approval.id as string, outboxId };
}

export async function revokeRenderApproval(db: Db, user: { id: string; email: string; role: string }, code: string, approvalId: string, reason: string | null) {
  if (user.role !== "owner") throw fail("Only the owner can withdraw an approval");
  const mc = await content(db, code);
  const a = (await db.query(
    `SELECT a.id, r.job_id, r.render_id FROM approvals a JOIN studio_renders r ON r.asset_id = a.subject_id
     WHERE a.id = $1 AND a.master_content_id = $2 AND a.subject_type = 'final_asset' AND a.decision = 'approved'`, [approvalId, mc.id])).rows[0];
  if (!a) throw fail("Approval not found");
  if (["scheduled", "published", "performance_monitored", "analysis_complete"].includes(mc.state)) throw fail("Already scheduled or published; withdraw it from the platform instead");
  await db.query("INSERT INTO approval_revocations (approval_id, revoked_by, reason) VALUES ($1, $2, $3)", [a.id, user.id, reason]);
  const revokedAt = new Date().toISOString();
  const outboxId = await enqueue(db, { kind: "revoke", path: `/v1/approvals/${a.id}/revoke`, body: { revoked_by: user.email, revoked_at: revokedAt, reason }, key: `revoke-${a.id}`, jobId: a.job_id, approvalId: a.id });
  if (mc.state === "final_edit_approved") {
    await tryMove(db, mc.id, "edit_under_review", user.id, `Approval of ${a.render_id} withdrawn${reason ? `: ${reason}` : ""}`);
  }
  await audit(db, user.id, "final_edit_approval_revoked", mc.id, { approval_id: a.id, render_id: a.render_id, reason });
  return { outboxId };
}

/** Timestamped notes on one version ("0:03 cut the pause"). Each line: "m:ss text". */
export function parseNotes(text: string): Array<{ at: string | null; text: string }> {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 50).map((l) => {
    const m = l.match(/^(\d{1,2}:\d{2}(?:\.\d{1,3})?)\s*[-–:]?\s*(.+)$/);
    return m ? { at: m[1] ?? null, text: (m[2] ?? "").slice(0, 500) } : { at: null, text: l.slice(0, 500) };
  });
}

export async function requestRenderChanges(db: Db, user: { id: string; role: string }, code: string, renderId: string, notesText: string) {
  if (!["owner", "admin"].includes(user.role)) throw fail("Not allowed");
  await content(db, code);
  const r = await renderRow(db, code, renderId);
  const notes = parseNotes(notesText);
  if (!notes.length) throw fail("Write at least one note");
  const revisionId = randomUUID();
  await db.query(
    `INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, comment, master_content_id)
     VALUES ('final_asset', $1, $2, 'changes_requested', $3, $4, $5)`,
    [r.asset_id, r.sha256, user.id, notesText.slice(0, 4000), r.master_content_id]);
  const outboxId = await enqueue(db, { kind: "revision", path: `/v1/jobs/${r.job_id}/revisions`, body: { revision_id: revisionId, base_version: r.version, render_id: r.render_id, notes }, key: revisionId, jobId: r.job_id });
  await tryMove(db, r.master_content_id, "edit_revisions_requested", user.id, `Changes requested on ${r.render_id} (v${r.version})`);
  await audit(db, user.id, "final_edit_changes_requested", r.master_content_id, { render_id: r.render_id, version: r.version, revision_id: revisionId, notes: notes.length });
  return { revisionId, outboxId };
}

export async function cancelStudioJob(db: Db, user: { id: string; role: string }, code: string, jobId: string) {
  if (!["owner", "admin"].includes(user.role)) throw fail("Not allowed");
  const mc = await content(db, code);
  const j = (await db.query("SELECT job_id, status FROM studio_jobs WHERE job_id = $1 AND master_content_id = $2 FOR UPDATE", [jobId, mc.id])).rows[0];
  if (!j) throw fail("Job not found");
  if (["approved", "rejected", "failed", "cancelled"].includes(j.status)) throw fail("This job is already closed");
  const outboxId = await enqueue(db, { kind: "cancel", path: `/v1/jobs/${jobId}/cancel`, body: { cancelled_at: new Date().toISOString() }, key: `cancel-${jobId}`, jobId });
  await audit(db, user.id, "studio_job_cancel_requested", mc.id, { job_id: jobId });
  return { outboxId };
}
