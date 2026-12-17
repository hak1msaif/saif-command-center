import "server-only";
import { isOriginalSql } from "../../../src/trials/classification";
import { db } from "../db";
import type { Platform } from "../context";
import { contentLibrary, type ContentItem } from "./content";
import { valueAtSql } from "./metrics";

export interface ObsRow { metric: string; value: number; observedAt: Date; quality: string; source: string; kind: string; intervalStart: Date | null; intervalEnd: Date | null; breakdown: Record<string, string> }

export interface VideoDetail {
  item: ContentItem; platformMediaId: string; fullCaption: string | null; accountId: string; masterContentId: string | null;
  concept: string | null; firstSeenAt: Date; observations: ObsRow[];
  variations: Array<{ experiment: string; code: string; variable: string; hypothesis: string | null; status: string; publicationId: string | null }>;
  related: Array<{ id: string; platform: Platform; title: string | null; caption: string | null; publishedAt: Date | null; isTrialReel: boolean; thumbnailUrl: string | null; permalink: string | null }>;
  hooks: Array<{ label: string; spoken: string | null; onScreen: string | null }>;
}

export async function videoDetail(id: string): Promise<VideoDetail | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const { items } = await contentLibrary({ ids: [id], limit: 1 });
  const item = items[0];
  if (!item) return null;
  const meta = (await db().query(
    `SELECT p.platform_media_id AS "platformMediaId", p.caption AS "fullCaption", p.social_account_id AS "accountId", p.master_content_id AS "masterContentId",
            mc.concept_summary AS concept, p.first_seen_at AS "firstSeenAt"
     FROM publications p LEFT JOIN master_contents mc ON mc.id = p.master_content_id WHERE p.id = $1`, [id],
  )).rows[0];
  const [obs, variations, related, hooks] = await Promise.all([
    db().query(
      `SELECT o.metric_name AS metric, o.value::float8 AS value, o.observed_at AS "observedAt", o.quality::text AS quality, o.source::text AS source, o.kind::text AS kind,
              o.interval_start AS "intervalStart", o.interval_end AS "intervalEnd", o.breakdown
       FROM metric_observations o
       WHERE o.publication_id = $1 AND o.quality <> 'rejected' AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)
       ORDER BY o.observed_at, o.id`, [id],
    ),
    db().query(
      `SELECT e.experiment_code AS experiment, v.variation_code AS code, e.tested_variable AS variable, e.hypothesis, v.performance_status AS status, v.publication_id AS "publicationId"
       FROM trial_variations v JOIN trial_experiments e ON e.id = v.experiment_id
       WHERE e.master_content_id = $2 OR v.publication_id = $1 ORDER BY e.experiment_code, v.variation_code`, [id, meta.masterContentId],
    ),
    meta.masterContentId ? db().query(
      `SELECT id, platform::text AS platform, title, left(caption, 200) AS caption, published_at AS "publishedAt", is_trial_reel AS "isTrialReel", thumbnail_url AS "thumbnailUrl", permalink
       FROM publications WHERE master_content_id = $1 AND id <> $2 ORDER BY published_at`, [meta.masterContentId, id],
    ) : Promise.resolve({ rows: [] }),
    meta.masterContentId ? db().query(
      `SELECT variant_label AS label, spoken_text AS spoken, on_screen_text AS "onScreen" FROM hooks WHERE master_content_id = $1 ORDER BY variant_label`, [meta.masterContentId],
    ) : Promise.resolve({ rows: [] }),
  ]);
  return { item, ...meta, observations: obs.rows, variations: variations.rows, related: related.rows, hooks: hooks.rows };
}

export interface PeerStats { n: number; medianViews: number | null; medianEngRate: number | null; medianSharesPer1k: number | null; medianSavesPer1k: number | null; medianAvgWatchMs: number | null;
  viewsPercentile: number | null; ageFrom: number; ageTo: number }

/**
 * Peers: same platform and same Trial/regular type whose latest views observation was taken at a similar post age (±30%),
 * so lifetime numbers are compared at roughly equal time since publication.
 */
export async function peerStats(item: ContentItem): Promise<PeerStats | null> {
  if (!item.viewsObservedAt || !item.publishedAt || item.values.views === null || item.values.views === undefined) return null;
  const age = (new Date(item.viewsObservedAt).getTime() - new Date(item.publishedAt).getTime()) / 3_600_000;
  const ageFrom = age * 0.7, ageTo = age * 1.3 + 1;
  const r = (await db().query(
    `WITH lv AS (
       SELECT p.id, p.platform, vr.views, vr.at, vr.source
       FROM publications p
       JOIN LATERAL (SELECT o.value::float8 AS views, o.observed_at AS at, o.source FROM metric_observations o
          WHERE o.publication_id = p.id AND o.metric_name = (CASE p.platform::text WHEN 'youtube' THEN 'data_viewCount' ELSE 'views' END)
            AND o.interval_start IS NULL AND o.quality <> 'rejected' AND o.breakdown = '{}'::jsonb
            AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)
            AND extract(epoch FROM o.observed_at - p.published_at) / 3600 BETWEEN $3 AND $4
          ORDER BY o.observed_at DESC LIMIT 1) vr ON true
       -- Instagram Reels: classified Reels only against classified Reels of the same kind; an unclassified Reel against every Reel.
       WHERE p.platform = $1::platform AND p.id <> $5
         AND CASE $2::text WHEN 'any' THEN p.media_kind = 'reel' WHEN 'trial' THEN p.is_trial_reel ELSE ${isOriginalSql("p")} END),
     peers AS (
       -- every peer value comes from the same collection run as its age-matched views figure
       SELECT lv.id, lv.views,
         coalesce(${valueAtSql("interactions", "lv.id", "lv.platform", "lv.at", "lv.source")},
                  ${valueAtSql("likes", "lv.id", "lv.platform", "lv.at", "lv.source")} + coalesce(${valueAtSql("comments", "lv.id", "lv.platform", "lv.at", "lv.source")}, 0)) AS inter,
         ${valueAtSql("shares", "lv.id", "lv.platform", "lv.at", "lv.source")} AS shares,
         ${valueAtSql("saves", "lv.id", "lv.platform", "lv.at", "lv.source")} AS saves,
         ${valueAtSql("avgWatchMs", "lv.id", "lv.platform", "lv.at", "lv.source")} AS avgwatch
       FROM lv WHERE lv.views > 0)
     SELECT count(*)::int AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY views)::float8 AS "medianViews",
       percentile_cont(0.5) WITHIN GROUP (ORDER BY inter / views * 100)::float8 AS "medianEngRate",
       percentile_cont(0.5) WITHIN GROUP (ORDER BY shares / views * 1000)::float8 AS "medianSharesPer1k",
       percentile_cont(0.5) WITHIN GROUP (ORDER BY saves / views * 1000)::float8 AS "medianSavesPer1k",
       percentile_cont(0.5) WITHIN GROUP (ORDER BY avgwatch)::float8 AS "medianAvgWatchMs",
       (count(*) FILTER (WHERE views < $6)::float8 / nullif(count(*), 0) * 100) AS "viewsPercentile"
     FROM peers`,
    [item.platform, item.reelClass === "unclassified" ? "any" : item.isTrialReel ? "trial" : "original", ageFrom, ageTo, item.id, item.values.views],
  )).rows[0];
  return { ...r, ageFrom, ageTo };
}
