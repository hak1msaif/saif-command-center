/**
 * Data-quality detector. Read-only over observations; it only writes data_quality_issues (deduplicated).
 *   counter_decreased  a cumulative counter went down between consecutive observations from the same source
 *                      (provider correction, deleted engagement, or a bad reading; never treated as negative growth)
 *   stale              an active integration hasn't synced within 3x its cadence
 *   never_synced       tokens stored but no successful sync after 1 h
 *   missing_thumbnail  publications without a thumbnail URL (per platform count, one rolling issue)
 */
import type pg from "pg";

export interface DetectSummary { counterDecreased: number; stale: number; neverSynced: number; missingThumbnails: number; autoResolved: number }

const CADENCE_H: Record<string, number> = { instagram_facebook_login: 1, instagram_login: 1, tiktok_display: 6, youtube_data: 6, youtube_analytics: 6 };

export async function detectDataQuality(db: pg.ClientBase, now = new Date()): Promise<DetectSummary> {
  // 1. Counter decreases (new ones only: dedupe on observation_id).
  const dec = await db.query(
    `WITH seq AS (
       SELECT o.id, o.publication_id, o.metric_name, o.source, o.value, o.observed_at,
              lag(o.value) OVER w AS prev_value, lag(o.id) OVER w AS prev_id, lag(o.observed_at) OVER w AS prev_at
       FROM metric_observations o
       WHERE o.kind = 'cumulative' AND o.publication_id IS NOT NULL AND o.quality <> 'rejected'
         AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)
       WINDOW w AS (PARTITION BY o.publication_id, o.metric_name, o.source, o.breakdown ORDER BY o.observed_at, o.id)
     )
     INSERT INTO data_quality_issues (kind, severity, publication_id, observation_id, detail, detected_at)
     SELECT 'counter_decreased', 'notice', s.publication_id, s.id,
            jsonb_build_object('metric', s.metric_name, 'source', s.source, 'previous', s.prev_value, 'current', s.value,
                               'previous_observation_id', s.prev_id, 'previous_at', s.prev_at, 'at', s.observed_at), $1
     FROM seq s
     WHERE s.prev_value IS NOT NULL AND s.value < s.prev_value
       AND NOT EXISTS (SELECT 1 FROM data_quality_issues d WHERE d.kind='counter_decreased' AND d.observation_id = s.id)`,
    [now],
  );

  // 2/3. Integration health (one open issue per integration+kind; auto-resolved when healthy again).
  let stale = 0;
  let neverSynced = 0;
  const ints = (await db.query(
    `SELECT i.id, i.provider::text, i.status::text, i.last_sync_at, i.updated_at, i.access_token_enc IS NOT NULL AS has_token, a.platform::text, a.handle
     FROM platform_integrations i JOIN social_accounts a ON a.id=i.social_account_id WHERE i.status IN ('active','degraded')`,
  )).rows;
  const openFor = async (kind: string, integrationId: string) =>
    (await db.query("SELECT id FROM data_quality_issues WHERE kind=$1 AND resolved_at IS NULL AND detail->>'integration_id'=$2", [kind, integrationId])).rows[0]?.id as string | undefined;
  let autoResolved = 0;
  for (const i of ints) {
    const cadence = CADENCE_H[i.provider] ?? 24;
    const isStale = i.last_sync_at && now.getTime() - new Date(i.last_sync_at).getTime() > 3 * cadence * 3_600_000;
    const isNever = !i.last_sync_at && i.has_token && now.getTime() - new Date(i.updated_at).getTime() > 3_600_000;
    for (const [kind, bad] of [["stale", isStale], ["never_synced", isNever]] as const) {
      const open = await openFor(kind, i.id);
      if (bad && !open) {
        await db.query(
          "INSERT INTO data_quality_issues (kind, severity, detail, detected_at) VALUES ($1,'warning',$2,$3)",
          [kind, JSON.stringify({ integration_id: i.id, provider: i.provider, platform: i.platform, handle: i.handle, last_sync_at: i.last_sync_at, cadence_hours: cadence }), now],
        );
        if (kind === "stale") stale++;
        else neverSynced++;
      } else if (!bad && open) {
        await db.query("UPDATE data_quality_issues SET resolved_at=$2, resolution='auto: integration healthy again' WHERE id=$1", [open, now]);
        autoResolved++;
      }
    }
  }

  // 4. Missing thumbnails: one rolling issue per platform with the current count.
  let missingThumbnails = 0;
  const thumbs = (await db.query("SELECT platform::text, count(*)::int AS n FROM publications WHERE thumbnail_url IS NULL AND deleted_on_platform_at IS NULL GROUP BY 1")).rows;
  const platforms = ["instagram", "tiktok", "youtube"];
  for (const p of platforms) {
    const n = thumbs.find((t) => t.platform === p)?.n ?? 0;
    const open = (await db.query("SELECT id FROM data_quality_issues WHERE kind='missing_thumbnail' AND resolved_at IS NULL AND detail->>'platform'=$1", [p])).rows[0]?.id;
    if (n > 0) {
      missingThumbnails += n;
      if (open) await db.query("UPDATE data_quality_issues SET detail = detail || jsonb_build_object('count', $2::int, 'checked_at', $3::timestamptz) WHERE id=$1", [open, n, now]);
      else await db.query("INSERT INTO data_quality_issues (kind, severity, detail, detected_at) VALUES ('missing_thumbnail','info',$1,$2)", [JSON.stringify({ platform: p, count: n }), now]);
    } else if (open) {
      await db.query("UPDATE data_quality_issues SET resolved_at=$2, resolution='auto: all thumbnails present' WHERE id=$1", [open, now]);
      autoResolved++;
    }
  }
  return { counterDecreased: dec.rowCount ?? 0, stale, neverSynced, missingThumbnails, autoResolved };
}
