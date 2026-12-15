import "server-only";
import { db } from "./db";

export type Platform = "instagram" | "tiktok" | "youtube";

/** Which stored metric answers "views / likes / …" on each platform. Missing = the platform's API doesn't provide it. */
export const METRIC_MAP: Record<Platform, Partial<Record<"views" | "likes" | "comments" | "shares" | "reach" | "saves" | "followers", string>>> = {
  instagram: { views: "views", likes: "likes", comments: "comments", shares: "shares", reach: "reach", saves: "saved", followers: "account_followers_count" },
  tiktok: { views: "views", likes: "likes", comments: "comments", shares: "shares", followers: "account_follower_count" },
  youtube: { views: "data_viewCount", likes: "data_likeCount", comments: "data_commentCount", followers: "data_subscriberCount" },
};

export interface Value { value: number; quality: string; source: string; observedAt: Date }

const LATEST = `
  SELECT o.value::float8 AS value, o.quality::text AS quality, o.source::text AS source, o.observed_at AS "observedAt"
  FROM metric_observations o
  WHERE o.quality <> 'rejected' AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)`;

export interface AccountCard {
  id: string; platform: Platform; handle: string; displayName: string | null;
  followers: Value | null; posts: number; trialReels: number; lastObservation: Date | null;
  integrations: Array<{ provider: string; status: string; lastSyncAt: Date | null; lastError: string | null }>;
}

export async function accountCards(): Promise<AccountCard[]> {
  const accts = (await db().query(
    `SELECT a.id, a.platform::text AS platform, a.handle, a.display_name AS "displayName",
       (SELECT count(*)::int FROM publications p WHERE p.social_account_id=a.id) AS posts,
       (SELECT count(*)::int FROM publications p WHERE p.social_account_id=a.id AND p.is_trial_reel) AS "trialReels",
       (SELECT max(observed_at) FROM metric_observations o WHERE o.social_account_id=a.id) AS "lastObservation",
       COALESCE((SELECT json_agg(json_build_object('provider', i.provider, 'status', i.status, 'lastSyncAt', i.last_sync_at, 'lastError', i.last_error) ORDER BY i.provider)
                 FROM platform_integrations i WHERE i.social_account_id=a.id), '[]') AS integrations
     FROM social_accounts a WHERE a.is_owned AND a.is_active ORDER BY a.platform`,
  )).rows;
  return Promise.all(accts.map(async (a) => {
    const metric = METRIC_MAP[a.platform as Platform].followers;
    const f = metric
      ? (await db().query(`${LATEST} AND o.social_account_id=$1 AND o.publication_id IS NULL AND o.metric_name=$2 ORDER BY o.observed_at DESC, o.id DESC LIMIT 1`, [a.id, metric])).rows[0]
      : undefined;
    return { ...a, followers: f ?? null, integrations: a.integrations.map((i: { lastSyncAt: string | null }) => ({ ...i, lastSyncAt: i.lastSyncAt ? new Date(i.lastSyncAt) : null })) };
  }));
}

export interface ContentRow {
  id: string; platform: Platform; handle: string; mediaKind: string; isTrialReel: boolean; caption: string | null; title: string | null;
  permalink: string | null; publishedAt: Date | null; thumbnailUrl: string | null; durationMs: number | null; metrics: Partial<Record<keyof (typeof METRIC_MAP)["instagram"], Value>>;
}

