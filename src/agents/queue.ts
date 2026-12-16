import type pg from "pg";
import { canonicalSha } from "./hash.ts";
import { HANDLERS } from "./registry.ts";
import { AGENT_TIMEOUT_SECONDS, MODEL_PRICES, type Effort } from "./provider.ts";

/**
 * Agent task queue (directive section 18): creating, cancelling, retrying and deciding tasks, and the owner's control of
 * each agent's version (instructions, model, budget). The worker runs tasks (runner.ts); this file never calls a model.
 */
type Db = pg.PoolClient | pg.Client;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export { canonicalSha };

// ---------------------------------------------------------------- agent versions

export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface VersionInput { instructions: string; model: string; effort: Effort; dailyBudgetUsd: number; maxTokensPerRun: number }

export function versionHash(v: VersionInput): string {
  return canonicalSha({ instructions: v.instructions, model: v.model, model_params: { effort: v.effort }, max_tokens_per_run: v.maxTokensPerRun, daily_budget_usd: v.dailyBudgetUsd.toFixed(2) });
}

/** A new numbered version (immutable). It does nothing until the owner approves it. */
export async function createAgentVersion(db: Db, userId: string, slug: string, v: VersionInput) {
  const agent = (await db.query("SELECT id, provider::text AS provider FROM ai_agents WHERE slug = $1 FOR UPDATE", [slug])).rows[0];
  if (!agent) throw fail("Unknown agent");
  const price = MODEL_PRICES[v.model];
  if (!price) throw fail("Pick one of the listed models");
  if (price.provider !== agent.provider) throw fail(`This agent runs on ${agent.provider}; pick one of its models`);
  if (!v.instructions.trim() || v.instructions.length > 20_000) throw fail("Instructions are required (up to 20,000 characters)");
  if (!EFFORTS.includes(v.effort)) throw fail("Unknown effort level");
  if (!(v.dailyBudgetUsd > 0 && v.dailyBudgetUsd <= 25)) throw fail("Daily budget must be between $0.01 and $25");
  if (!(Number.isInteger(v.maxTokensPerRun) && v.maxTokensPerRun >= 1000 && v.maxTokensPerRun <= 32_000)) throw fail("Max tokens per run must be 1,000-32,000");
  const n = (await db.query("SELECT coalesce(max(version), 0) + 1 AS n FROM ai_agent_versions WHERE agent_id = $1", [agent.id])).rows[0].n as number;
  const row = (await db.query(
    `INSERT INTO ai_agent_versions (agent_id, version, instructions, model, model_params, max_tokens_per_run, daily_budget_usd, content_hash, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, version, content_hash`,
    [agent.id, n, v.instructions, v.model, JSON.stringify({ effort: v.effort }), v.maxTokensPerRun, v.dailyBudgetUsd.toFixed(2), versionHash(v), userId],
  )).rows[0];
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'agent_version_created', 'ai_agent', $2, $3)",
    [userId, agent.id, JSON.stringify({ slug, version: n, model: v.model, hash: row.content_hash })]);
  return row as { id: string; version: number; content_hash: string };
}

/** Owner approves the exact version shown (hash must still match) and turns the agent on with it. */
export async function approveAgentVersion(db: Db, user: { id: string; role: string }, versionId: string, expectHash: string) {
  if (user.role !== "owner") throw fail("Only the owner can approve an agent version");
  const v = (await db.query("SELECT v.id, v.agent_id, v.version, v.content_hash, a.slug FROM ai_agent_versions v JOIN ai_agents a ON a.id = v.agent_id WHERE v.id = $1 FOR UPDATE OF a",
    [versionId])).rows[0];
  if (!v) throw fail("Version not found");
  if (v.content_hash !== expectHash) throw fail("That version changed after you reviewed it");
  const ap = (await db.query(
    "INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id) VALUES ('agent_version', $1, $2, 'approved', $3) RETURNING id",
    [v.id, v.content_hash, user.id])).rows[0];
  await db.query("UPDATE ai_agent_versions SET approval_id = $1 WHERE id = $2", [ap.id, v.id]);
  await db.query("UPDATE ai_agents SET active_version_id = $1, is_enabled = true WHERE id = $2", [v.id, v.agent_id]);
  // Tasks that were waiting for this agent to be set up can run now.
  await db.query("UPDATE agent_tasks SET status = 'ready', blocked_reason = NULL, next_attempt_at = now(), status_note = 'Agent set up' WHERE agent_id = $1 AND status = 'blocked' AND blocked_reason LIKE 'Agent not set up%'", [v.agent_id]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'agent_version_approved', 'ai_agent', $2, $3)",
    [user.id, v.agent_id, JSON.stringify({ slug: v.slug, version: v.version, hash: v.content_hash })]);
}

export async function setAgentEnabled(db: Db, user: { id: string; role: string }, slug: string, on: boolean) {
  if (user.role !== "owner") throw fail("Only the owner can turn agents on or off");
  const a = (await db.query("UPDATE ai_agents SET is_enabled = $2 WHERE slug = $1 AND ($2 = false OR active_version_id IS NOT NULL) RETURNING id", [slug, on])).rows[0];
  if (!a) throw fail(on ? "Approve a version before turning this agent on" : "Unknown agent");
  if (on) await db.query("UPDATE agent_tasks SET status = 'ready', blocked_reason = NULL, next_attempt_at = now(), status_note = 'Agent turned on' WHERE agent_id = $1 AND status = 'blocked' AND blocked_reason LIKE 'Agent not set up%'", [a.id]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'ai_agent', $3, $4)",
    [user.id, on ? "agent_enabled" : "agent_disabled", a.id, JSON.stringify({ slug })]);
}

