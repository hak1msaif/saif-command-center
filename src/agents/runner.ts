import type pg from "pg";
import { HANDLERS } from "./registry.ts";
import { priceOf, ProviderError, SEARCH_RESERVE_USD, type AgentProvider, type Effort } from "./provider.ts";
import { canonicalSha } from "./hash.ts";

/**
 * Runs agent tasks (worker job "agents"). Each pass:
 *   1. pending tasks whose dependencies completed become ready; ones whose dependency failed are blocked;
 *   2. runs the worker lost mid-call (lease expired) are retried or failed; tasks past their deadline fail;
 *   3. up to `limit` ready tasks are claimed (FOR UPDATE SKIP LOCKED) and run one at a time.
 * A task runs only if its agent is on with an owner-approved version, its provider is connected, and the agent's daily budget
 * and the provider's monthly cap leave room for the worst case of one more call. Every call is recorded in agent_runs.
 * Results wait for the owner (awaiting_approval); nothing an agent writes is applied without that decision.
 */
type Db = pg.PoolClient | pg.Client;

export interface RunOptions {
  providers: Partial<Record<AgentProvider["name"], AgentProvider>>;
  now?: Date;
  limit?: number;
  /** Monthly spend cap per provider in USD (Hakim's limit: $25 each). */
  monthlyCapUsd?: number;
  /** Only claim tasks of agents on this provider. The worker runs one lane per provider at a time, so a provider's monthly cap
   *  is still checked one call at a time while Claude, ChatGPT and Grok answer in parallel. */
  provider?: string;
  /** Skip the queue bookkeeping (dependencies, lost runs, deadlines); the caller ran agentHousekeeping() once for all lanes. */
  skipHousekeeping?: boolean;
}

export interface RunSummary { promoted: number; blockedByDeps: number; recovered: number; expired: number; ran: Array<{ task: string; outcome: string }>; failures: string[] }

const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const startOfUtcMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const nextUtcDay = (d: Date) => new Date(startOfUtcDay(d).getTime() + 86_400_000);
const nextUtcMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));

export async function hasAgentWork(db: Db, now = new Date()): Promise<boolean> {
  return !!(await db.query("SELECT 1 FROM agent_tasks WHERE status IN ('pending','running') OR (status = 'ready' AND next_attempt_at <= $1) LIMIT 1", [now])).rowCount;
}

/** Providers that have a task ready to run now (one worker lane each). */
export async function readyProviders(db: Db, now = new Date()): Promise<string[]> {
  return (await db.query(
    `SELECT DISTINCT a.provider::text AS p FROM agent_tasks t JOIN ai_agents a ON a.id = t.agent_id
     WHERE t.status = 'ready' AND t.next_attempt_at <= $1 ORDER BY 1`, [now])).rows.map((r) => r.p);
}

/** Queue bookkeeping: dependencies, runs the worker lost, deadlines. Safe to run often; touches only rows that need it. */
export async function agentHousekeeping(db: Db, now = new Date()): Promise<Pick<RunSummary, "promoted" | "blockedByDeps" | "recovered" | "expired">> {
  const out = { promoted: 0, blockedByDeps: 0, recovered: 0, expired: 0 };
  out.blockedByDeps = (await db.query(
    `UPDATE agent_tasks t SET status = 'blocked', blocked_reason = 'A task it depends on failed or was cancelled'
     WHERE status = 'pending' AND EXISTS (SELECT 1 FROM agent_task_dependencies d JOIN agent_tasks x ON x.id = d.depends_on_id
       WHERE d.task_id = t.id AND x.status IN ('failed', 'cancelled'))`)).rowCount ?? 0;
  out.promoted = (await db.query(
    `UPDATE agent_tasks t SET status = 'ready', next_attempt_at = $1, status_note = 'Dependencies completed'
     WHERE status = 'pending' AND NOT EXISTS (SELECT 1 FROM agent_task_dependencies d JOIN agent_tasks x ON x.id = d.depends_on_id
       WHERE d.task_id = t.id AND x.status <> 'completed')`, [now])).rowCount ?? 0;
  out.recovered = (await db.query(
    `UPDATE agent_tasks SET status = CASE WHEN attempts >= max_attempts THEN 'failed'::agent_task_state ELSE 'ready'::agent_task_state END,
       last_error = 'The worker stopped during the run', lease_until = NULL, next_attempt_at = $1
     WHERE status = 'running' AND lease_until < $1`, [now])).rowCount ?? 0;
  out.expired = (await db.query(
    "UPDATE agent_tasks SET status = 'failed', last_error = 'Deadline passed before the task could run' WHERE status IN ('pending', 'ready') AND deadline_at < $1",
    [now])).rowCount ?? 0;
  return out;
}

