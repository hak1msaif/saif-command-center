import "server-only";
import { db } from "../db";

/** Whether the Command Center can reach SAIF Studio (address + outbound secret set on the server). Secrets never leave the server. */
export const studioConfigured = () => !!(process.env.STUDIO_BASE_URL && process.env.STUDIO_OUTBOUND_SECRET);

export interface StudioJobView {
  jobId: string; status: string; template: string; createdAt: Date; updatedAt: Date; latestVersion: number | null; atRisk: boolean;
  blockedReason: string | null; message: string | null; eta: Date | null; who: string | null;
  outbox: Array<{ kind: string; status: string; attempts: number; lastError: string | null; lastHttp: number | null; nextAt: Date }>;
}
export interface StudioRenderView {
  renderId: string; jobId: string; version: number; kind: string; sha256: string; durationMs: number | null; completedAt: Date;
  latestForJob: boolean;
  decision: null | { approvalId: string; decision: string; at: Date; who: string; comment: string | null; confirmed: boolean; revoked: boolean; studioRefused: string | null };
}

export async function studioForContent(contentId: string): Promise<{ jobs: StudioJobView[]; renders: StudioRenderView[] }> {
  const [jobs, outbox, renders] = await Promise.all([
    db().query(
      `SELECT j.job_id AS "jobId", j.status, j.format_template AS template, j.created_at AS "createdAt", j.updated_at AS "updatedAt",
              j.latest_version AS "latestVersion", j.at_risk AS "atRisk", j.blocked_reason AS "blockedReason", j.status_message AS message, j.eta,
              u.display_name AS who
       FROM studio_jobs j LEFT JOIN app_users u ON u.id = j.created_by WHERE j.master_content_id = $1 ORDER BY j.created_at DESC`, [contentId]),
    db().query(
      `SELECT o.job_id AS "jobId", o.kind, o.status, o.attempts, o.last_error AS "lastError", o.last_http_status AS "lastHttp", o.next_attempt_at AS "nextAt"
       FROM studio_outbox o JOIN studio_jobs j ON j.job_id = o.job_id
       WHERE j.master_content_id = $1 AND o.status <> 'sent' ORDER BY o.created_at`, [contentId]),
    db().query(
      `SELECT r.render_id AS "renderId", r.job_id AS "jobId", r.version, r.kind, r.sha256, r.duration_ms AS "durationMs", r.completed_at AS "completedAt",
              NOT EXISTS (SELECT 1 FROM studio_renders n WHERE n.job_id = r.job_id AND n.kind = r.kind AND coalesce(n.output_id,'') = coalesce(r.output_id,'') AND n.version > r.version) AS "latestForJob",
              d.id AS "approvalId", d.decision::text AS decision, d.decided_at AS "decidedAt", d.comment, d.who,
              EXISTS (SELECT 1 FROM studio_approval_confirmations c WHERE c.approval_id = d.id AND c.event = 'approved') AS confirmed,
              EXISTS (SELECT 1 FROM approval_revocations v WHERE v.approval_id = d.id) AS revoked,
              (SELECT o.response->>'error' FROM studio_outbox o WHERE o.approval_id = d.id AND o.kind = 'approval' AND o.status = 'rejected' LIMIT 1) AS "studioRefused"
       FROM studio_renders r
       LEFT JOIN LATERAL (
         SELECT a.id, a.decision, a.decided_at, a.comment, u.display_name AS who FROM approvals a JOIN app_users u ON u.id = a.approver_id
         WHERE a.subject_type = 'final_asset' AND a.subject_id = r.asset_id ORDER BY a.decided_at DESC, a.id DESC LIMIT 1
       ) d ON true
       WHERE r.master_content_id = $1 ORDER BY r.version DESC, r.completed_at DESC`, [contentId]),
  ]);
  return {
    jobs: jobs.rows.map((j) => ({ ...j, outbox: outbox.rows.filter((o) => o.jobId === j.jobId) })),
    renders: renders.rows.map((r) => ({
      renderId: r.renderId, jobId: r.jobId, version: r.version, kind: r.kind, sha256: r.sha256, durationMs: r.durationMs, completedAt: r.completedAt,
      latestForJob: r.latestForJob,
      decision: r.approvalId ? { approvalId: r.approvalId, decision: r.decision, at: r.decidedAt, who: r.who, comment: r.comment, confirmed: r.confirmed, revoked: r.revoked, studioRefused: r.studioRefused } : null,
    })),
  };
}
