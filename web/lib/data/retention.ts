import "server-only";
import { db } from "../db";
import { retentionCurves, summarizeCurve, type CurveSummary, type RetentionCurve } from "../../../src/connectors/youtubeRetention";

export interface RetentionRow {
  id: string; title: string | null; permalink: string | null; publishedAt: Date | null; durationS: number | null;
  curve: RetentionCurve | null; summary: CurveSummary | null;
}

/** Newest YouTube uploads with their most complete stored retention curve (lifetime, else 28 days, else launch week). */
export async function youtubeRetention(limit = 20): Promise<{ rows: RetentionRow[]; withCurve: number; total: number }> {
  const pubs = (await db().query(
    `SELECT p.id, coalesce(p.title, left(p.caption, 120)) AS title, p.permalink, p.published_at AS "publishedAt", p.duration_ms
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
     WHERE a.is_owned AND p.platform = 'youtube' AND p.deleted_on_platform_at IS NULL AND p.media_kind <> 'live'
     ORDER BY p.published_at DESC NULLS LAST`)).rows as Array<{ id: string; title: string | null; permalink: string | null; publishedAt: Date | null; duration_ms: number | null }>;
  const curves = await retentionCurves(db(), pubs.map((p) => p.id));
  const pick = (list: RetentionCurve[] | undefined) => list?.find((c) => c.window === "lifetime") ?? list?.find((c) => c.window === "d28") ?? list?.find((c) => c.window === "d7") ?? null;
  const rows = pubs.slice(0, limit).map((p) => {
    const durationS = p.duration_ms == null ? null : p.duration_ms / 1000;
    const curve = pick(curves.get(p.id));
    return { id: p.id, title: p.title, permalink: p.permalink, publishedAt: p.publishedAt, durationS, curve, summary: curve ? summarizeCurve(curve.points, durationS) : null };
  });
  return { rows, withCurve: curves.size, total: pubs.length };
}
