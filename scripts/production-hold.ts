/**
 * Production hold (final directive, section 02): until Hakim authorizes launch, no automatic creative planning, no
 * automatic assignments and no publishing. Used by the "Production hold" workflow.
 *
 *   npx tsx scripts/production-hold.ts status   read-only evidence: settings, cycles, open agent work, post queue, last job runs
 *   npx tsx scripts/production-hold.ts hold     as the owner: daily cycle off, publishing paused, any running cycle and its
 *                                               open tasks cancelled; then prints the same evidence
 *
 * Analytics syncs, competitors, backups, storage and the War Room keep running. Releasing the hold is done by the owner
 * in the app (daily cycle switch on Briefing, Resume on Publishing), never by this script.
 */
import pg from "pg";
import { getCycleSettings, saveCycleSettings } from "../src/cycle/daily.ts";
import { cancelTask } from "../src/agents/queue.ts";
import { setPublishingPaused, setting } from "../src/publishing/queue.ts";

const mode = process.argv[2];
if (mode !== "status" && mode !== "hold") { console.error("Usage: production-hold.ts status|hold"); process.exit(1); }

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const CYCLE_KINDS = ["daily_research", "daily_plan", "daily_brief"];
const OPEN = ["pending", "ready", "running", "blocked", "failed", "awaiting_approval"];

if (mode === "hold") {
  const owner = (await pool.query("SELECT id, role FROM app_users WHERE role = 'owner' ORDER BY created_at LIMIT 1")).rows[0] as { id: string; role: string } | undefined;
  if (!owner) { console.error("No owner account"); process.exit(1); }
  console.log("== Applying the production hold (as the owner)");
  const { settings } = await getCycleSettings(pool);
  if (settings.enabled) { await saveCycleSettings(pool, owner, { ...settings, enabled: false }); console.log("daily cycle: switched OFF"); }
  else console.log("daily cycle: already off");
  if (!(await setting(pool, "publishing_paused"))) { await setPublishingPaused(pool, owner, true); console.log("publishing: PAUSED"); }
  else console.log("publishing: already paused");
  const running = (await pool.query("UPDATE daily_cycles SET status = 'cancelled', error = 'Production hold', finished_at = now(), updated_at = now() WHERE status = 'running' RETURNING id, cycle_date::text AS d")).rows;
  for (const r of running) {
    await pool.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'daily_cycle_cancelled', 'daily_cycle', $2, $3)", [owner.id, r.id, JSON.stringify({ reason: "production hold" })]);
    console.log(`daily cycle ${r.d}: cancelled`);
  }
  const tasks = (await pool.query("SELECT id, task_code FROM agent_tasks WHERE kind = ANY($1) AND status = ANY($2)", [CYCLE_KINDS, OPEN])).rows;
  for (const t of tasks) {
    const c = await pool.connect();
    try { await cancelTask(c, owner.id, t.id); } finally { c.release(); }
    console.log(`cycle task ${t.task_code}: cancelled`);
  }
  if (!running.length && !tasks.length) console.log("nothing from the daily cycle was running or queued");
  console.log("");
}

const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const table = (title: string, rows: Record<string, unknown>[]) => {
  console.log(`== ${title}`);
  if (!rows.length) { console.log("(none)\n"); return; }
  for (const r of rows) console.log("  " + Object.entries(r).map(([k, v]) => `${k}=${v instanceof Date ? v.toISOString() : typeof v === "object" && v !== null ? JSON.stringify(v) : v}`).join("  "));
  console.log("");
};

const { settings, saved } = await getCycleSettings(pool);
console.log(`== Hold status at ${new Date().toISOString()}`);
console.log(`daily cycle enabled: ${settings.enabled}${saved ? "" : " (no saved setting: default)"}  start ${settings.startTime} New York, ${settings.briefsPerDay} briefs`);
console.log(`publishing paused:   ${await setting(pool, "publishing_paused")}`);
console.log(`youtube uploads on:  ${await setting(pool, "youtube_uploads_enabled")}`);
const holding = !settings.enabled && (await setting(pool, "publishing_paused"));
console.log(`HOLD IN EFFECT:      ${holding ? "YES" : "NO"}\n`);

table("Daily cycles (all)", await q("SELECT cycle_date::text AS date, status, trigger, started_at, finished_at, error FROM daily_cycles ORDER BY cycle_date DESC LIMIT 10"));
table("Open agent tasks by kind", await q("SELECT kind, status::text, count(*)::int AS n FROM agent_tasks WHERE status = ANY($1) GROUP BY 1, 2 ORDER BY 1, 2", [OPEN]));
table("Creative briefs and script drafts created in the last 48 h", await q("SELECT kind, status::text, count(*)::int AS n FROM agent_tasks WHERE kind IN ('creative_brief','daily_brief','script_draft') AND created_at > now() - interval '48 hours' GROUP BY 1, 2 ORDER BY 1, 2"));
table("Post queue by status", await q("SELECT platform::text, status::text, count(*)::int AS n, min(scheduled_for) AS earliest FROM publish_jobs GROUP BY 1, 2 ORDER BY 1, 2"));
table("Posts that would go out if unpaused (approved/queued)", await q("SELECT platform::text, status::text, scheduled_for, left(caption, 40) AS caption FROM publish_jobs WHERE status IN ('approved','queued','uploading','processing') ORDER BY scheduled_for"));
table("Last 3 runs of daily-cycle", await q("SELECT created_at, message, context->'result' AS result FROM system_logs WHERE service = 'worker' AND context->>'job' = 'daily-cycle' ORDER BY created_at DESC LIMIT 3"));
table("Last 3 runs of publishing", await q("SELECT created_at, message, context->'result' AS result FROM system_logs WHERE service = 'worker' AND context->>'job' = 'publishing' ORDER BY created_at DESC LIMIT 3"));
table("Hold changes in the audit log (last 7 days)", await q("SELECT created_at, action, subject_id, detail FROM audit_log WHERE action IN ('settings_updated','publishing_paused','publishing_resumed','daily_cycle_cancelled','daily_cycle_started','agent_task_cancelled') AND (action <> 'settings_updated' OR subject_id = 'daily_cycle') AND created_at > now() - interval '7 days' ORDER BY created_at DESC LIMIT 15"));
table("Still running (allowed during the hold): last run per job", await q("SELECT DISTINCT ON (context->>'job') context->>'job' AS job, created_at, message FROM system_logs WHERE service = 'worker' AND message IN ('job done','job failed','job skipped') AND created_at > now() - interval '1 day' ORDER BY context->>'job', created_at DESC"));
await pool.end();
