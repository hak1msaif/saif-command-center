import "server-only";
import { db } from "../db";
import { agentTasks, type TaskRow } from "./agents";
import { pendingProposals } from "../../../src/mcp/tools";
import { experimentEvidence, type Evidence } from "../../../src/trials/decisions";

export type ChatDraft = Awaited<ReturnType<typeof pendingProposals>>[number];
export interface BrandPending { source: string; drafts: number; total: number; flagged: number; recommended: number; since: Date }
export interface ExperimentPending { id: string; code: string; title: string; contentCode: string; variable: string; hypothesis: string | null; since: Date; evidence: Evidence }

/** Everything waiting on the owner that is decided outside the script and lifecycle gates: agent results, drafts from
 *  the connected AI chats, Brand Knowledge imports, Trial experiments with enough evidence to decide (every variant
 *  observed at least 24 hours after publishing), new Reels to classify and posts waiting for approval or a check. Read-only. */
export async function decisionInbox(): Promise<{ agentResults: TaskRow[]; chatDrafts: ChatDraft[]; brand: BrandPending[]; experiments: ExperimentPending[]; reelsToClassify: number; postsToApprove: number; postsToCheck: number }> {
  const [tasks, chatDrafts, brand, experiments, reels, jobs] = await Promise.all([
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
      `SELECT e.id, e.experiment_code AS code, mc.working_title AS title, mc.master_code AS "contentCode", e.tested_variable AS variable,
              e.hypothesis, e.created_at AS since
       FROM trial_experiments e JOIN master_contents mc ON mc.id = e.master_content_id
       WHERE e.status IN ('running', 'analysing') ORDER BY e.created_at LIMIT 50`),
    db().query(
      `SELECT count(*)::int AS n FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
       WHERE a.is_owned AND p.platform = 'instagram' AND p.media_kind = 'reel' AND p.reel_class = 'unclassified'
         AND p.deleted_on_platform_at IS NULL AND p.published_at > now() - interval '14 days'`),
    db().query(
      `SELECT count(*) FILTER (WHERE status = 'awaiting_approval')::int AS approve,
              count(*) FILTER (WHERE status IN ('manual_required', 'failed'))::int AS "check" FROM publish_jobs`),
  ]);
  const ready: ExperimentPending[] = [];
  for (const e of experiments.rows) {
    const evidence = await experimentEvidence(db(), { id: e.id });
    if (evidence?.ready) ready.push({ ...e, evidence });
  }
  return {
    agentResults: tasks.filter((t) => t.status === "awaiting_approval"),
    chatDrafts,
    brand: brand.rows,
    experiments: ready,
    reelsToClassify: reels.rows[0].n,
    postsToApprove: jobs.rows[0].approve,
    postsToCheck: jobs.rows[0].check,
  };
}
