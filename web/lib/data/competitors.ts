import "server-only";
import { db } from "../db";
import { competitorTable, topCompetitorPosts } from "../../../src/competitors/tracking";
import type { CompetitorReport } from "../../../src/competitors/report";
export type { CompetitorRow, CompetitorPost } from "../../../src/competitors/tracking";

export const competitors = () => competitorTable(db());
export const competitorPosts = (days = 30, limit = 25) => topCompetitorPosts(db(), { days, limit });

export interface ReportTask {
  code: string; title: string; status: string; note: string | null; error: string | null; createdAt: Date; finishedAt: Date | null;
  capturedAt: string | null; report: CompetitorReport | null;
}

export async function competitorReports(limit = 3): Promise<ReportTask[]> {
  return (await db().query(
    `SELECT task_code AS code, title, status::text AS status, coalesce(blocked_reason, status_note) AS note, last_error AS error,
            created_at AS "createdAt", finished_at AS "finishedAt", input->>'captured_at' AS "capturedAt", output AS report
     FROM agent_tasks WHERE kind = 'competitor_report' ORDER BY created_at DESC LIMIT $1`, [limit])).rows;
}

export async function competitorSyncRequested(): Promise<Date | null> {
  return (await db().query(
    "SELECT max(created_at) AS at FROM system_logs WHERE service = 'web' AND message = 'sync requested' AND context->>'job' = 'competitors'")).rows[0].at;
}
