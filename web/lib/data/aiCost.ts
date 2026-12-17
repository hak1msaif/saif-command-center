import "server-only";
import { db } from "../db";

/** What the AI agents cost, from agent_runs (one row per model call, priced at the provider's rates when it ran). */
export interface AiCost {
  today: number;
  month: number;
  byProvider: Array<{ provider: string; month: number; today: number; calls: number }>;
  /** Monthly cap per provider the worker enforces (AI_MONTHLY_CAP_USD, default $25). */
  capPerProvider: number;
}

const PROVIDERS = ["openai", "anthropic", "xai"];

export async function aiCost(): Promise<AiCost> {
  const r = (await db().query(
    `SELECT a.provider::text AS provider,
            coalesce(sum(r.cost_usd) FILTER (WHERE r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)::float AS month,
            coalesce(sum(r.cost_usd) FILTER (WHERE r.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)::float AS today,
            count(*) FILTER (WHERE r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::int AS calls
       FROM agent_runs r JOIN ai_agents a ON a.id = r.agent_id GROUP BY 1`)).rows as Array<{ provider: string; month: number; today: number; calls: number }>;
  const byProvider = PROVIDERS.map((p) => r.find((x) => x.provider === p) ?? { provider: p, month: 0, today: 0, calls: 0 });
  return {
    today: byProvider.reduce((s, p) => s + p.today, 0), month: byProvider.reduce((s, p) => s + p.month, 0), byProvider,
    capPerProvider: Number(process.env.AI_MONTHLY_CAP_USD) || 25,
  };
}