export async function runAgentTasks(db: Db, opts: RunOptions): Promise<RunSummary> {
  const now = opts.now ?? new Date();
  const cap = opts.monthlyCapUsd ?? 25;
  const out: RunSummary = { promoted: 0, blockedByDeps: 0, recovered: 0, expired: 0, ran: [], failures: [] };
  if (!opts.skipHousekeeping) Object.assign(out, await agentHousekeeping(db, now));

  for (let i = 0; i < (opts.limit ?? 2); i++) {
    const claimed = await claim(db, opts, now, cap);
    if (claimed === "none") break;
    if (claimed.skip) { out.ran.push({ task: claimed.code, outcome: claimed.skip }); continue; }
    const outcome = await execute(db, claimed, opts.providers[claimed.provider as AgentProvider["name"]]!, now);
    out.ran.push({ task: claimed.code, outcome });
    if (outcome.startsWith("failed") || outcome.startsWith("blocked")) out.failures.push(`${claimed.code}: ${outcome}`);
  }
  return out;
}

interface Claimed {
  id: string; code: string; kind: string; input: unknown; timeout: number; attempts: number; maxAttempts: number;
  agentId: string; agentSlug: string; depth: number; threadId: string | null; parentTaskId: string | null; provider: string; versionId: string; instructions: string; model: string; effort: Effort; maxTokens: number; skip?: string;
}

