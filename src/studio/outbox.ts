import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { StudioClient } from "./client.ts";
import { applyStudioEvent, type StudioEvent } from "./events.ts";

/**
 * Calls to SAIF Studio go through studio_outbox: the row is written in the same transaction as the decision it carries
 * (a job, an approval, a revoke), then sent. A failed send is retried by the worker with backoff; a 4xx answer is final.
 * Studio treats job_id / approval_id / revision_id as idempotency keys, so a resend never doubles anything.
 */
type Db = pg.PoolClient | pg.Client;
export type OutboxKind = "job" | "approval" | "revoke" | "revision" | "cancel";

const BACKOFF_MIN = [1, 5, 15, 60, 360];
const GIVE_UP_AFTER = 20;

export const sha256Json = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export async function enqueue(db: Db, o: { kind: OutboxKind; path: string; body: unknown; key: string; jobId?: string | null; approvalId?: string | null }): Promise<string> {
  const r = await db.query(
    `INSERT INTO studio_outbox (kind, job_id, approval_id, path, body, idempotency_key) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key RETURNING id`,
    [o.kind, o.jobId ?? null, o.approvalId ?? null, o.path, JSON.stringify(o.body), o.key],
  );
  return r.rows[0].id;
}

export interface SendResult { id: string; kind: string; status: "sent" | "rejected" | "retry" | "gave_up"; http?: number; error?: string }

/** Sends one outbox row (already locked by the caller or freshly created). */
async function sendRow(db: Db, client: StudioClient, row: { id: string; kind: string; path: string; body: unknown; idempotency_key: string; attempts: number; job_id: string | null }): Promise<SendResult> {
  let http: number | undefined, body: unknown, error: string | undefined;
  try {
    const res = await client.post(row.path, row.body, row.idempotency_key);
    http = res.status; body = res.body;
  } catch (e) {
    error = (e as Error).name === "TimeoutError" ? "timed out" : String((e as Error).message ?? e).slice(0, 300);
  }
  const attempts = row.attempts + 1;
  if (http !== undefined && http >= 200 && http < 300) {
    await db.query("UPDATE studio_outbox SET status='sent', attempts=$2, last_http_status=$3, response=$4, sent_at=now(), last_error=NULL WHERE id=$1",
      [row.id, attempts, http, JSON.stringify(body ?? null)]);
    if (row.kind === "job" && row.job_id) await db.query("UPDATE studio_jobs SET status='sent', updated_at=now() WHERE job_id=$1 AND status='queued_to_send'", [row.job_id]);
    return { id: row.id, kind: row.kind, status: "sent", http };
  }
  // 4xx (except 408/429) is Studio refusing the call: final, recorded with its reason (e.g. 409 sha256_mismatch).
  if (http !== undefined && http >= 400 && http < 500 && http !== 408 && http !== 429) {
    await db.query("UPDATE studio_outbox SET status='rejected', attempts=$2, last_http_status=$3, response=$4, last_error=$5 WHERE id=$1",
      [row.id, attempts, http, JSON.stringify(body ?? null), `Studio answered ${http}`]);
    if (row.kind === "job" && row.job_id) {
      await db.query("UPDATE studio_jobs SET status='failed', status_message=$2, updated_at=now() WHERE job_id=$1", [row.job_id, `Studio refused the job (${http})`]);
    }
    return { id: row.id, kind: row.kind, status: "rejected", http };
  }
  const why = error ?? `Studio answered ${http}`;
  const gaveUp = attempts >= GIVE_UP_AFTER;
  await db.query(
    `UPDATE studio_outbox SET status=$2, attempts=$3, last_http_status=$4, last_error=$5,
       next_attempt_at = now() + make_interval(mins => $6) WHERE id=$1`,
    [row.id, gaveUp ? "gave_up" : "pending", attempts, http ?? null, why, BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)]],
  );
  return { id: row.id, kind: row.kind, status: gaveUp ? "gave_up" : "retry", http, error: why };
}

/** Try to send one specific row right away (used right after a decision is saved). Never throws. */
export async function sendNow(db: Db, client: StudioClient | null, id: string): Promise<SendResult | null> {
  if (!client) return null;
  try {
    const row = (await db.query("SELECT id, kind, path, body, idempotency_key, attempts, job_id FROM studio_outbox WHERE id=$1 AND status='pending'", [id])).rows[0];
    return row ? await sendRow(db, client, row) : null;
  } catch (e) {
    return { id, kind: "?", status: "retry", error: String((e as Error).message ?? e).slice(0, 300) };
  }
}

/** Worker: send due rows, a bounded batch per run. */
export async function drainOutbox(db: Db, client: StudioClient, opts: { limit?: number } = {}) {
  const rows = (await db.query(
    `SELECT id, kind, path, body, idempotency_key, attempts, job_id FROM studio_outbox
     WHERE status='pending' AND next_attempt_at <= now() ORDER BY created_at LIMIT $1`, [opts.limit ?? 20])).rows;
  const results: SendResult[] = [];
  for (const r of rows) results.push(await sendRow(db, client, r));
  const failures = results.filter((r) => r.status === "retry" || r.status === "gave_up").map((r) => `${r.kind} ${r.id}: ${r.error}`);
  return { due: rows.length, sent: results.filter((r) => r.status === "sent").length, rejected: results.filter((r) => r.status === "rejected").length, failures };
}

/**
 * Worker fallback when webhooks are missed: GET /v1/jobs/{job_id} for open jobs and apply any events the response lists
 * (an "events" array of envelopes with their delivery_id). Bounded batch; jobs polled least recently first.
 */
export async function reconcileJobs(db: Db, client: StudioClient, opts: { limit?: number; jobIds?: string[] } = {}) {
  const jobs = (await db.query(
    `SELECT job_id FROM studio_jobs WHERE status NOT IN ('queued_to_send','approved','rejected','failed','cancelled')
       AND ($2::text[] IS NULL OR job_id = ANY($2))
     ORDER BY last_polled_at NULLS FIRST LIMIT $1`, [opts.limit ?? 10, opts.jobIds ?? null])).rows as Array<{ job_id: string }>;
  const failures: string[] = [];
  let applied = 0;
  for (const { job_id } of jobs) {
    try {
      const res = await client.getJob(job_id);
      if (res.status !== 200) { failures.push(`${job_id}: Studio answered ${res.status}`); continue; }
      const events = Array.isArray((res.body as { events?: unknown })?.events) ? (res.body as { events: StudioEvent[] }).events : [];
      for (const ev of events) {
        const id = typeof ev.delivery_id === "string" ? ev.delivery_id : null;
        if (!id) continue;
        await db.query("BEGIN");
        try {
          const r = await applyStudioEvent(db, id, ev, "poll");
          await db.query("COMMIT");
          if (r.applied) applied++;
        } catch (e) {
          await db.query("ROLLBACK");
          failures.push(`${job_id} ${ev.type}: ${String((e as Error).message).slice(0, 200)}`);
        }
      }
      await db.query("UPDATE studio_jobs SET last_polled_at = now() WHERE job_id = $1", [job_id]);
    } catch (e) {
      failures.push(`${job_id}: ${String((e as Error).message ?? e).slice(0, 200)}`);
    }
  }
  return { polled: jobs.length, applied, failures };
}

export const newKey = () => randomUUID();
