import "server-only";
import { db } from "../db";
import { getCycleSettings, nyClock, type CycleSettings, type Freshness } from "../../../src/cycle/daily";

export interface CycleTask { code: string; kind: string; status: string; reason: string | null; costUsd: number; agent: string }
export interface CycleView {
  id: string; date: string; status: string; trigger: string; settings: CycleSettings; startedAt: Date; finishedAt: Date | null; error: string | null;
  freshness: Freshness; log: Array<{ at: string; step: string; message: string }>;
  research: CycleTask | null; plan: CycleTask | null; briefs: CycleTask[]; contentCodes: string[]; scriptTasks: CycleTask[]; costUsd: number;
}

async function tasks(ids: string[] | null, codes?: string[]): Promise<CycleTask[]> {
  if (!ids?.length && !codes?.length) return [];
  const r = await db().query(
    `SELECT t.task_code AS code, t.kind, t.status::text AS status, coalesce(t.blocked_reason, t.last_error) AS reason, t.cost_usd::float8 AS "costUsd", a.display_name AS agent
       FROM agent_tasks t JOIN ai_agents a ON a.id = t.agent_id WHERE t.id = ANY($1::uuid[]) OR t.task_code = ANY($2::text[]) ORDER BY t.created_at`,
    [ids ?? [], codes ?? []]);
  return r.rows;
}

/** Today's cycle (or the latest one), with every task it queued and what each cost. */
export async function latestCycle(): Promise<{ today: string; settings: CycleSettings; saved: boolean; cycle: CycleView | null }> {
  const { settings, saved } = await getCycleSettings(db());
  const today = nyClock(new Date()).date;
  const c = (await db().query("SELECT *, cycle_date::text AS cycle_date FROM daily_cycles ORDER BY started_at DESC LIMIT 1")).rows[0];
  if (!c) return { today, settings, saved, cycle: null };
  const [research, plan, briefs, scriptTasks] = await Promise.all([
    tasks(c.research_task_id ? [c.research_task_id] : null), tasks(c.plan_task_id ? [c.plan_task_id] : null), tasks(c.brief_task_ids), tasks(null, c.script_task_codes),
  ]);
  const all = [...research, ...plan, ...briefs, ...scriptTasks];
  return {
    today, settings, saved,
    cycle: {
      id: c.id, date: c.cycle_date, status: c.status, trigger: c.trigger, settings: c.settings, startedAt: c.started_at, finishedAt: c.finished_at, error: c.error,
      freshness: c.freshness, log: c.log, research: research[0] ?? null, plan: plan[0] ?? null, briefs, contentCodes: c.content_codes, scriptTasks,
      costUsd: all.reduce((s, t) => s + (t.costUsd ?? 0), 0),
    },
  };
}
