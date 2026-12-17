/**
 * Long-running sync worker (the "worker" service in deploy/compose.prod.yml).
 * Jobs run one at a time on fixed cadences; a Postgres advisory lock prevents two workers running the same job.
 * Each run is recorded in system_logs (summaries only, never tokens). Platform syncs only READ; the publishing job posts only owner-approved, hash-bound posts.
 *
 *   instagram  hourly: newest 50 media, insights for newest 25   | daily: newest 200, insights for 100
 *              daily catalog: every post (thumbnail URL refresh + like/comment counts), ~1 call per 50 posts
 *   tiktok     every 6 h (once signed in)
 *   youtube    every 6 h (once signed in); daily Analytics for every upload
 *   youtube:retention every 6 h; retention curves (first 7 days, first 28 days, lifetime), max 60 calls
 *   competitors daily: public numbers of the accounts Hakim chose (Instagram Business Discovery, YouTube Data API)
 *   studio     outbox every 2 min, polling fallback every 15 min; only when STUDIO_BASE_URL + STUDIO_OUTBOUND_SECRET are set
 *   storage    every 5 min: read finished footage uploads back from the bucket and check their SHA-256; daily: cancel uploads
 *              left unfinished for 7 days and delete database backup copies older than 30 days (only when SPACES_KEY is set)
 *   publishing every minute: posts the owner approved (exact version), Instagram / TikTok / YouTube; stops when paused
 *   cycle      every 5 min: starts the daily production cycle at the owner's start time (New York) and moves it forward
 *              (research -> plan -> briefs -> script drafts waiting in the Decision Center); it never publishes
 *   agents     own loop every 5 s while tasks are queued, one lane per provider so Claude, ChatGPT and Grok answer in parallel
 *              (src/agents/runner.ts); results wait for the owner, nothing is published
 */
import pg from "pg";
import { describe } from "../src/connectors/http.ts";
import { InstagramClient } from "../src/connectors/instagram.ts";
import { syncInstagram } from "../src/connectors/instagramSync.ts";
import { TikTokClient, refreshTikTokToken } from "../src/connectors/tiktok.ts";
import { syncTikTok } from "../src/connectors/tiktokSync.ts";
import { freshAccessToken } from "../src/connectors/tokens.ts";
import { YouTubeClient, refreshGoogleToken } from "../src/connectors/youtube.ts";
import { syncYouTube } from "../src/connectors/youtubeSync.ts";
import { syncRetention } from "../src/connectors/youtubeRetention.ts";
import { syncCompetitors } from "../src/competitors/tracking.ts";
import { loadKey } from "../src/security/crypto.ts";
import { detectDataQuality } from "../src/quality/detect.ts";
import { cacheThumbnails } from "../src/media/thumbnails.ts";
import { studioFromEnv } from "../src/studio/client.ts";
import { drainOutbox, reconcileJobs } from "../src/studio/outbox.ts";
import { StorageClient, storageFromEnv } from "../src/storage/s3.ts";
import { storageHousekeeping, verifyUploads } from "../src/storage/uploads.ts";
import { runDailyCycle } from "../src/cycle/daily.ts";
import { platformDeps } from "../src/publishing/deps.ts";
import { runPublishing } from "../src/publishing/queue.ts";
import { runMatching } from "../src/matching/job.ts";
import { runNotifications } from "../src/notify/center.ts";
import { agentHousekeeping, hasAgentWork, readyProviders, runAgentTasks } from "../src/agents/runner.ts";
import { AnthropicProvider } from "../src/agents/providers/anthropic.ts";
import { OpenAICompatibleProvider } from "../src/agents/providers/openai.ts";
import type { AgentProvider } from "../src/agents/provider.ts";

const env = process.env;
if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required");
// Connections: the sync loop uses one, the agent loop one for bookkeeping plus one per provider lane (at most 4).
const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 8 });
const SITE = env.PUBLIC_BASE_URL || "https://app.closingsaif.com";

interface Job { name: string; everyMin: number; lockId: number; provider?: string; run: (db: pg.PoolClient, now: Date) => Promise<unknown> | null }

async function log(level: "info" | "warn" | "error", message: string, context: unknown) {
  console.log(JSON.stringify({ at: new Date().toISOString(), level, message, context }));
  await pool.query("INSERT INTO system_logs (service, level, message, context) VALUES ('worker',$1,$2,$3)", [level, message, JSON.stringify(context ?? {})]).catch(() => {});
}

