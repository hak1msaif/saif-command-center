import "server-only";
import { db } from "../db";
import type { Platform } from "../context";

export type ConnState = "synced" | "partial" | "awaiting_first_sync" | "stale" | "sync_failed" | "auth_expired" | "disconnected";
export const CONN_LABEL: Record<ConnState, string> = {
  synced: "Connected and synchronized", partial: "Partially synchronized", awaiting_first_sync: "Authorized, awaiting first sync", stale: "Stale data",
  sync_failed: "Synchronization failed", auth_expired: "Authorization expired", disconnected: "Disconnected",
};
export const CONN_TONE: Record<ConnState, "good" | "info" | "warn" | "bad" | "neutral"> = {
  synced: "good", partial: "warn", awaiting_first_sync: "info", stale: "warn", sync_failed: "bad", auth_expired: "bad", disconnected: "neutral",
};
const SEVERITY: ConnState[] = ["synced", "awaiting_first_sync", "partial", "stale", "disconnected", "sync_failed", "auth_expired"];

const PROVIDER_SOURCE: Record<string, string> = {
  instagram_login: "instagram_api", instagram_facebook_login: "instagram_api", tiktok_display: "tiktok_display_api",
  tiktok_business: "tiktok_business_api", youtube_data: "youtube_data_api", youtube_analytics: "youtube_analytics_api",
};
export const PROVIDER_LABEL: Record<string, string> = {
  instagram_login: "Instagram API (Instagram login)", instagram_facebook_login: "Instagram API (Facebook login)", tiktok_display: "TikTok Display API",
  tiktok_business: "TikTok Business API", youtube_data: "YouTube Data API", youtube_analytics: "YouTube Analytics API",
};
/** Worker jobs that sync each provider (scripts/scheduler.ts). */
export const PROVIDER_JOBS: Record<string, { jobs: string[] }> = {
  instagram_login: { jobs: ["instagram:hourly", "instagram:daily", "instagram:catalog"] },
  instagram_facebook_login: { jobs: ["instagram:hourly", "instagram:daily", "instagram:catalog"] },
  tiktok_display: { jobs: ["tiktok", "tiktok:catalog"] },
  youtube_data: { jobs: ["youtube"] },
  youtube_analytics: { jobs: ["youtube"] },
};
/** Scheduled cadence of each worker job in hours (scripts/scheduler.ts); anything not listed runs daily. */
export const JOB_CADENCE_H: Record<string, number> = { "instagram:hourly": 1, thumbnails: 1, quality: 1, tiktok: 6, youtube: 6 };
export const cadenceOf = (job: string) => JOB_CADENCE_H[job] ?? 24;
/** A job's data counts as stale once its last successful run is older than its cadence plus half a cadence of grace (at least 30 min). */
export const staleAfterH = (job: string) => cadenceOf(job) + Math.max(0.5, cadenceOf(job) / 2);

/** outcome: success = every item collected; partial = the run finished but some items failed (context.failures/errors). */
export interface JobStatus { job: string; lastAt: Date; outcome: "success" | "partial" | "failed" | "skipped" | "other"; error: string | null; reason: string | null;
  failures: number; errors: string[]; lastOkAt: Date | null; requestedAt: Date | null }

export async function jobStatuses(): Promise<JobStatus[]> {
  return (await db().query(
    `SELECT DISTINCT ON (context->>'job') context->>'job' AS job, created_at AS "lastAt",
            CASE message WHEN 'job done' THEN (CASE WHEN context->>'outcome' = 'partial' THEN 'partial' ELSE 'success' END)
                         WHEN 'job failed' THEN 'failed' WHEN 'job skipped' THEN 'skipped' ELSE 'other' END AS outcome,
            context->>'error' AS error, context->>'reason' AS reason,
            CASE WHEN context->>'failures' ~ '^[0-9]+$' THEN (context->>'failures')::int ELSE 0 END AS failures,
            CASE WHEN jsonb_typeof(context->'errors') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(context->'errors')) ELSE '{}'::text[] END AS errors,
            (SELECT max(created_at) FROM system_logs s2 WHERE s2.service = 'worker' AND s2.message = 'job done' AND s2.context->>'job' = s.context->>'job') AS "lastOkAt",
            (SELECT max(created_at) FROM system_logs s3 WHERE s3.service = 'web' AND s3.message = 'sync requested' AND s3.context->>'job' = s.context->>'job') AS "requestedAt"
     FROM system_logs s WHERE service = 'worker' AND context ? 'job' AND message IN ('job done','job failed','job skipped')
     ORDER BY context->>'job', created_at DESC`,
  )).rows;
}