export async function contentRows(o: { platform?: Platform; trialOnly?: boolean; limit?: number; offset?: number }): Promise<{ rows: ContentRow[]; total: number }> {
  const where: string[] = ["a.is_owned"];
  const params: unknown[] = [];
  if (o.platform) { params.push(o.platform); where.push(`p.platform = $${params.length}::platform`); }
  if (o.trialOnly) where.push("p.is_trial_reel");
  const w = where.join(" AND ");
  const total = (await db().query(`SELECT count(*)::int AS n FROM publications p JOIN social_accounts a ON a.id=p.social_account_id WHERE ${w}`, params)).rows[0].n;
  params.push(Math.min(o.limit ?? 50, 200), o.offset ?? 0);
  const pubs = (await db().query(
    `SELECT p.id, p.platform::text AS platform, a.handle, p.media_kind::text AS "mediaKind", p.is_trial_reel AS "isTrialReel",
            left(p.caption, 160) AS caption, p.title, p.permalink, p.published_at AS "publishedAt",
            p.thumbnail_url AS "thumbnailUrl", p.duration_ms AS "durationMs"
     FROM publications p JOIN social_accounts a ON a.id=p.social_account_id WHERE ${w}
     ORDER BY p.published_at DESC NULLS LAST LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )).rows as ContentRow[];
  if (!pubs.length) return { rows: [], total };
  // Latest non-rejected, non-superseded value per (publication, metric).
  const latest = (await db().query(
    `SELECT DISTINCT ON (o.publication_id, o.metric_name) o.publication_id AS pid, o.metric_name AS metric,
            o.value::float8 AS value, o.quality::text AS quality, o.source::text AS source, o.observed_at AS "observedAt"
     FROM metric_observations o
     WHERE o.publication_id = ANY($1::uuid[]) AND o.quality <> 'rejected' AND o.breakdown = '{}'::jsonb
       AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)
       AND o.interval_start IS NULL
     ORDER BY o.publication_id, o.metric_name, o.observed_at DESC, o.id DESC`,
    [pubs.map((p) => p.id)],
  )).rows;
  const byPub = new Map<string, Map<string, Value>>();
  for (const r of latest) {
    if (!byPub.has(r.pid)) byPub.set(r.pid, new Map());
    byPub.get(r.pid)!.set(r.metric, { value: r.value, quality: r.quality, source: r.source, observedAt: r.observedAt });
  }
  for (const p of pubs) {
    const m = byPub.get(p.id);
    p.metrics = {};
    for (const [label, metric] of Object.entries(METRIC_MAP[p.platform])) {
      const v = metric ? m?.get(metric) : undefined;
      if (v) p.metrics[label as keyof ContentRow["metrics"]] = v;
    }
  }
  return { rows: pubs, total };
}

export interface IntegrationRow {
  id: string; platform: Platform; handle: string; provider: string; status: string; apiVersion: string | null;
  hasToken: boolean; accessExpiresAt: Date | null; refreshExpiresAt: Date | null; lastSyncAt: Date | null; lastError: string | null;
  consecutiveFailures: number; scopes: string[];
}

export async function integrations(): Promise<IntegrationRow[]> {
  return (await db().query(
    `SELECT i.id, a.platform::text AS platform, a.handle, i.provider::text AS provider, i.status::text AS status, i.api_version AS "apiVersion",
            i.access_token_enc IS NOT NULL AS "hasToken", i.access_expires_at AS "accessExpiresAt", i.refresh_expires_at AS "refreshExpiresAt",
            i.last_sync_at AS "lastSyncAt", i.last_error AS "lastError", i.consecutive_failures AS "consecutiveFailures",
            COALESCE((SELECT array_agg(scope ORDER BY scope) FROM integration_permissions p WHERE p.integration_id=i.id AND p.granted), '{}') AS scopes
     FROM platform_integrations i JOIN social_accounts a ON a.id=i.social_account_id ORDER BY a.platform, i.provider`,
  )).rows;
}

export async function quotaToday(): Promise<Array<{ provider: string; windowKind: string; windowStart: Date; used: number; limit: number }>> {
  return (await db().query(
    `SELECT DISTINCT ON (provider, window_kind) provider::text, window_kind AS "windowKind", window_start AS "windowStart",
            units_used AS used, units_limit AS "limit"
     FROM api_quota_ledger WHERE window_start > now() - interval '2 days' ORDER BY provider, window_kind, window_start DESC`,
  )).rows;
}

export async function openAlerts(): Promise<Array<{ id: string; severity: string; title: string; firedAt: Date }>> {
  return (await db().query(
    `SELECT id, severity::text, title, fired_at AS "firedAt" FROM alerts WHERE acknowledged_at IS NULL ORDER BY fired_at DESC LIMIT 10`,
  )).rows;
}

export async function dataQualityOpen(): Promise<number> {
  return (await db().query("SELECT count(*)::int AS n FROM data_quality_issues WHERE resolved_at IS NULL")).rows[0].n;
}

export interface JobStatus { job: string; lastAt: Date; ok: boolean; message: string; error: string | null; lastOkAt: Date | null }

/** Latest worker outcome per job (from system_logs written by scripts/scheduler.ts). */
export async function syncJobs(): Promise<JobStatus[]> {
  return (await db().query(
    `SELECT DISTINCT ON (context->>'job') context->>'job' AS job, created_at AS "lastAt", message <> 'job failed' AS ok, message,
            context->>'error' AS error,
            (SELECT max(created_at) FROM system_logs s2 WHERE s2.service='worker' AND s2.message='job done' AND s2.context->>'job' = s.context->>'job') AS "lastOkAt"
     FROM system_logs s WHERE service='worker' AND context ? 'job' AND created_at > now() - interval '14 days'
     ORDER BY context->>'job', created_at DESC`,
  )).rows;
}