async function connected(db: pg.PoolClient, provider: string): Promise<string[]> {
  return (await db.query(
    "SELECT i.id FROM platform_integrations i JOIN social_accounts a ON a.id=i.social_account_id WHERE i.provider=$1 AND a.is_owned AND i.access_token_enc IS NOT NULL AND i.status <> 'expired'",
    [provider],
  )).rows.map((r) => r.id);
}

const key = () => loadKey(env.TOKEN_ENCRYPTION_KEY);
const keyId = env.TOKEN_ENCRYPTION_KEY_ID || "k1";

const instagram = (mediaLimit: number, insightsLimit: number, skipAccountTotals = false, accountDays = 1) => (db: pg.PoolClient, now: Date) => {
  if (!env.INSTAGRAM_ACCESS_TOKEN) return null;
  const client = new InstagramClient({
    token: env.INSTAGRAM_ACCESS_TOKEN, igUserId: env.INSTAGRAM_USER_ID || "17841404198468552",
    appId: env.META_APP_ID || undefined, appSecret: env.META_APP_SECRET || undefined,
  });
  return syncInstagram(db, client, { mediaLimit, insightsLimit, now, allowTokenRefresh: false, skipAccountTotals, accountDays }).then((s) => ({ ...s, token: { valid: s.token.valid, neverExpires: s.token.neverExpires } }));
};

const tiktok = (videoLimit: number) => async (db: pg.PoolClient, now: Date) => {
  const ids = await connected(db, "tiktok_display");
  const cfg = { clientKey: env.TIKTOK_CLIENT_KEY ?? "", clientSecret: env.TIKTOK_CLIENT_SECRET ?? "", redirectUri: `${SITE}/api/auth/tiktok/callback` };
  const out = [];
  for (const id of ids) {
    const t = await freshAccessToken(db, id, key(), keyId, (rt) => refreshTikTokToken(cfg, rt), now);
    out.push(await syncTikTok(db, new TikTokClient(t.accessToken), { videoLimit, now }));
  }
  return ids.length ? out : "not connected";
};

const youtube = (videoLimit: number, analyticsLimit: number) => async (db: pg.PoolClient, now: Date) => {
  const ids = await connected(db, "youtube_data");
  const cfg = { clientId: env.GOOGLE_OAUTH_CLIENT_ID ?? "", clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? "", redirectUri: `${SITE}/api/auth/google/callback` };
  const out = [];
  for (const id of ids) {
    const t = await freshAccessToken(db, id, key(), keyId, (rt) => refreshGoogleToken(cfg, rt), now);
    out.push(await syncYouTube(db, new YouTubeClient(t.accessToken), { videoLimit, analyticsLimit, analyticsDays: 0, fullHistory: true, now }));
  }
  return ids.length ? out : "not connected";
};

/** Retention curves (launch week, first 28 days, lifetime) for the owner's uploads; at most 60 Analytics calls per run. */
const youtubeRetention = async (db: pg.PoolClient, now: Date) => {
  const ids = await connected(db, "youtube_data");
  const cfg = { clientId: env.GOOGLE_OAUTH_CLIENT_ID ?? "", clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? "", redirectUri: `${SITE}/api/auth/google/callback` };
  const out = [];
  for (const id of ids) {
    const t = await freshAccessToken(db, id, key(), keyId, (rt) => refreshGoogleToken(cfg, rt), now);
    out.push(await syncRetention(db, new YouTubeClient(t.accessToken), { now, limit: 60 }));
  }
  return ids.length ? out : "not connected";
};

/** Competitors Hakim added: Instagram through Business Discovery on the owner's token, YouTube with the owner's Google token. */
const competitors = async (db: pg.PoolClient, now: Date) => {
  const n = (await db.query("SELECT count(*)::int AS n FROM competitor_profiles WHERE is_active")).rows[0].n as number;
  if (!n) return "not connected";
  const ig = env.INSTAGRAM_ACCESS_TOKEN ? new InstagramClient({
    token: env.INSTAGRAM_ACCESS_TOKEN, igUserId: env.INSTAGRAM_USER_ID || "17841404198468552",
    appId: env.META_APP_ID || undefined, appSecret: env.META_APP_SECRET || undefined,
  }) : null;
  const ytId = (await connected(db, "youtube_data"))[0];
  let yt: YouTubeClient | null = null;
  if (ytId) {
    const cfg = { clientId: env.GOOGLE_OAUTH_CLIENT_ID ?? "", clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? "", redirectUri: `${SITE}/api/auth/google/callback` };
    yt = new YouTubeClient((await freshAccessToken(db, ytId, key(), keyId, (rt) => refreshGoogleToken(cfg, rt), now)).accessToken);
  }
  return syncCompetitors(db, { ig, yt, now, mediaLimit: 25 });
};