export type JobHealth = "success" | "partial" | "stale" | "failed" | "skipped";
export const JOB_HEALTH_LABEL: Record<JobHealth, string> = { success: "Successful", partial: "Partial", stale: "Stale", failed: "Failed", skipped: "Skipped" };
export const JOB_HEALTH_TONE: Record<JobHealth, "good" | "warn" | "bad" | "neutral"> = { success: "good", partial: "warn", stale: "warn", failed: "bad", skipped: "neutral" };

/** One worker job's health: its latest outcome, unless its last success is older than cadence + grace (stale). */
export function jobHealth(j: JobStatus, now = Date.now()): JobHealth {
  if (j.outcome === "failed") return "failed";
  if (j.outcome === "skipped") return "skipped";
  const ageH = j.lastOkAt ? (now - new Date(j.lastOkAt).getTime()) / 3_600_000 : Infinity;
  if (ageH > staleAfterH(j.job)) return "stale";
  return j.outcome === "partial" ? "partial" : "success";
}

export interface ProviderHealth {
  id: string; provider: string; providerLabel: string; status: string; apiVersion: string | null; hasToken: boolean;
  accessExpiresAt: Date | null; refreshExpiresAt: Date | null; lastSyncAt: Date | null; lastError: string | null; consecutiveFailures: number;
  scopes: string[]; records: number; publicationsSeen: number; lastRecordAt: Date | null; state: ConnState; reason: string; jobs: JobStatus[];
}

export interface AccountConnection {
  accountId: string; platform: Platform; handle: string; displayName: string | null; profileUrl: string | null; state: ConnState; reason: string;
  lastSuccess: Date | null; records: number; posts: number; providers: ProviderHealth[]; importedRecords: number; lastImportAt: Date | null;
}

function classify(p: Omit<ProviderHealth, "state" | "reason">, now: number): { state: ConnState; reason: string } {
  const failedJob = p.jobs.find((j) => j.outcome === "failed");
  if (p.status === "expired" || (p.refreshExpiresAt && new Date(p.refreshExpiresAt).getTime() < now))
    return { state: "auth_expired", reason: "The platform sign-in has expired. Reconnect to resume syncing." };
  if (p.status === "revoked") return { state: "disconnected", reason: "Access was revoked on the platform." };
  if (p.status === "not_configured") return { state: "disconnected", reason: "Not connected yet." };
  if (failedJob) return { state: "sync_failed", reason: `${failedJob.job} failed ${ago(failedJob.lastAt, now)}: ${failedJob.error ?? "no error detail recorded"}` };
  if (p.status === "degraded" || p.status === "error")
    return { state: "sync_failed", reason: p.lastError ?? "The last sync reported an error." };
  if (!p.lastSyncAt) return { state: "awaiting_first_sync", reason: "Signed in. The worker picks up new sign-ins within minutes." };
  if (p.records === 0) return { state: "sync_failed", reason: "The sync job finished but no records were imported from this API." };
  // Stale: any of this provider's jobs has gone longer than its cadence (plus grace) without a successful run.
  const stale = p.jobs.map((j) => ({ j, ageH: j.lastOkAt ? (now - new Date(j.lastOkAt).getTime()) / 3_600_000 : Infinity }))
    .filter((x) => x.ageH > staleAfterH(x.j.job)).sort((a, b) => b.ageH - a.ageH)[0];
  if (stale) return { state: "stale", reason: stale.ageH === Infinity ? `${stale.j.job} has never completed successfully.`
    : `${stale.j.job} last succeeded ${Math.round(stale.ageH)} h ago; it runs every ${cadenceText(stale.j.job)}.` };
  const partial = p.jobs.find((j) => j.outcome === "partial");
  if (partial) return { state: "partial", reason: `${partial.job} finished ${ago(partial.lastAt, now)} but ${partial.failures || "some"} item${partial.failures === 1 ? "" : "s"} failed${partial.errors[0] ? `: ${partial.errors[0]}` : "."}` };
  return { state: "synced", reason: "Every item in the latest runs was collected." };
}

export const cadenceText = (job: string) => { const h = cadenceOf(job); return h === 1 ? "hour" : h === 24 ? "day" : `${h} hours`; };
function ago(d: Date, now: number) {
  const m = Math.round((now - new Date(d).getTime()) / 60_000);
  return m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}