// ---------------------------------------------------------------- tasks

export interface NewTask { kind: string; args: Record<string, unknown>; agentSlug?: string; priority?: "p0" | "p1" | "p2" | "p3"; dependsOn?: string[] }

/** A person assigns work to an agent. The input is captured now and never changes. */
export async function createTask(db: Db, userId: string, t: NewTask) {
  const h = HANDLERS[t.kind];
  if (!h) throw fail("Unknown task kind");
  const slug = h.agentSlug ?? t.agentSlug;
  if (h.agentSlug && t.agentSlug && t.agentSlug !== h.agentSlug) throw fail("That agent doesn't take this kind of task");
  const agent = (await db.query("SELECT id FROM ai_agents WHERE slug = $1", [slug])).rows[0];
  if (!agent) throw fail("Pick an agent");
  const built = await h.buildInput(db, t.args);
  const deps = [...new Set(t.dependsOn ?? [])];
  const row = (await db.query(
    `INSERT INTO agent_tasks (agent_id, kind, title, status, priority, master_content_id, input, input_sha256, created_by_user, requires_approval, timeout_seconds)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, task_code`,
    [agent.id, h.kind, built.title, deps.length ? "pending" : "ready", t.priority ?? "p2", built.masterContentId, JSON.stringify(built.input), canonicalSha(built.input), userId, h.requiresApproval, AGENT_TIMEOUT_SECONDS],
  )).rows[0];
  for (const d of deps) await db.query("INSERT INTO agent_task_dependencies (task_id, depends_on_id) VALUES ($1, $2)", [row.id, d]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'agent_task_created', 'agent_task', $2, $3)",
    [userId, row.id, JSON.stringify({ code: row.task_code, kind: h.kind })]);
  return row as { id: string; task_code: string };
}

const OPEN = ["pending", "ready", "blocked", "failed", "awaiting_approval"];

export async function cancelTask(db: Db, userId: string, taskId: string) {
  const r = await db.query("UPDATE agent_tasks SET status = 'cancelled', decided_by = $2, finished_at = now(), lease_until = NULL, status_note = 'Cancelled' WHERE id = $1 AND status = ANY($3) RETURNING task_code",
    [taskId, userId, [...OPEN, "running"]]);
  if (!r.rowCount) throw fail("That task can't be cancelled any more");
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'agent_task_cancelled', 'agent_task', $2, $3)",
    [userId, taskId, JSON.stringify({ code: r.rows[0].task_code })]);
}

/** Run a failed or blocked task again, with a fresh set of attempts. */
export async function retryTask(db: Db, userId: string, taskId: string) {
  const r = await db.query(
    `UPDATE agent_tasks SET status = 'ready', attempts = 0, next_attempt_at = now(), blocked_reason = NULL, last_error = NULL, lease_until = NULL, status_note = 'Retried',
       -- A task that ran out of time gets more of it: at least the current default, doubled, never past the DB's 600 s cap.
       timeout_seconds = CASE WHEN last_error LIKE '%time limit%' THEN LEAST(600, GREATEST($2::int, timeout_seconds * 2)) ELSE GREATEST($2::int, timeout_seconds) END
     WHERE id = $1 AND status IN ('failed', 'blocked') RETURNING task_code`, [taskId, AGENT_TIMEOUT_SECONDS]);
  if (!r.rowCount) throw fail("Only failed or blocked tasks can be retried");
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'agent_task_retried', 'agent_task', $2, $3)",
    [userId, taskId, JSON.stringify({ code: r.rows[0].task_code })]);
}

/**
 * The owner's decision on a finished result. "accept" applies it (for a script draft: a new script version, which still needs
 * the usual script approval) bound to the output hash the owner saw; "discard" closes the task without applying anything.
 */
export async function decideTask(db: Db, user: { id: string; role: string }, taskId: string, decision: "accept" | "discard", expectSha: string) {
  if (user.role !== "owner") throw fail("Only the owner can accept or discard agent results");
  const t = (await db.query("SELECT id, task_code, kind, agent_id, master_content_id, status::text AS status, output, output_sha256 FROM agent_tasks WHERE id = $1 FOR UPDATE", [taskId])).rows[0];
  if (!t) throw fail("Task not found");
  if (t.status !== "awaiting_approval") throw fail("This result isn't waiting for a decision");
  if (t.output_sha256 !== expectSha) throw fail("The result changed after you reviewed it");
  let note = "Discarded by the owner";
  if (decision === "accept") {
    const h = HANDLERS[t.kind];
    if (!h?.apply) throw fail("This kind of result has nothing to apply; discard it or leave it");
    note = await h.apply(db, t, h.output.parse(t.output), user.id);
  }
  await db.query("UPDATE agent_tasks SET status = $2, decided_by = $3, status_note = $4, finished_at = now() WHERE id = $1",
    [t.id, decision === "accept" ? "completed" : "cancelled", user.id, note]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'agent_task', $3, $4)",
    [user.id, decision === "accept" ? "agent_result_accepted" : "agent_result_discarded", t.id, JSON.stringify({ code: t.task_code, sha: expectSha, note })]);
  return note;
}
