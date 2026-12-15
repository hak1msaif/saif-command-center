import type pg from "pg";

/**
 * Applies one SAIF Studio status event (contract v1.0, "Status events") inside the caller's transaction.
 *
 * Every event is stored in studio_deliveries exactly as received, keyed by X-Saif-Delivery-Id, so a resend is a no-op.
 * Facts (render.completed, version.approved, version.approval_revoked) are recorded whatever order they arrive in;
 * the job's status only moves for an event whose seq is newer than the last one applied.
 *
 * Envelope (fields may also sit under "data"):
 *   { "type": "render.completed", "job_id": "JOB-2026-000001", "content_id": "SAIF-000123", "seq": 7, "occurred_at": "…", …extra }
 *
 * Studio can move the content's lifecycle only forward through editing states (actor_service 'saif_studio'):
 * edit.started -> editing_underway, version.review_required -> edit_under_review, and version.approved -> final_edit_approved,
 * which the database lets through only when Hakim's approval of that exact render's sha256 was confirmed by Studio.
 */
type Db = pg.PoolClient | pg.Client;
export type StudioEvent = Record<string, unknown> & { type: string };
export interface ApplyResult { duplicate: boolean; applied: boolean; note?: string; jobId?: string | null }

const STATUS: Record<string, string> = {
  "job.accepted": "accepted", "media.validated": "media_validated", "media.transcribed": "transcribed", "edit.started": "editing",
  "render.started": "rendering", "render.completed": "rendering", "version.review_required": "review_required",
  "version.changes_requested": "changes_requested", "version.approved": "approved", "version.approval_revoked": "review_required",
  "version.rejected": "rejected", "job.blocked": "blocked", "job.failed": "failed", "job.cancelled": "cancelled",
};
export const KNOWN_EVENTS = Object.keys(STATUS);

const isoOrNull = (v: string | null) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
const SHA = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function field(e: Record<string, unknown>, k: string): unknown {
  if (e[k] !== undefined) return e[k];
  const d = e.data;
  return d && typeof d === "object" ? (d as Record<string, unknown>)[k] : undefined;
}
const s = (e: Record<string, unknown>, k: string) => { const v = field(e, k); return typeof v === "string" ? v : v == null ? null : String(v); };
const n = (e: Record<string, unknown>, k: string) => { const v = Number(field(e, k)); return Number.isFinite(v) ? v : null; };

async function moveForward(db: Db, contentId: string, from: string[], to: string, reason: string) {
  const cur = (await db.query("SELECT lifecycle_state::text AS st FROM master_contents WHERE id = $1", [contentId])).rows[0]?.st;
  if (!cur || !from.includes(cur)) return;
  await db.query("SAVEPOINT studio_move");
  try {
    await db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_service, reason) VALUES ($1, $2, 'saif_studio', $3)", [contentId, to, reason]);
    await db.query("RELEASE SAVEPOINT studio_move");
  } catch {
    // A refused move (e.g. a gate) leaves the state as it is; the event itself is still recorded.
    await db.query("ROLLBACK TO SAVEPOINT studio_move");
  }
}