async function claim(db: Db, opts: RunOptions, now: Date, cap: number): Promise<Claimed | "none"> {
  await db.query("BEGIN");
  try {
    const t = (await db.query(
      `SELECT t.id, t.task_code, t.kind, t.input, t.timeout_seconds, t.attempts, t.max_attempts, t.depth, t.thread_id, t.parent_task_id,
              a.id AS agent_id, a.slug, a.provider::text AS provider, a.is_enabled, a.active_version_id,
              v.instructions, v.model, v.model_params, v.max_tokens_per_run, v.daily_budget_usd
       FROM agent_tasks t JOIN ai_agents a ON a.id = t.agent_id LEFT JOIN ai_agent_versions v ON v.id = a.active_version_id
       WHERE t.status = 'ready' AND t.next_attempt_at <= $1 AND ($2::text IS NULL OR a.provider::text = $2)
       ORDER BY t.priority, t.created_at LIMIT 1 FOR UPDATE OF t SKIP LOCKED`, [now, opts.provider ?? null])).rows[0];
    if (!t) { await db.query("COMMIT"); return "none"; }
    const base = { id: t.id, code: t.task_code } as Claimed;
    const block = async (reason: string) => {
      await db.query("UPDATE agent_tasks SET status = 'blocked', blocked_reason = $2 WHERE id = $1", [t.id, reason]);
      await db.query("COMMIT");
      return { ...base, skip: `blocked: ${reason}` };
    };
    if (!t.active_version_id) return await block("Agent not set up: the owner hasn't approved instructions for it yet");
    if (!t.is_enabled) return await block("Agent not set up: it is turned off");
    if (!opts.providers[t.provider as AgentProvider["name"]]) return await block(`Not connected: the worker has no ${t.provider} connection`);
    if (!HANDLERS[t.kind]) {
      await db.query("UPDATE agent_tasks SET status = 'failed', last_error = 'Unknown task kind' WHERE id = $1", [t.id]);
      await db.query("COMMIT");
      return { ...base, skip: "failed: unknown kind" };
    }
    // Budgets: room for the worst case of one more call (every output token used).
    const search = !!HANDLERS[t.kind]!.liveSearch && t.provider === "xai";
    const worst = (t.max_tokens_per_run * priceOf(t.model).output) / 1_000_000 + (search ? SEARCH_RESERVE_USD : 0);
    const day = Number((await db.query("SELECT coalesce(sum(cost_usd), 0) AS s FROM agent_runs WHERE agent_id = $1 AND created_at >= $2", [t.agent_id, startOfUtcDay(now)])).rows[0].s);
    const month = Number((await db.query(
      "SELECT coalesce(sum(r.cost_usd), 0) AS s FROM agent_runs r JOIN ai_agents a ON a.id = r.agent_id WHERE a.provider::text = $1 AND r.created_at >= $2",
      [t.provider, startOfUtcMonth(now)])).rows[0].s);
    const wait = async (until: Date, why: string) => {
      await db.query("UPDATE agent_tasks SET next_attempt_at = $2, last_error = $3 WHERE id = $1", [t.id, until, why]);
      await db.query("COMMIT");
      return { ...base, skip: `waiting: ${why}` };
    };
    if (month + worst > cap) return await wait(nextUtcMonth(now), `Monthly ${t.provider} cap of $${cap.toFixed(2)} reached ($${month.toFixed(2)} spent); waits until next month`);
    if (day + worst > Number(t.daily_budget_usd)) return await wait(nextUtcDay(now), `Daily budget of $${Number(t.daily_budget_usd).toFixed(2)} reached; waits until tomorrow (UTC)`);

    await db.query(
      `UPDATE agent_tasks SET status = 'running', attempts = attempts + 1, started_at = coalesce(started_at, $2), lease_until = $2::timestamptz + make_interval(secs => timeout_seconds + 60),
         status_note = 'Attempt ' || (attempts + 1) WHERE id = $1`, [t.id, now]);
    await db.query("COMMIT");
    return {
      ...base, kind: t.kind, input: t.input, timeout: t.timeout_seconds, attempts: t.attempts + 1, maxAttempts: t.max_attempts,
      agentId: t.agent_id, agentSlug: t.slug, depth: t.depth, threadId: t.thread_id, parentTaskId: t.parent_task_id, provider: t.provider, versionId: t.active_version_id, instructions: t.instructions, model: t.model,
      effort: (t.model_params?.effort ?? "medium") as Effort, maxTokens: t.max_tokens_per_run,
    };
  } catch (e) {
    await db.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

async function execute(db: Db, c: Claimed, provider: AgentProvider, now: Date): Promise<string> {
  const h = HANDLERS[c.kind]!;
  const started = new Date();
  let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, model: c.model };
  try {
    const liveSearch = !!h.liveSearch && provider.name === "xai";
    const ctx = { id: c.id, code: c.code, agentId: c.agentId, agentSlug: c.agentSlug, depth: c.depth, threadId: c.threadId, parentTaskId: c.parentTaskId, liveSearch };
    const p = await h.prepare(db, c.input, c.instructions, ctx);
    const res = await provider.complete({ model: c.model, system: p.system, prompt: p.prompt, schema: p.schema, maxTokens: c.maxTokens, effort: c.effort, timeoutMs: c.timeout * 1000, liveSearch });
    usage = { inputTokens: res.inputTokens, outputTokens: res.outputTokens, costUsd: res.costUsd, model: res.model };
    const parsed = h.output.safeParse(res.output);
    if (!parsed.success) throw new ProviderError(`The answer didn't match the expected shape: ${parsed.error.issues[0]?.message ?? "invalid"}`, "retry", usage);
    // The result, its usage record and anything it sets off (messages, hand-offs) are stored together or not at all.
    await db.query("BEGIN");
    try {
      await record(db, c, "succeeded", usage, null, started);
      const r = await db.query(
        `UPDATE agent_tasks SET output = $2, output_sha256 = $3, output_version = output_version + 1,
           status = CASE WHEN requires_approval THEN 'awaiting_approval'::agent_task_state ELSE 'completed'::agent_task_state END,
           input_tokens = input_tokens + $4, output_tokens = output_tokens + $5, cost_usd = cost_usd + $6,
           lease_until = NULL, finished_at = now(), last_error = NULL, status_note = CASE WHEN requires_approval THEN 'Result ready for review' ELSE 'Done' END
         WHERE id = $1 AND status = 'running' RETURNING requires_approval`,
        [c.id, JSON.stringify(parsed.data), canonicalSha(parsed.data), usage.inputTokens, usage.outputTokens, usage.costUsd]);
      if (!r.rowCount) { await db.query("COMMIT"); return "finished after it was cancelled (result not kept)"; }
      const note = h.onResult ? await h.onResult(db, ctx, parsed.data) : null;
      if (note) await db.query("UPDATE agent_tasks SET status_note = $2 WHERE id = $1", [c.id, note]);
      await db.query("COMMIT");
      return r.rows[0].requires_approval ? "awaiting approval" : `completed${note ? `: ${note}` : ""}`;
    } catch (e) {
      await db.query("ROLLBACK").catch(() => {});
      throw e;
    }
  } catch (e) {
    const err = e instanceof ProviderError ? e : new ProviderError(`Unexpected error: ${String((e as Error)?.message ?? e).slice(0, 300)}`, "fatal");
    if (err.usage) usage = err.usage;
    await record(db, c, "failed", usage, err.message, started);
    const add = [usage.inputTokens, usage.outputTokens, usage.costUsd];
    if (err.kind === "blocked") {
      await db.query(`UPDATE agent_tasks SET status = 'blocked', blocked_reason = $2, last_error = $2, lease_until = NULL,
        input_tokens = input_tokens + $3, output_tokens = output_tokens + $4, cost_usd = cost_usd + $5 WHERE id = $1 AND status = 'running'`, [c.id, err.message, ...add]);
      return `blocked: ${err.message}`;
    }
    if (err.kind === "retry" && c.attempts < c.maxAttempts) {
      const backoff = new Date(now.getTime() + 60_000 * 2 ** c.attempts);   // 2, 4, 8, 16 minutes
      await db.query(`UPDATE agent_tasks SET status = 'ready', next_attempt_at = $2, last_error = $3, lease_until = NULL, status_note = 'Will retry',
        input_tokens = input_tokens + $4, output_tokens = output_tokens + $5, cost_usd = cost_usd + $6 WHERE id = $1 AND status = 'running'`, [c.id, backoff, err.message, ...add]);
      return `retrying: ${err.message}`;
    }
    await db.query(`UPDATE agent_tasks SET status = 'failed', last_error = $2, lease_until = NULL, finished_at = now(),
      input_tokens = input_tokens + $3, output_tokens = output_tokens + $4, cost_usd = cost_usd + $5 WHERE id = $1 AND status = 'running'`, [c.id, err.message, ...add]);
    return `failed: ${err.message}`;
  }
}

function record(db: Db, c: Claimed, status: "succeeded" | "failed", u: { inputTokens: number; outputTokens: number; costUsd: number; model: string }, error: string | null, started: Date) {
  return db.query(
    `INSERT INTO agent_runs (agent_id, agent_version_id, agent_task_id, status, model, input_tokens, output_tokens, cost_usd, error, started_at, finished_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
    [c.agentId, c.versionId, c.id, status, u.model, u.inputTokens, u.outputTokens, u.costUsd, error, started]);
}
