import "server-only";
import { db } from "../db";
import { fmtDate } from "../format";

/** AI War Room data. Reads only; whether a provider key exists is reported as a yes/no, never the key. */

export const WIRED_PROVIDERS = ["anthropic", "openai", "xai"] as const;
const KEY_ENV: Record<string, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", xai: "XAI_API_KEY" };
export const PROVIDER_LABEL: Record<string, string> = { anthropic: "Claude (Anthropic)", openai: "ChatGPT (OpenAI)", xai: "Grok (xAI)", internal: "Built-in" };

export interface AgentVersionRow { id: string; version: number; model: string; effort: string; dailyBudgetUsd: number; maxTokens: number; instructions: string; hash: string; approvedAt: Date | null; createdAt: Date }
export interface AgentRow {
  id: string; slug: string; name: string; role: string; provider: string; enabled: boolean;
  wired: boolean; keyPresent: boolean; active: AgentVersionRow | null; pending: AgentVersionRow | null;
  spentToday: number; runsToday: number; openTasks: number;
}

const VERSION_COLS = `v.id, v.version, v.model, coalesce(v.model_params->>'effort', 'medium') AS effort, v.daily_budget_usd::float AS "dailyBudgetUsd",
  v.max_tokens_per_run AS "maxTokens", v.instructions, v.content_hash AS hash, ap.decided_at AS "approvedAt", v.created_at AS "createdAt"`;

export async function agentsOverview(): Promise<{ agents: AgentRow[]; monthByProvider: Record<string, number> }> {
  const rows = (await db().query(
    `SELECT a.id, a.slug, a.display_name AS name, a.role, a.provider::text AS provider, a.is_enabled AS enabled, a.active_version_id,
       (SELECT coalesce(sum(cost_usd), 0)::float FROM agent_runs r WHERE r.agent_id = a.id AND r.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS "spentToday",
       (SELECT count(*)::int FROM agent_runs r WHERE r.agent_id = a.id AND r.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS "runsToday",
       (SELECT count(*)::int FROM agent_tasks t WHERE t.agent_id = a.id AND t.status IN ('pending','ready','running','blocked','awaiting_approval')) AS "openTasks"
     FROM ai_agents a WHERE a.slug IN ('creative_director','editorial_director','intelligence_director','publishing_agent')
     ORDER BY array_position(ARRAY['creative_director','editorial_director','intelligence_director','publishing_agent'], a.slug)`)).rows;
  const versions = (await db().query(
    `SELECT v.agent_id, ${VERSION_COLS} FROM ai_agent_versions v LEFT JOIN approvals ap ON ap.id = v.approval_id ORDER BY v.version DESC`)).rows;
  const month = (await db().query(
    `SELECT a.provider::text AS provider, coalesce(sum(r.cost_usd), 0)::float AS s FROM agent_runs r JOIN ai_agents a ON a.id = r.agent_id
     WHERE r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' GROUP BY 1`)).rows;
  const agents = rows.map((a) => {
    const mine = versions.filter((v) => v.agent_id === a.id);
    const active = mine.find((v) => v.id === a.active_version_id) ?? null;
    const latest = mine[0] ?? null;
    const pending = latest && !latest.approvedAt && (!active || latest.version > active.version) ? latest : null;
    return {
      ...a, active, pending,
      wired: (WIRED_PROVIDERS as readonly string[]).includes(a.provider),
      keyPresent: !!(KEY_ENV[a.provider] && process.env[KEY_ENV[a.provider]!]),
    } as AgentRow;
  });
  return { agents, monthByProvider: Object.fromEntries(month.map((m) => [m.provider, m.s])) };
}

export interface TaskRow {
  id: string; code: string; kind: string; title: string; status: string; priority: string; agent: string; contentCode: string | null;
  attempts: number; maxAttempts: number; costUsd: number; inputTokens: number; outputTokens: number; lastError: string | null; blockedReason: string | null;
  statusNote: string | null; output: Record<string, unknown> | null; outputSha: string | null; createdAt: Date; finishedAt: Date | null; nextAttemptAt: Date;
  createdBy: string | null; decidedBy: string | null;
}
export type TaskView = "open" | "done";

export async function agentTasks(view: TaskView): Promise<TaskRow[]> {
  const where = view === "open" ? "t.status NOT IN ('completed','cancelled')" : "t.status IN ('completed','cancelled')";
  return (await db().query(
    `SELECT t.id, t.task_code AS code, t.kind, t.title, t.status::text AS status, t.priority::text AS priority, a.display_name AS agent, mc.master_code AS "contentCode",
            t.attempts, t.max_attempts AS "maxAttempts", t.cost_usd::float AS "costUsd", t.input_tokens AS "inputTokens", t.output_tokens AS "outputTokens",
            t.last_error AS "lastError", t.blocked_reason AS "blockedReason", t.status_note AS "statusNote", t.output, t.output_sha256 AS "outputSha",
            t.created_at AS "createdAt", t.finished_at AS "finishedAt", t.next_attempt_at AS "nextAttemptAt", cu.display_name AS "createdBy", du.display_name AS "decidedBy"
     FROM agent_tasks t JOIN ai_agents a ON a.id = t.agent_id LEFT JOIN master_contents mc ON mc.id = t.master_content_id
       LEFT JOIN app_users cu ON cu.id = t.created_by_user LEFT JOIN app_users du ON du.id = t.decided_by
     WHERE ${where}
     ORDER BY CASE t.status WHEN 'awaiting_approval' THEN 0 WHEN 'blocked' THEN 1 WHEN 'failed' THEN 2 WHEN 'running' THEN 3 ELSE 4 END, t.created_at DESC LIMIT 100`)).rows;
}