/** Item-level failures inside a job result (IG insight failures, YouTube analytics failures, account totals errors, …). */
export function failuresOf(x: unknown, acc: string[] = []): string[] {
  if (Array.isArray(x)) { for (const v of x) failuresOf(v, acc); return acc; }
  if (x && typeof x === "object") {
    for (const [k, v] of Object.entries(x)) {
      if ((k === "failures" || k === "analyticsFailures" || k === "thumbnailFailures") && Array.isArray(v)) acc.push(...v.map(String));
      else if (k === "error" && typeof v === "string") acc.push(v);
      else if (typeof v === "object") failuresOf(v, acc);
    }
  }
  return acc;
}

// Model providers the worker can call, one per key that is set. A task for a provider without a key is blocked with
// "Not connected" rather than pretending to run.
const providers: Partial<Record<AgentProvider["name"], AgentProvider>> = {
  ...(env.ANTHROPIC_API_KEY ? { anthropic: new AnthropicProvider(env.ANTHROPIC_API_KEY) } : {}),
  ...(env.OPENAI_API_KEY ? { openai: new OpenAICompatibleProvider("openai", env.OPENAI_API_KEY) } : {}),
  ...(env.XAI_API_KEY ? { xai: new OpenAICompatibleProvider("xai", env.XAI_API_KEY) } : {}),
};
const monthlyCapUsd = Number(env.AI_MONTHLY_CAP_USD) || 25;

const JOBS: Job[] = [
  { name: "instagram:hourly", everyMin: 60, lockId: 7101, run: instagram(50, 25) },
  // Daily deep pass: newest 200 with insights + per-UTC-day account totals (and follower/non-follower splits) for 30 days.
  { name: "instagram:daily", everyMin: 24 * 60, lockId: 7102, run: instagram(200, 100, false, 30) },
  // Full catalog: refreshes thumbnail URLs (Instagram CDN links expire), permalinks and like/comment counts for every post.
  { name: "instagram:catalog", everyMin: 24 * 60, lockId: 7103, run: instagram(5000, 0, true) },
  { name: "tiktok", everyMin: 6 * 60, lockId: 7201, provider: "tiktok_display", run: tiktok(50) },
  // Full backfill/refresh of every video the Display API lists (public counters + fresh cover URLs, which expire in 6 h).
  { name: "tiktok:catalog", everyMin: 24 * 60, lockId: 7202, provider: "tiktok_display", run: tiktok(5000) },
  // Every upload + daily Analytics for every video, incremental (final days already stored are not re-fetched).
  { name: "youtube", everyMin: 6 * 60, lockId: 7301, provider: "youtube_data", run: youtube(1000, 1000) },
  // Audience retention curves per video (one Analytics call per video and window; free). Video intelligence foundation.
  { name: "youtube:retention", everyMin: 6 * 60, lockId: 7302, provider: "youtube_data", run: youtubeRetention },
  // Public numbers of the competitors Hakim chose; skipped while none are added.
  { name: "competitors", everyMin: 24 * 60, lockId: 7801, run: competitors },
  // Stored thumbnail copies (platform CDN links expire). Newest first, up to 300 per run.
  { name: "thumbnails", everyMin: 60, lockId: 7501, run: (db, now) => cacheThumbnails(db, { now, limit: 1000 }) },
  // Data-quality checks (counter decreases, stale/never-synced integrations, missing thumbnails). Writes issues only.
  // Creative matching: thumbnail fingerprints + Instagram durations (ffmpeg, free) and candidate pairs for the owner to
  // review. Never links anything by itself.
  { name: "matching", everyMin: 60, lockId: 8101, run: (db, now) => runMatching(db, { now }) },
  // Alerts: rules over data already stored (failed/silent syncs, AI spend vs cap, breakouts, failed posts, hold released,
  // credits expiring, approvals waiting), pushed to the owner's own devices after quiet hours; daily digest.
  { name: "notify", everyMin: 5, lockId: 8201, run: (db, now) => runNotifications(db, now) },
  { name: "quality", everyMin: 60, lockId: 7401, run: (db, now) => detectDataQuality(db, now) },
  // SAIF Studio: resend calls that didn't go through (bounded batch, 15 s timeout each), and poll open jobs in case a webhook
  // was missed. Skipped until Studio is configured.
  { name: "studio:outbox", everyMin: 2, lockId: 7601, run: (db) => { const c = studioFromEnv(); return c ? drainOutbox(db, c, { limit: 20 }) : null; } },
  { name: "daily-cycle", everyMin: 5, lockId: 7951, run: (_db, now) => runDailyCycle(pool, now) },
  // Approved posts: start what's due, check what the platforms are processing. Never runs while publishing is paused.
  { name: "publishing", everyMin: 1, lockId: 8001, run: (_db, now) => {
    const c = storageFromEnv();
    if (!c) return null;
    return runPublishing(pool, platformDeps({
      s3: new StorageClient(c),
      instagram: env.INSTAGRAM_ACCESS_TOKEN ? { token: env.INSTAGRAM_ACCESS_TOKEN, igUserId: env.INSTAGRAM_USER_ID || "17841404198468552", appSecret: env.META_APP_SECRET || undefined } : null,
      tokenKey: key, tokenKeyId: keyId,
      tiktok: { clientKey: env.TIKTOK_CLIENT_KEY ?? "", clientSecret: env.TIKTOK_CLIENT_SECRET ?? "", redirectUri: `${SITE}/api/auth/tiktok/callback` },
      google: { clientId: env.GOOGLE_OAUTH_CLIENT_ID ?? "", clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? "", redirectUri: `${SITE}/api/auth/google/callback` },
    }), now);
  } },
  { name: "storage:verify", everyMin: 5, lockId: 7901, run: () => { const c = storageFromEnv(); return c ? verifyUploads(pool, new StorageClient(c)) : null; } },
  { name: "storage:housekeeping", everyMin: 24 * 60, lockId: 7902, run: (_db, now) => { const c = storageFromEnv(); return c ? storageHousekeeping(pool, new StorageClient(c), now) : null; } },
  { name: "studio:reconcile", everyMin: 15, lockId: 7602, run: (db) => { const c = studioFromEnv(); return c ? reconcileJobs(db, c, { limit: 10 }) : null; } },
];