export async function applyStudioEvent(db: Db, deliveryId: string, event: StudioEvent, source: "webhook" | "poll" = "webhook"): Promise<ApplyResult> {
  const type = String(event.type ?? "");
  const jobId = s(event, "job_id");
  const seq = n(event, "seq");
  const store = async (applied: boolean, note?: string, knownJob = true) => {
    const r = await db.query(
      `INSERT INTO studio_deliveries (delivery_id, job_id, event_type, seq, payload, applied, note, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (delivery_id) DO NOTHING`,
      [deliveryId, knownJob ? jobId : null, type || "unknown", seq, JSON.stringify(event), applied, note ?? null, source],
    );
    return r.rowCount === 1;
  };
  if ((await db.query("SELECT 1 FROM studio_deliveries WHERE delivery_id = $1", [deliveryId])).rowCount) return { duplicate: true, applied: false, jobId: jobId ?? undefined };

  const job = jobId ? (await db.query(
    `SELECT j.job_id, j.master_content_id, j.last_seq, j.latest_version, mc.master_code
     FROM studio_jobs j JOIN master_contents mc ON mc.id = j.master_content_id WHERE j.job_id = $1 FOR UPDATE OF j`, [jobId])).rows[0] : null;
  if (!job) { await store(false, "unknown job", false); return { duplicate: false, applied: false, note: "unknown job" }; }
  const contentCode = s(event, "content_id");
  if (contentCode && contentCode !== job.master_code) { await store(false, `content_id ${contentCode} does not match ${job.master_code}`); return { duplicate: false, applied: false, note: "content mismatch", jobId }; }
  if (!(type in STATUS)) { await store(false, "unknown event type"); return { duplicate: false, applied: false, note: "unknown event type", jobId }; }

  let note: string | undefined;
  // Store first, so facts below can reference this delivery.
  if (!(await store(true))) return { duplicate: true, applied: false, jobId };

  if (type === "render.completed") {
    const renderId = s(event, "render_id"), sha = s(event, "sha256")?.toLowerCase() ?? null;
    if (!renderId || !sha || !SHA.test(sha)) note = "render.completed without render_id or a valid sha256";
    else {
      const existing = (await db.query("SELECT sha256 FROM studio_renders WHERE render_id = $1", [renderId])).rows[0];
      if (existing && existing.sha256 !== sha) note = `render ${renderId} reported with a different sha256; kept the first`;
      else if (!existing) {
        const version = n(event, "version") ?? job.latest_version ?? 1;
        const kind = s(event, "kind") === "trial_variant" ? "trial_variant" : "master";
        const assetKind = kind === "trial_variant" ? "trial_variation" : version > 1 ? "revised_edit" : "first_draft";
        const durationS = n(event, "duration");
        const asset = (await db.query(
          `INSERT INTO creative_assets (master_content_id, kind, version, storage_uri, sha256, bytes, duration_ms, mime_type, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'video/mp4', $8) RETURNING id`,
          [job.master_content_id, assetKind, version, `studio://render/${renderId}`, sha, n(event, "size"),
           durationS == null ? null : Math.round(durationS * 1000), `SAIF Studio render ${renderId} (job ${jobId}, v${version})`],
        )).rows[0];
        await db.query(
          `INSERT INTO studio_renders (render_id, job_id, master_content_id, version, output_id, kind, experiment_id, sha256, bytes, duration_ms, asset_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [renderId, jobId, job.master_content_id, version, s(event, "output_id"), kind, s(event, "experiment_id"), sha, n(event, "size"),
           durationS == null ? null : Math.round(durationS * 1000), asset.id],
        );
      }
    }
  }

  if (type === "version.approved" || type === "version.approval_revoked") {
    const approvalId = s(event, "approval_id"), renderId = s(event, "render_id");
    const row = approvalId && UUID.test(approvalId) && renderId ? (await db.query(
      `SELECT a.id FROM approvals a JOIN studio_renders r ON r.asset_id = a.subject_id
       WHERE a.id = $1 AND r.render_id = $2 AND a.subject_type = 'final_asset' AND a.decision = 'approved' AND a.subject_hash = r.sha256`,
      [approvalId, renderId])).rows[0] : null;
    const sha = s(event, "sha256");
    if (!row) note = `no matching approval here for ${approvalId ?? "?"} / ${renderId ?? "?"}; not recorded`;
    else if (type === "version.approved" && sha && sha.toLowerCase() !== (await db.query("SELECT sha256 FROM studio_renders WHERE render_id = $1", [renderId])).rows[0].sha256) {
      note = "version.approved carries a different sha256; not recorded";
    } else {
      await db.query(
        "INSERT INTO studio_approval_confirmations (approval_id, render_id, event, delivery_id) VALUES ($1, $2, $3, $4) ON CONFLICT (approval_id, event) DO NOTHING",
        [row.id, renderId, type === "version.approved" ? "approved" : "revoked", deliveryId]);
    }
  }

  // Status: only events newer than the last applied one move it.
  if (seq == null || seq > job.last_seq) {
    const version = n(event, "version");
    await db.query(
      `UPDATE studio_jobs SET status = $2, last_seq = GREATEST(last_seq, coalesce($3, last_seq)), updated_at = now(),
         latest_version = GREATEST(coalesce(latest_version, 0), coalesce($4, 0)) ,
         queue_position = CASE WHEN $1 = 'job.accepted' THEN $5 ELSE queue_position END,
         eta = coalesce($6::timestamptz, eta),
         at_risk = coalesce($7, at_risk),
         blocked_reason = CASE WHEN $2 = 'blocked' THEN $8 ELSE NULL END,
         status_message = $9
       WHERE job_id = $10`,
      [type, STATUS[type], seq, version, n(event, "queue_position"), isoOrNull(s(event, "eta")),
       field(event, "at_risk") == null ? null : field(event, "at_risk") === true, s(event, "reason"),
       s(event, "message") ?? s(event, "error_code") ?? s(event, "notes"), jobId],
    );
    if (type === "edit.started") await moveForward(db, job.master_content_id, ["editing_queued", "raw_footage_uploaded", "edit_revisions_requested"], "editing_underway", "SAIF Studio started editing");
    if (type === "version.review_required") {
      await moveForward(db, job.master_content_id, ["raw_footage_uploaded", "editing_queued", "editing_underway", "initial_edit_complete"], "edit_under_review", `SAIF Studio version ${version ?? "?"} is ready for review`);
    }
  } else {
    note = note ?? `older than seq ${job.last_seq}; status unchanged`;
  }
  if (type === "version.approved" && !note) {
    await moveForward(db, job.master_content_id, ["raw_footage_uploaded", "editing_queued", "editing_underway", "initial_edit_complete", "edit_under_review", "edit_revisions_requested"], "final_edit_approved", "Hakim's approval confirmed by SAIF Studio");
  }
  if (note) {
    // Keep the delivery row as received (append-only); the note goes to the audit log instead.
    await db.query("INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('saif_studio', 'studio_event_note', 'studio_job', $1, $2)",
      [jobId, JSON.stringify({ delivery_id: deliveryId, type, note })]);
  }
  return { duplicate: false, applied: true, note, jobId };
}