export async function taskCounts(): Promise<Record<TaskView, number>> {
  return (await db().query(
    `SELECT count(*) FILTER (WHERE status NOT IN ('completed','cancelled'))::int AS open, count(*) FILTER (WHERE status IN ('completed','cancelled'))::int AS done FROM agent_tasks`)).rows[0];
}

/** Content items a script draft can be asked for (most recent first). */
export async function draftableContent(): Promise<Array<{ code: string; title: string; state: string | null }>> {
  return (await db().query(
    `SELECT master_code AS code, working_title AS title, lifecycle_state::text AS state FROM master_contents
     WHERE origin <> 'historical_match' AND (lifecycle_state IS NULL OR lifecycle_state IN ('idea_submitted','research_underway','research_complete','brief_assigned','script_requested','script_in_progress','script_ready_for_review','script_revisions_requested'))
     ORDER BY updated_at DESC LIMIT 100`)).rows;
}

export interface ThreadMessage {
  id: number; type: string; from: string; fromAgent: boolean; to: string; body: string; title: string | null; deliverableTitle: string | null;
  deliverable: string | null; taskCode: string | null; when: string;
}
/** An agent's unfinished part in a conversation, shown as "thinking…", "queued" or why it is stuck. */
export interface ThreadWork { id: string; agent: string; kind: string; status: string; note: string | null; since: string }
export interface ThreadRow { id: string; title: string; isTest: boolean; when: string; open: number; costUsd: number; messages: ThreadMessage[]; work: ThreadWork[] }

const OPEN_IN_THREAD = "('pending','ready','running','blocked','failed')";

/** Changes whenever a message is added or a conversation task changes state; the War Room polls with it and gets 204 when equal. */
export async function threadsStamp(): Promise<string> {
  const r = (await db().query(
    `SELECT (SELECT coalesce(max(id), 0) FROM agent_messages)::text || ':' || (SELECT count(*) FROM agent_threads)::text || ':' ||
            coalesce((SELECT md5(string_agg(id::text || status::text || coalesce(next_attempt_at::text, '') || attempts::text, ',' ORDER BY id))
                      FROM agent_tasks WHERE thread_id IS NOT NULL AND status IN ${OPEN_IN_THREAD}), '-') AS v`)).rows[0];
  return String(r.v);
}

/** Most recent conversations with their messages (oldest first) and what each agent is still working on. */
export async function agentThreads(limit = 15): Promise<ThreadRow[]> {
  const threads = (await db().query(
    `SELECT t.id, t.title, t.is_test AS "isTest", t.created_at AS "createdAt",
            (SELECT count(*)::int FROM agent_tasks k WHERE k.thread_id = t.id AND k.status IN ${OPEN_IN_THREAD}) AS open,
            (SELECT coalesce(sum(k.cost_usd), 0)::float FROM agent_tasks k WHERE k.thread_id = t.id) AS "costUsd",
            greatest(t.created_at, (SELECT max(created_at) FROM agent_messages m WHERE m.thread_id = t.id)) AS last
     FROM agent_threads t ORDER BY last DESC LIMIT $1`, [limit])).rows;
  if (!threads.length) return [];
  const ids = threads.map((t) => t.id);
  const msgs = (await db().query(
    `SELECT m.id, m.thread_id, m.message_type AS type, m.payload, m.created_at AS "createdAt", m.to_all,
            fa.display_name AS from_agent, fu.display_name AS from_user, ta.display_name AS to_agent, tu.display_name AS to_user
     FROM agent_messages m LEFT JOIN ai_agents fa ON fa.id = m.from_agent_id LEFT JOIN app_users fu ON fu.id = m.from_user_id
       LEFT JOIN ai_agents ta ON ta.id = m.to_agent_id LEFT JOIN app_users tu ON tu.id = m.to_user_id
     WHERE m.thread_id = ANY($1) ORDER BY m.id`, [ids])).rows;
  const work = (await db().query(
    `SELECT k.id, k.thread_id, a.display_name AS agent, k.kind, k.status::text AS status, k.blocked_reason, k.last_error, k.next_attempt_at, k.created_at
     FROM agent_tasks k JOIN ai_agents a ON a.id = k.agent_id
     WHERE k.thread_id = ANY($1) AND k.status IN ${OPEN_IN_THREAD} ORDER BY k.created_at`, [ids])).rows;
  return threads.map((t) => ({
    id: t.id, title: t.title, isTest: t.isTest, when: fmtDate(t.createdAt, true), open: t.open, costUsd: t.costUsd,
    messages: msgs.filter((m) => m.thread_id === t.id).map((m) => ({
      id: Number(m.id), type: m.type, when: fmtDate(m.createdAt, true), fromAgent: !!m.from_agent,
      from: m.from_agent ?? m.from_user ?? "?", to: m.to_all ? "Everyone" : m.to_agent ?? m.to_user ?? "?",
      body: String(m.payload?.body ?? m.payload?.reply ?? m.payload?.instructions ?? ""), title: m.payload?.title ?? null,
      deliverableTitle: m.payload?.deliverable_title || null, deliverable: m.payload?.deliverable || null, taskCode: m.payload?.task_code ?? null,
    })),
    work: work.filter((k) => k.thread_id === t.id).map((k) => ({
      id: k.id, agent: k.agent, kind: k.kind, status: k.status, since: fmtDate(k.created_at, true),
      note: k.status === "blocked" ? k.blocked_reason : k.status === "failed" ? k.last_error
        : k.status === "ready" && k.last_error && new Date(k.next_attempt_at) > new Date() ? `${k.last_error} (next try ${fmtDate(k.next_attempt_at, true)})` : null,
    })),
  }));
}