/**
 * Agent tasks run outside the sync loop so a long Instagram or YouTube pass never holds up a reply. Every 5 seconds, while
 * anything is queued, the loop does the queue bookkeeping once and starts a lane for each provider with a ready task that
 * isn't already running. A lane runs up to 3 tasks one after another, each bounded by its task's timeout, the agent's daily
 * budget and the provider's monthly cap. Lanes hold an advisory lock (7711+) so a second worker can't double-run a provider;
 * bookkeeping holds 7701. Only lanes that ran something are logged.
 */
const AGENT_LANE_LOCK: Record<string, number> = { anthropic: 7711, openai: 7712, xai: 7713, internal: 7714 };
const lanes = new Map<string, Promise<void>>();

async function agentLane(provider: string) {
  const lockId = AGENT_LANE_LOCK[provider];
  if (!lockId) return;
  const db = await pool.connect();
  try {
    if (!(await db.query("SELECT pg_try_advisory_lock($1) AS ok", [lockId])).rows[0].ok) return;
    const started = Date.now();
    try {
      const result = await runAgentTasks(db, { providers, now: new Date(), limit: 3, monthlyCapUsd, provider, skipHousekeeping: true });
      if (result.ran.length) {
        await log(result.failures.length ? "warn" : "info", "job done", {
          job: `agents:${provider}`, ms: Date.now() - started, outcome: result.failures.length ? "partial" : "success",
          failures: result.failures.length, errors: result.failures.slice(0, 3), result,
        });
      }
    } catch (e) {
      await log("error", "job failed", { job: `agents:${provider}`, ms: Date.now() - started, error: describe(e) });
    } finally {
      await db.query("SELECT pg_advisory_unlock($1)", [lockId]);
    }
  } finally {
    db.release();
  }
}

async function agentPass() {
  const db = await pool.connect();
  let ready: string[] = [];
  try {
    if (!(await hasAgentWork(db))) return;
    if (!(await db.query("SELECT pg_try_advisory_lock(7701) AS ok")).rows[0].ok) return;
    try {
      await agentHousekeeping(db);
      ready = await readyProviders(db);
    } finally {
      await db.query("SELECT pg_advisory_unlock(7701)");
    }
  } finally {
    db.release();
  }
  for (const p of ready) {
    if (lanes.has(p)) continue;
    lanes.set(p, agentLane(p).catch((e) => log("error", "agent lane failed", { provider: p, error: describe(e) })).finally(() => lanes.delete(p)));
  }
}