export async function accountConnections(now = Date.now()): Promise<AccountConnection[]> {
  const [rows, jobs, imports] = await Promise.all([
    db().query(
      `SELECT a.id AS "accountId", a.platform::text AS platform, a.handle, a.display_name AS "displayName", a.profile_url AS "profileUrl",
              (SELECT count(*)::int FROM publications p WHERE p.social_account_id = a.id) AS posts,
              i.id, i.provider::text AS provider, i.status::text AS status, i.api_version AS "apiVersion", i.access_token_enc IS NOT NULL AS "hasToken",
              i.access_expires_at AS "accessExpiresAt", i.refresh_expires_at AS "refreshExpiresAt", i.last_sync_at AS "lastSyncAt", i.last_error AS "lastError",
              i.consecutive_failures AS "consecutiveFailures",
              COALESCE((SELECT array_agg(scope ORDER BY scope) FROM integration_permissions ip WHERE ip.integration_id = i.id AND ip.granted), '{}') AS scopes
       FROM social_accounts a LEFT JOIN platform_integrations i ON i.social_account_id = a.id
       WHERE a.is_owned ORDER BY array_position(ARRAY['instagram','tiktok','youtube']::platform[], a.platform), i.provider`,
    ),
    jobStatuses(),
    db().query(
      `SELECT social_account_id AS id, source::text AS source, count(*)::int AS n, max(observed_at) AS last, count(DISTINCT publication_id)::int AS pubs
       FROM metric_observations GROUP BY 1, 2`,
    ),
  ]);
  const counts = new Map<string, { n: number; last: Date; pubs: number }>();
  for (const r of imports.rows) counts.set(`${r.id}|${r.source}`, r);
  const byAcct = new Map<string, AccountConnection>();
  for (const r of rows.rows) {
    let acct = byAcct.get(r.accountId);
    if (!acct) {
      let imported = 0; let lastImport: Date | undefined;
      for (const s of ["buzzfy", "vidiq", "native_export", "manual_entry", "screenshot_manual"]) {
        const c = counts.get(`${r.accountId}|${s}`);
        if (c) { imported += c.n; if (!lastImport || c.last > lastImport) lastImport = c.last; }
      }
      acct = { accountId: r.accountId, platform: r.platform, handle: r.handle, displayName: r.displayName, profileUrl: r.profileUrl, state: "disconnected",
        reason: "No API connection.", lastSuccess: null, records: 0, posts: r.posts, providers: [], importedRecords: imported, lastImportAt: lastImport ?? null };
      byAcct.set(r.accountId, acct);
    }
    if (!r.id) continue;
    const c = counts.get(`${r.accountId}|${PROVIDER_SOURCE[r.provider]}`);
    const cfg = PROVIDER_JOBS[r.provider];
    const pjobs = jobs.filter((j) => cfg?.jobs.includes(j.job));
    const base = { ...r, providerLabel: PROVIDER_LABEL[r.provider] ?? r.provider, records: c?.n ?? 0, publicationsSeen: c?.pubs ?? 0, lastRecordAt: c?.last ?? null, jobs: pjobs };
    const cls = classify(base, now);
    acct.providers.push({ ...base, ...cls });
  }
  for (const a of byAcct.values()) {
    if (!a.providers.length) continue;
    const worst = a.providers.reduce((w, p) => (SEVERITY.indexOf(p.state) > SEVERITY.indexOf(w.state) ? p : w));
    a.state = worst.state; a.reason = worst.reason;
    a.records = a.providers.reduce((s, p) => s + p.records, 0);
    const succ = a.providers.map((p) => p.lastSyncAt).filter(Boolean) as Date[];
    a.lastSuccess = succ.length ? new Date(Math.max(...succ.map((d) => new Date(d).getTime()))) : null;
  }
  return [...byAcct.values()];
}

/** Newest successful data collection across all jobs (for the top bar). */
export async function lastSuccessfulSync(): Promise<Date | null> {
  return (await db().query("SELECT max(last_sync_at) AS t FROM platform_integrations")).rows[0].t;
}

export async function quotaWindows(): Promise<Array<{ provider: string; windowKind: string; windowStart: Date; used: number; limit: number }>> {
  return (await db().query(
    `SELECT DISTINCT ON (provider, window_kind) provider::text, window_kind AS "windowKind", window_start AS "windowStart", units_used AS used, units_limit AS "limit"
     FROM api_quota_ledger WHERE window_start > now() - interval '2 days' ORDER BY provider, window_kind, window_start DESC`,
  )).rows;
}
