import "server-only";
import { db } from "../db";
import { agentTasks, type TaskRow } from "./agents";
import { pendingProposals } from "../../../src/mcp/tools";

export type ChatDraft = Awaited<ReturnType<typeof pendingProposals>>[number];
export interface BrandPending { source: string; drafts: number; total: number; flagged: number; recommended: number; since: Date }
export interface ExperimentPending { code: string; title: string; contentCode: string; variable: string; recommendation: string | null; variations: number; since: Date }

/** Everything waiting on the owner that is decided outside the script and lifecycle gates: agent results, drafts from
 *  the connected AI chats, Brand Knowledge imports and Trial experiments whose window closed. Read-only. */
export async function decisionInbox(): Promise<{ agentResults: TaskRow[]; chatDrafts: ChatDraft[]; brand: BrandPending[]; experiments: ExperimentPending[] }> {
  const [tasks, chatDrafts, brand, experiments] = await Promise.all([
    agentTasks("open"),
    pendingProposals(db()),
    db().query(
      `SELECT coalesce(source_doc, 'Written in the Command Center') AS source, count(*) FILTER (WHERE status = 'draft')::int AS drafts, count(*)::int AS total,
              count(*) FILTER (WHERE status = 'draft' AND source_ref LIKE '%(marked private in the source)%')::int AS flagged,
              count(*) FILTER (WHERE status = 'draft' AND recommendation_status = 'recommended')::int AS recommended,
              min(created_at) FILTER (WHERE status = 'draft') AS since
       FROM brand_memory_entries WHERE is_current AND status <> 'retired'
       GROUP BY 1 HAVING count(*) FILTER (WHERE status = 'draft') > 0 ORDER BY min(created_at) FILTER (WHERE status = 'draft')`),
    db().query(
      `SELECT e.experiment_code AS code, mc.working_title AS title, mc.master_code AS "contentCode", e.tested_variable AS variable,
              e.director_recommendation AS recommendation, (SELECT count(*)::int FROM trial_variations v WHERE v.experiment_id = e.id) AS variations, e.updated_at AS since
       FROM trial_experiments e JOIN master_contents mc ON mc.id = e.master_content_id
       WHERE e.status = 'analysing' ORDER BY e.updated_at LIMIT 50`),
  ]);
  return {
    agentResults: tasks.filter((t) => t.status === "awaiting_approval"),
    chatDrafts,
    brand: brand.rows,
    experiments: experiments.rows,
  };
}
