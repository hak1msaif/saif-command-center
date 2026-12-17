import "server-only";
import { isOriginalSql } from "../../../src/trials/classification";
import { db } from "../db";
import type { Platform } from "../context";
import { METRICS, type MetricKey, latestValueSql, snapshotJoinSql } from "./metrics";

export type SortKey = "published" | MetricKey | "engagementRate" | "viewsPerDay";
export const SORTS: Array<{ key: SortKey; label: string }> = [
  { key: "published", label: "Publish date" },
  { key: "views", label: "Views" }, { key: "reach", label: "Reach" }, { key: "interactions", label: "Engagements" },
  { key: "engagementRate", label: "Engagement rate" }, { key: "viewsPerDay", label: "Views per day live" },
  { key: "likes", label: "Likes" }, { key: "comments", label: "Comments" }, { key: "shares", label: "Shares" }, { key: "saves", label: "Saves" },
  { key: "avgWatchMs", label: "Avg watch time" }, { key: "watchTotalMs", label: "Total watch time" }, { key: "skipRate", label: "Skip rate" },
];

export interface ContentFilter {
  platform?: Platform | null;
  kind?: "all" | "regular" | "trial" | "unclassified";
  q?: string;
  start?: Date | null;
  end?: Date | null;
  pillar?: string | null;
  minViews?: number | null;
  ids?: string[];
  sort?: SortKey;
  dir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export interface ContentItem {
  id: string; platform: Platform; handle: string; mediaKind: string; productType: string | null; isTrialReel: boolean; reelClass: string | null; gridVisible: boolean | null;
  caption: string | null; title: string | null; permalink: string | null; publishedAt: Date | null; thumbnailUrl: string | null;
  thumbnailExpiresAt: Date | null; durationMs: number | null; pillar: string | null; masterCode: string | null;
  values: Partial<Record<MetricKey, number | null>>;
  /** Ratios use counts from the same collection run as the views figure (viewsObservedAt). */
  engagementRate: number | null; sharesPer1k: number | null; savesPer1k: number | null; viewsPerDay: number | null; ageHours: number | null;
  viewsQuality: string | null; viewsObservedAt: Date | null; viewsSource: string | null; observations: number;
}

function where(f: ContentFilter, params: unknown[]): string {
  const w = ["a.is_owned"];
  const add = (v: unknown) => { params.push(v); return `$${params.length}`; };
  if (f.platform) w.push(`p.platform = ${add(f.platform)}::platform`);
  if (f.kind === "trial") w.push("p.is_trial_reel");
  if (f.kind === "regular") w.push(isOriginalSql("p"));
  if (f.kind === "unclassified") w.push("p.reel_class = 'unclassified'");
  if (f.q && f.q.trim()) {
    const q = `%${f.q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const ph = add(q);
    w.push(`(p.caption ILIKE ${ph} OR p.title ILIKE ${ph} OR p.platform_media_id = ${add(f.q.trim())} OR mc.master_code ILIKE ${ph})`);
  }
  if (f.start) w.push(`p.published_at >= ${add(f.start)}`);
  if (f.end) w.push(`p.published_at < ${add(f.end)}`);
  if (f.pillar) w.push(`mc.pillar_id = ${add(f.pillar)}::uuid`);
  if (f.ids?.length) w.push(`p.id = ANY(${add(f.ids)}::uuid[])`);
  return w.join(" AND ");
}

const BASE_FROM = `FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
  LEFT JOIN master_contents mc ON mc.id = p.master_content_id LEFT JOIN content_pillars cp ON cp.id = mc.pillar_id`;

const VALUE_COLS = METRICS.map((m) => `${latestValueSql(m.key, "b.id", "b.platform")} AS "${m.key}"`).join(",\n");

export async function contentLibrary(f: ContentFilter): Promise<{ items: ContentItem[]; total: number }> {
  const params: unknown[] = [];
  const w = where(f, params);
  const sort = f.sort ?? "published";
  const dir = f.dir === "asc" ? "ASC" : "DESC";
  const limit = Math.min(Math.max(f.limit ?? 48, 1), 500);
  const offset = Math.max(f.offset ?? 0, 0);
  const total = (await db().query(`SELECT count(*)::int AS n ${BASE_FROM} WHERE ${w}`, params)).rows[0].n as number;
  const sortExpr = sort === "published" ? `"publishedAt" ${dir} NULLS LAST` : `"${sort}" ${dir} NULLS LAST, "publishedAt" DESC`;
  const minViews = f.minViews ? ` WHERE coalesce(v."views",0) >= ${Number(f.minViews) | 0}` : "";
  // When sorting by publish date only the page needs metric lookups; otherwise every filtered row does (index-backed lookups).
  const paged = sort === "published" && !f.minViews;
  params.push(limit, offset);
  const lim = `LIMIT $${params.length - 1} OFFSET $${params.length}`;
  const sql = `
    WITH base AS (
      SELECT p.id, p.platform, a.handle, p.media_kind::text AS "mediaKind", p.media_product_type AS "productType", p.is_trial_reel AS "isTrialReel", p.reel_class::text AS "reelClass",
             p.profile_grid_visible AS "gridVisible", left(p.caption, 400) AS caption, p.title, p.permalink, p.published_at AS "publishedAt",
             p.thumbnail_url AS "thumbnailUrl", p.thumbnail_expires_at AS "thumbnailExpiresAt", p.duration_ms AS "durationMs",
             cp.name AS pillar, mc.master_code AS "masterCode"
      ${BASE_FROM} WHERE ${w}
      ${paged ? `ORDER BY p.published_at ${dir} NULLS LAST ${lim}` : ""}
    ), v AS (
      SELECT b.*, ${VALUE_COLS},
        vo.quality AS "viewsQuality", vo.at AS "viewsObservedAt", vo.source AS "viewsSource",
        vo.views AS "snapViews", vo.eng AS "snapEng", vo.shares AS "snapShares", vo.saves AS "snapSaves",
        (SELECT count(*)::int FROM metric_observations oc WHERE oc.publication_id = b.id) AS observations
      FROM base b
      ${snapshotJoinSql("b.id", "b.platform", "vo")}
    ), e AS (
      SELECT v.*,
        coalesce(v."interactions", CASE WHEN v."likes" IS NULL THEN NULL ELSE v."likes" + coalesce(v."comments",0) + coalesce(v."shares",0) + coalesce(v."saves",0) END) AS eng,
        extract(epoch FROM (coalesce(v."viewsObservedAt", now()) - v."publishedAt")) / 3600.0 AS "ageAtObs",
        extract(epoch FROM (now() - v."publishedAt")) / 3600.0 AS "ageHours"
      FROM v ${minViews}
    )
    SELECT e.*, e.eng AS "interactionsResolved",
      CASE WHEN e."snapViews" > 0 AND e."snapEng" IS NOT NULL THEN e."snapEng" / e."snapViews" * 100 END AS "engagementRate",
      CASE WHEN e."snapViews" > 0 AND e."snapShares" IS NOT NULL THEN e."snapShares" / e."snapViews" * 1000 END AS "sharesPer1k",
      CASE WHEN e."snapViews" > 0 AND e."snapSaves" IS NOT NULL THEN e."snapSaves" / e."snapViews" * 1000 END AS "savesPer1k",
      CASE WHEN e."snapViews" IS NOT NULL AND e."ageAtObs" > 0 THEN e."snapViews" / greatest(e."ageAtObs" / 24.0, 1) END AS "viewsPerDay"
    FROM e ORDER BY ${sortExpr} ${paged ? "" : lim}`;
  const rows = (await db().query(sql, params)).rows;
  const items: ContentItem[] = rows.map((r) => {
    const values: ContentItem["values"] = {};
    for (const m of METRICS) values[m.key] = r[m.key];
    values.interactions = r.interactionsResolved;
    return {
      id: r.id, platform: r.platform, handle: r.handle, mediaKind: r.mediaKind, productType: r.productType, isTrialReel: r.isTrialReel, reelClass: r.reelClass, gridVisible: r.gridVisible,
      caption: r.caption, title: r.title, permalink: r.permalink, publishedAt: r.publishedAt, thumbnailUrl: r.thumbnailUrl, thumbnailExpiresAt: r.thumbnailExpiresAt,
      durationMs: r.durationMs, pillar: r.pillar, masterCode: r.masterCode, values, engagementRate: r.engagementRate, sharesPer1k: r.sharesPer1k, savesPer1k: r.savesPer1k, viewsPerDay: r.viewsPerDay,
      ageHours: r.ageHours, viewsQuality: r.viewsQuality, viewsObservedAt: r.viewsObservedAt, viewsSource: r.viewsSource, observations: r.observations,
    };
  });
  return { items, total: minViews ? (paged ? total : Math.max(items.length + offset, total)) : total };
}

export async function pillars(): Promise<Array<{ id: string; name: string; posts: number }>> {
  return (await db().query(
    `SELECT cp.id, cp.name, count(p.id)::int AS posts FROM content_pillars cp LEFT JOIN master_contents mc ON mc.pillar_id = cp.id
     LEFT JOIN publications p ON p.master_content_id = mc.id WHERE cp.is_active GROUP BY cp.id ORDER BY cp.name`,
  )).rows;
}

/** Publications per day (display tz) for the calendar and publishing-frequency charts. */
export async function publishingByDay(o: { start: Date | null; end: Date; platform?: Platform | null }): Promise<Array<{ day: string; platform: Platform; regular: number; trial: number; unclassified: number; views: number | null }>> {
  const params: unknown[] = [o.end];
  let w = "a.is_owned AND p.published_at < $1";
  if (o.start) { params.push(o.start); w += ` AND p.published_at >= $${params.length}`; }
  if (o.platform) { params.push(o.platform); w += ` AND p.platform = $${params.length}::platform`; }
  params.push(process.env.DISPLAY_TIMEZONE || "America/New_York");
  return (await db().query(
    `SELECT to_char(p.published_at AT TIME ZONE $${params.length}, 'YYYY-MM-DD') AS day, p.platform::text AS platform,
            count(*) FILTER (WHERE ${isOriginalSql("p")})::int AS regular, count(*) FILTER (WHERE p.is_trial_reel)::int AS trial,
            count(*) FILTER (WHERE p.reel_class = 'unclassified')::int AS unclassified,
            sum(${latestValueSql("views")}) AS views
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id WHERE ${w}
     GROUP BY 1, 2 ORDER BY 1`,
    params,
  )).rows.map((r) => ({ ...r, views: r.views === null ? null : Number(r.views) }));
}
