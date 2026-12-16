import "server-only";
import { db } from "../db";

export interface BrandEntry {
  key: string; version: number; category: string; title: string | null; body: string; visibility: "owner_only" | "all_agents" | "restricted_roles";
  agents: string[]; status: "draft" | "approved" | "retired"; sourceDoc: string | null; sourceRef: string | null;
  createdAt: Date; approvedAt: Date | null; approvedBy: string | null; versions: number;
}
export type BrandView = "review" | "agents" | "private" | "retired";

export async function brandEntries(view: BrandView, category?: string, q?: string): Promise<BrandEntry[]> {
  const where = {
    review: "e.status = 'draft'",
    agents: "e.status = 'approved' AND e.visibility <> 'owner_only'",
    private: "e.status = 'approved' AND e.visibility = 'owner_only'",
    retired: "e.status = 'retired'",
  }[view];
  return (await db().query(
    `SELECT e.entry_key AS key, e.version, e.category, e.title, e.body, e.visibility::text AS visibility, e.allowed_agent_slugs AS agents, e.status,
            e.source_doc AS "sourceDoc", e.source_ref AS "sourceRef", e.created_at AS "createdAt", e.approved_at AS "approvedAt", u.display_name AS "approvedBy",
            (SELECT count(*)::int FROM brand_memory_entries v WHERE v.entry_key = e.entry_key) AS versions
     FROM brand_memory_entries e LEFT JOIN app_users u ON u.id = e.approved_by
     WHERE e.is_current AND ${where} AND ($1::text IS NULL OR e.category = $1)
       AND ($2::text IS NULL OR e.title ILIKE '%' || $2 || '%' OR e.body ILIKE '%' || $2 || '%' OR e.source_doc ILIKE '%' || $2 || '%')
     ORDER BY e.source_doc NULLS LAST, e.created_at, e.entry_key LIMIT 500`, [category ?? null, q ?? null])).rows;
}

export async function brandCounts() {
  const r = (await db().query(
    `SELECT count(*) FILTER (WHERE status = 'draft')::int AS review,
            count(*) FILTER (WHERE status = 'approved' AND visibility <> 'owner_only')::int AS agents,
            count(*) FILTER (WHERE status = 'approved' AND visibility = 'owner_only')::int AS private,
            count(*) FILTER (WHERE status = 'retired')::int AS retired
     FROM brand_memory_entries WHERE is_current`)).rows[0];
  const per = (await db().query(
    `SELECT s.slug, (SELECT count(*)::int FROM agent_brand_knowledge(s.slug)) AS n
     FROM unnest(ARRAY['creative_director','editorial_director','intelligence_director','publishing_agent']) AS s(slug)
     UNION ALL
     SELECT 'ai_chats', count(*)::int FROM brand_memory_entries
     WHERE is_current AND status = 'approved' AND visibility = 'restricted_roles' AND 'ai_chats' = ANY (allowed_agent_slugs)`)).rows as Array<{ slug: string; n: number }>;
  return { ...r, perAgent: Object.fromEntries(per.map((p) => [p.slug, p.n])) as Record<string, number> };
}

export interface MatrixEntry {
  key: string; version: number; title: string; category: string; status: "draft" | "approved"; body: string; sourceDoc: string | null; flagged: boolean;
  /** Who can read it now (approved entries only; null for drafts). */
  current: string[] | null; recStatus: "none" | "private" | "recommended" | "ambiguous"; recAgents: string[]; recNote: string | null;
  decidedAt: Date | null; decidedBy: string | null; versions: number;
}

/** Every current, non-retired entry for the permission matrix, optionally for one source document. */
export async function brandMatrix(source?: string): Promise<{ entries: MatrixEntry[]; sources: Array<{ name: string; drafts: number; total: number }> }> {
  const entries = (await db().query(
    `SELECT e.entry_key AS key, e.version, coalesce(e.title, e.entry_key) AS title, e.category, e.status, e.body, e.source_doc AS "sourceDoc",
            coalesce(e.source_ref LIKE '%(marked private in the source)', false) AS flagged,
            CASE WHEN e.status <> 'approved' THEN NULL WHEN e.visibility = 'owner_only' THEN '{}'::text[]
                 WHEN e.visibility = 'all_agents' THEN ARRAY['creative_director','editorial_director','intelligence_director','publishing_agent'] ELSE e.allowed_agent_slugs END AS current,
            e.recommendation_status AS "recStatus", e.recommended_agents AS "recAgents", e.recommendation_note AS "recNote",
            e.approved_at AS "decidedAt", u.display_name AS "decidedBy",
            (SELECT count(*)::int FROM brand_memory_entries v WHERE v.entry_key = e.entry_key) AS versions
     FROM brand_memory_entries e LEFT JOIN app_users u ON u.id = e.approved_by
     WHERE e.is_current AND e.status <> 'retired' AND ($1::text IS NULL OR e.source_doc = $1)
     ORDER BY e.source_doc NULLS LAST, e.created_at, e.entry_key LIMIT 500`, [source ?? null])).rows;
  const sources = (await db().query(
    `SELECT source_doc AS name, count(*) FILTER (WHERE status = 'draft')::int AS drafts, count(*)::int AS total
     FROM brand_memory_entries WHERE is_current AND status <> 'retired' AND source_doc IS NOT NULL
     GROUP BY source_doc ORDER BY max(created_at) DESC`)).rows;
  return { entries, sources };
}