async function agentLoop() {
  while (!stopping) {
    try { await agentPass(); } catch (e) { await log("error", "agent pass failed", { error: describe(e) }); }
    for (let i = 0; i < 5 && !stopping; i++) await new Promise((r) => setTimeout(r, 1000));
  }
  await Promise.allSettled(lanes.values());
}

/** Whether a job is due. Runs are persisted in system_logs so restarts don't re-run everything; a job that was
 *  skipped (not configured / not connected yet) is re-checked every 5 minutes so a new sign-in is picked up quickly. */
async function isDue(job: Job): Promise<boolean> {
  const r = await pool.query(
    `SELECT created_at, message FROM system_logs WHERE service='worker' AND context->>'job'=$1
       AND message IN ('job done','job failed','job skipped') ORDER BY created_at DESC LIMIT 1`, [job.name],
  );
  const last = r.rows[0];
  if (!last) return true;
  const ageMs = Date.now() - new Date(last.created_at).getTime();
  const recentFailure = last.message === "job failed" && ageMs < 15 * 60_000;
  // "Sync now" from the dashboard (Integrations page) writes a request row; a request newer than the last run makes
  // the job due, except during the 15-minute backoff after a failure.
  if (!recentFailure) {
    const req = await pool.query(
      "SELECT 1 FROM system_logs WHERE service='web' AND message='sync requested' AND context ? 'job' AND context->>'job'=$1 AND created_at > $2 LIMIT 1",
      [job.name, last.created_at],
    );
    if (req.rowCount) return true;
  }
  if (job.provider && !recentFailure) {
    // A freshly signed-in account (tokens stored, never synced) is synced right away.
    const fresh = await pool.query(
      "SELECT 1 FROM platform_integrations WHERE provider=$1 AND access_token_enc IS NOT NULL AND last_sync_at IS NULL AND status='active' LIMIT 1", [job.provider],
    );
    if (fresh.rowCount) return true;
  }
  if (last.message === "job skipped") return ageMs >= 5 * 60_000;
  if (last.message === "job failed") return ageMs >= Math.min(15 * 60_000, job.everyMin * 60_000);
  return ageMs >= job.everyMin * 60_000 - 30_000;
}

async function tick() {
  for (const job of JOBS) {
    if (!(await isDue(job))) continue;
    const db = await pool.connect();
    try {
      const got = await db.query("SELECT pg_try_advisory_lock($1) AS ok", [job.lockId]);
      if (!got.rows[0].ok) continue;
      const started = Date.now();
      try {
        const p = job.run(db, new Date());
        if (p === null) { await log("info", "job skipped", { job: job.name, reason: "not configured" }); continue; }
        const result = await p;
        if (result === "not connected") await log("info", "job skipped", { job: job.name, reason: "not connected" });
        else {
          // outcome: success = every item worked; partial = the job ran but some items failed (see errors).
          const failures = failuresOf(result);
          await log(failures.length ? "warn" : "info", "job done", {
            job: job.name, ms: Date.now() - started, outcome: failures.length ? "partial" : "success",
            failures: failures.length, errors: failures.slice(0, 3), result,
          });
        }
      } catch (e) {
        await log("error", "job failed", { job: job.name, ms: Date.now() - started, error: describe(e) });
        if (job.provider) {
          // Surface the failure on the integration so the dashboard never shows a failing connection as healthy.
          await db.query(
            `UPDATE platform_integrations SET status = CASE WHEN status='active' THEN 'degraded'::integration_status ELSE status END,
               last_error=$2, consecutive_failures=consecutive_failures+1 WHERE provider=$1 AND access_token_enc IS NOT NULL`,
            [job.provider, describe(e).slice(0, 500)],
          ).catch(() => {});
        }
      } finally {
        await db.query("SELECT pg_advisory_unlock($1)", [job.lockId]);
      }
    } finally {
      db.release();
    }
  }
}

let stopping = false;
process.on("SIGTERM", () => { stopping = true; });
process.on("SIGINT", () => { stopping = true; });
await log("info", "worker started", { jobs: [...JOBS.map((j) => `${j.name}/${j.everyMin}m`), "agents/5s"] });
const agentsDone = agentLoop();
while (!stopping) {
  try { await tick(); } catch (e) { await log("error", "tick failed", { error: describe(e) }); }
  for (let i = 0; i < 60 && !stopping; i++) await new Promise((r) => setTimeout(r, 1000));
}
await agentsDone;
await pool.end();
