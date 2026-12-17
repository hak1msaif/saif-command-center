/**
 * Notification center (final directive M3). Rules turn facts already in the database into alerts, each written once
 * (dedupe_key). Delivery: the Alerts page always; phone push for immediate alerts (after quiet hours unless urgent) and
 * one daily digest of the rest. Nothing here sends anything outside the owner's own devices.
 */
import type pg from "pg";
import { breakoutRadar } from "../metrics/breakouts.ts";
import { generateVapidKeys, sendPush, type VapidKeys } from "./webpush.ts";

type Db = pg.Pool | pg.PoolClient | pg.Client;
export const TZ = "America/New_York";

export type Severity = "info" | "warn" | "urgent";
export type Delivery = "immediate" | "digest" | "silent";
export interface AlertEvent { kind: string; severity: Severity; title: string; body?: string; link?: string | null; dedupeKey: string; delivery?: Delivery }

/** Kinds the owner can mute; labels shown in Settings. */
export const ALERT_KINDS: Record<string, { label: string; delivery: Delivery }> = {
  job_failed: { label: "A data sync failed", delivery: "immediate" },
  job_stale: { label: "A data sync stopped running", delivery: "immediate" },
  ai_spend: { label: "AI spend near or over its monthly cap", delivery: "immediate" },
  breakout: { label: "A post is breaking out (3x its peers)", delivery: "immediate" },
  publish_failed: { label: "A scheduled post failed or needs you", delivery: "immediate" },
  hold_changed: { label: "Production hold released", delivery: "immediate" },
  credit_expiry: { label: "Provider credit about to expire", delivery: "immediate" },
  approvals: { label: "Drafts and posts waiting for your approval", delivery: "digest" },
  matches: { label: "Cross-platform matches to review", delivery: "digest" },
};

// --- preferences

export interface Prefs { quietStart: string; quietEnd: string; digestHour: number; muted: string[] }
export const DEFAULT_PREFS: Prefs = { quietStart: "22:00", quietEnd: "07:00", digestHour: 8, muted: [] };
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parsePrefs(v: unknown): Prefs {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const hhmm = (x: unknown, d: string) => (typeof x === "string" && HHMM.test(x) ? x : d);
  const hour = Number(o.digestHour);
  return {
    quietStart: hhmm(o.quietStart, DEFAULT_PREFS.quietStart), quietEnd: hhmm(o.quietEnd, DEFAULT_PREFS.quietEnd),
    digestHour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_PREFS.digestHour,
    muted: Array.isArray(o.muted) ? o.muted.filter((k): k is string => typeof k === "string" && k in ALERT_KINDS) : [],
  };
}
export async function getPrefs(db: Db): Promise<Prefs> {
  return parsePrefs((await db.query("SELECT value FROM app_settings WHERE key = 'notification_prefs'")).rows[0]?.value);
}
export async function savePrefs(db: Db, user: { id: string; role: string }, p: Prefs): Promise<void> {
  if (user.role !== "owner") throw Object.assign(new Error("Only the owner can change alert settings"), { code: "P0001" });
  const clean = parsePrefs(p);
  await db.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('notification_prefs', $1, now())
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(clean)]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'settings_updated', 'app_settings', 'notification_prefs', $2)",
    [user.id, JSON.stringify(clean)]);
}

/** New York wall-clock parts of an instant. */
export function local(now: Date): { date: string; minutes: number; hour: number } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  const hour = Number(p.hour), minute = Number(p.minute);
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: hour * 60 + minute, hour };
}
const mins = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** When an immediate alert may go out: now, or the end of quiet hours (urgent ones always go now). */
export function pushDueAt(now: Date, prefs: Prefs, severity: Severity): Date {
  if (severity === "urgent") return now;
  const s = mins(prefs.quietStart), e = mins(prefs.quietEnd);
  if (s === e) return now;
  const m = local(now).minutes;
  const quiet = s < e ? m >= s && m < e : m >= s || m < e;
  if (!quiet) return now;
  const wait = (e - m + 1440) % 1440;
  return new Date(now.getTime() + wait * 60_000 - (now.getTime() % 60_000));
}

// --- writing alerts

export async function raise(db: Db, ev: AlertEvent, prefs: Prefs, now = new Date()): Promise<boolean> {
  const delivery: Delivery = prefs.muted.includes(ev.kind) ? "silent" : ev.delivery ?? ALERT_KINDS[ev.kind]?.delivery ?? "digest";
  const due = delivery === "immediate" ? pushDueAt(now, prefs, ev.severity) : null;
  const r = await db.query(
    `INSERT INTO notifications (kind, severity, delivery, title, body, link, dedupe_key, created_at, push_due_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (dedupe_key) DO NOTHING`,
    [ev.kind, ev.severity, delivery, ev.title.slice(0, 200), (ev.body ?? "").slice(0, 2000), ev.link ?? null, ev.dedupeKey, now, due]);
  return (r.rowCount ?? 0) > 0;
}

// --- rules

/** Worker jobs watched for failure or silence, with their cadence in hours (scripts/scheduler.ts). */
export const WATCHED_JOBS: Record<string, { label: string; cadenceH: number; link: string }> = {
  "instagram:hourly": { label: "Instagram hourly sync", cadenceH: 1, link: "/integrations" },
  "instagram:daily": { label: "Instagram daily sync", cadenceH: 24, link: "/integrations" },
  "instagram:catalog": { label: "Instagram catalog sync", cadenceH: 24, link: "/integrations" },
  tiktok: { label: "TikTok sync", cadenceH: 6, link: "/integrations" },
  "tiktok:catalog": { label: "TikTok catalog sync", cadenceH: 24, link: "/integrations" },
  youtube: { label: "YouTube sync", cadenceH: 6, link: "/integrations" },
  competitors: { label: "Competitor tracking", cadenceH: 24, link: "/competitors" },
  thumbnails: { label: "Thumbnail cache", cadenceH: 1, link: "/data-quality" },
  matching: { label: "Cross-platform matching", cadenceH: 1, link: "/content/matches" },
  publishing: { label: "Publishing queue", cadenceH: 5 / 60, link: "/publishing" },
};
const staleAfterH = (c: number) => c + Math.max(0.5, c / 2);

export interface RuleContext { now: Date; prefs: Prefs; capUsd: number }

export async function collectEvents(db: Db, ctx: RuleContext): Promise<AlertEvent[]> {
  const { now } = ctx;
  const out: AlertEvent[] = [];
  const today = local(now).date;

  // 1. Sync jobs: the latest run failed, or no success for longer than the cadence allows.
  const jobs = (await db.query(
    `SELECT DISTINCT ON (context->>'job') context->>'job' AS job, created_at, message, context->>'error' AS error,
            (SELECT max(created_at) FROM system_logs s2 WHERE s2.service = 'worker' AND s2.message = 'job done' AND s2.context->>'job' = s.context->>'job') AS last_ok
       FROM system_logs s WHERE service = 'worker' AND context->>'job' = ANY($1::text[]) AND message IN ('job done', 'job failed')
         AND created_at > $2::timestamptz - interval '14 days'
      ORDER BY context->>'job', created_at DESC`, [Object.keys(WATCHED_JOBS), now])).rows;
  for (const j of jobs) {
    const w = WATCHED_JOBS[j.job]!;
    if (j.message === "job failed") {
      out.push({ kind: "job_failed", severity: "warn", title: `${w.label} failed`, body: (j.error ?? "No error detail recorded.").slice(0, 400),
        link: w.link, dedupeKey: `job_failed:${j.job}:${j.last_ok ? new Date(j.last_ok).toISOString() : "never"}` });   // once per failure streak
    }
    const ageH = j.last_ok ? (now.getTime() - new Date(j.last_ok).getTime()) / 3_600_000 : Infinity;
    if (ageH > staleAfterH(w.cadenceH)) {
      out.push({ kind: "job_stale", severity: "warn", title: `${w.label} hasn't succeeded in ${Number.isFinite(ageH) ? `${Math.round(ageH)} h` : "14 days"}`,
        body: `It normally runs every ${w.cadenceH >= 1 ? `${w.cadenceH} h` : `${Math.round(w.cadenceH * 60)} min`}.`, link: w.link,
        dedupeKey: `job_stale:${j.job}:${j.last_ok ? new Date(j.last_ok).toISOString() : "never"}` });
    }
  }

  // 2. AI spend against the monthly cap per provider.
  const month = now.toISOString().slice(0, 7);
  const spend = (await db.query(
    `SELECT a.provider::text AS provider, coalesce(sum(r.cost_usd), 0)::float AS usd
       FROM agent_runs r JOIN ai_agents a ON a.id = r.agent_id
      WHERE r.created_at >= date_trunc('month', $1::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' GROUP BY 1`, [now])).rows;
  const NAME: Record<string, string> = { openai: "ChatGPT (OpenAI)", anthropic: "Claude (Anthropic)", xai: "Grok (xAI)" };
  for (const s of spend) {
    const pct = s.usd / ctx.capUsd;
    if (pct >= 1) out.push({ kind: "ai_spend", severity: "urgent", title: `${NAME[s.provider] ?? s.provider} reached its $${ctx.capUsd} monthly cap`,
      body: `$${s.usd.toFixed(2)} this month. New agent tasks for it wait until next month or a higher cap.`, link: "/costs", dedupeKey: `ai_spend100:${s.provider}:${month}` });
    else if (pct >= 0.8) out.push({ kind: "ai_spend", severity: "warn", title: `${NAME[s.provider] ?? s.provider} is at ${Math.round(pct * 100)}% of its monthly cap`,
      body: `$${s.usd.toFixed(2)} of $${ctx.capUsd} this month.`, link: "/costs", dedupeKey: `ai_spend80:${s.provider}:${month}` });
  }

  // 3. Breakouts in the last 72 hours.
  for (const r of await breakoutRadar(db, { windowH: 72, now })) {
    if (r.status !== "breakout") continue;
    const P: Record<string, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };
    out.push({ kind: "breakout", severity: "info", title: `Breakout on ${P[r.platform]}: ${Math.round(r.views ?? 0).toLocaleString("en-US")} views, ${(r.ratio ?? 0).toFixed(1)}x its peers`,
      body: (r.caption ?? "").slice(0, 160), link: `/content/${r.id}`, dedupeKey: `breakout:${r.id}` });
  }

  // 4. Posts that failed or need the owner.
  const pj = (await db.query(
    `SELECT j.id, j.status::text AS status, j.platform::text AS platform, j.last_error FROM publish_jobs j
      WHERE j.status IN ('failed', 'manual_required') AND j.updated_at > $1::timestamptz - interval '48 hours'`, [now])).rows;
  for (const j of pj) {
    out.push({ kind: "publish_failed", severity: "urgent", title: j.status === "failed" ? `A ${j.platform ?? ""} post failed`.replace("  ", " ") : `A ${j.platform ?? ""} post needs you`.replace("  ", " "),
      body: (j.last_error ?? "").slice(0, 400), link: "/publishing", dedupeKey: `publish:${j.id}:${j.status}` });
  }

  // 5. Production hold released (the founder's own action; confirmed on the phone so it's never silent).
  const hold = (await db.query(
    `SELECT key, value, updated_at FROM app_settings WHERE key IN ('daily_cycle', 'publishing_paused')`)).rows as Array<{ key: string; value: unknown; updated_at: Date }>;
  for (const h of hold) {
    const released = h.key === "daily_cycle" ? (h.value as { enabled?: boolean })?.enabled === true : h.value === false;
    if (released) out.push({ kind: "hold_changed", severity: "warn", title: h.key === "daily_cycle" ? "The daily creative cycle is switched on" : "Publishing is no longer paused",
      body: "The production hold was released for this part.", link: h.key === "daily_cycle" ? "/briefing" : "/publishing",
      dedupeKey: `hold:${h.key}:${new Date(h.updated_at).toISOString()}` });
  }

  // 6. Provider credits about to expire (entered on the Costs page).
  for (const c of (await getCostSettings(db)).credits) {
    const days = Math.floor((Date.parse(`${c.expiresOn}T23:59:59-05:00`) - now.getTime()) / 86_400_000);
    if (days < 0 || days > 10) continue;
    const step = days <= 2 ? 2 : 10;
    out.push({ kind: "credit_expiry", severity: days <= 2 ? "urgent" : "warn", title: `${c.label} expires ${days === 0 ? "today" : `in ${days} day${days === 1 ? "" : "s"}`}`,
      body: `${c.amountUsd !== null ? `$${c.amountUsd.toFixed(2)} ` : ""}on ${c.expiresOn}${c.verified ? "" : " (date reported, not yet checked on the billing page)"}.`,
      link: "/costs", dedupeKey: `credit:${c.label}:${c.expiresOn}:${step}` });
  }

  // 7. Daily digest material: things waiting for the owner.
  const w = (await db.query(
    `SELECT (SELECT count(*) FROM agent_tasks WHERE status = 'awaiting_approval')::int AS tasks,
            (SELECT count(*) FROM mcp_proposals WHERE status = 'pending')::int AS chats,
            (SELECT count(*) FROM publish_jobs WHERE status = 'awaiting_approval')::int AS posts,
            (SELECT count(*) FROM creative_match_candidates WHERE status = 'pending' AND confidence = 'high')::int AS matches`)).rows[0];
  const waiting = w.tasks + w.chats + w.posts;
  if (waiting > 0) {
    const parts = [w.tasks && `${w.tasks} from the War Room`, w.chats && `${w.chats} from your AI chats`, w.posts && `${w.posts} post${w.posts === 1 ? "" : "s"}`].filter(Boolean);
    out.push({ kind: "approvals", severity: "info", title: `${waiting} item${waiting === 1 ? "" : "s"} waiting for your approval`, body: parts.join(", "),
      link: "/decisions", dedupeKey: `approvals:${today}` });
  }
  if (w.matches > 0) out.push({ kind: "matches", severity: "info", title: `${w.matches} high-confidence cross-platform match${w.matches === 1 ? "" : "es"} to review`,
    body: "Same video posted on two platforms; one click links them all.", link: "/content/matches?confidence=high", dedupeKey: `matches:${today}` });
  return out;
}

// --- cost settings (Costs page)

export interface Credit { label: string; provider: string; amountUsd: number | null; expiresOn: string; verified: boolean }
export interface FixedCost { label: string; usdPerMonth: number }
export interface CostSettings { credits: Credit[]; fixed: FixedCost[] }
export function parseCostSettings(v: unknown): CostSettings {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const credits = (Array.isArray(o.credits) ? o.credits : []).flatMap((c: any) =>
    typeof c?.label === "string" && /^\d{4}-\d{2}-\d{2}$/.test(String(c?.expiresOn))
      ? [{ label: c.label.slice(0, 80), provider: String(c.provider ?? "").slice(0, 40), amountUsd: Number.isFinite(Number(c.amountUsd)) && c.amountUsd !== null ? Number(c.amountUsd) : null,
           expiresOn: String(c.expiresOn), verified: c.verified === true }] : []).slice(0, 20);
  const fixed = (Array.isArray(o.fixed) ? o.fixed : []).flatMap((f: any) =>
    typeof f?.label === "string" && Number.isFinite(Number(f?.usdPerMonth)) && Number(f.usdPerMonth) >= 0 ? [{ label: f.label.slice(0, 80), usdPerMonth: Number(f.usdPerMonth) }] : []).slice(0, 30);
  return { credits, fixed };
}
/** Until the owner saves the Costs page: the one credit already reported (OpenAI, Dec 16 2026), marked unverified. */
export const REPORTED_CREDITS: Credit[] = [{ label: "OpenAI prepaid credit", provider: "openai", amountUsd: 33.98, expiresOn: "2026-12-26", verified: false }];
export async function getCostSettings(db: Db): Promise<CostSettings & { saved: boolean }> {
  const row = (await db.query("SELECT value FROM app_settings WHERE key = 'cost_settings'")).rows[0];
  return row ? { ...parseCostSettings(row.value), saved: true } : { credits: REPORTED_CREDITS, fixed: [], saved: false };
}
export async function saveCostSettings(db: Db, user: { id: string; role: string }, s: CostSettings): Promise<void> {
  if (user.role !== "owner") throw Object.assign(new Error("Only the owner can change cost settings"), { code: "P0001" });
  const clean = parseCostSettings(s);
  await db.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('cost_settings', $1, now())
                  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(clean)]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'settings_updated', 'app_settings', 'cost_settings', $2)",
    [user.id, JSON.stringify(clean)]);
}

// --- delivery

export async function vapidKeys(db: Db): Promise<VapidKeys> {
  const k = generateVapidKeys();
  await db.query("INSERT INTO app_settings (key, value) VALUES ('web_push_vapid', $1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(k)]);
  return (await db.query("SELECT value FROM app_settings WHERE key = 'web_push_vapid'")).rows[0].value as VapidKeys;
}
export const PUSH_SUBJECT = () => process.env.PUBLIC_BASE_URL || "https://app.closingsaif.com";

interface Sub { id: string; endpoint: string; p256dh: string; auth: string }

/** Sends one payload to every subscribed device; drops devices the push service says are gone. */
export async function pushToDevices(db: Db, payload: { title: string; body: string; link: string | null; tag: string },
  opts: { fetchImpl?: typeof fetch; urgent?: boolean } = {}): Promise<{ devices: number; sent: number; errors: string[] }> {
  const subs = (await db.query("SELECT id, endpoint, p256dh, auth FROM push_subscriptions ORDER BY created_at")).rows as Sub[];
  if (!subs.length) return { devices: 0, sent: 0, errors: [] };
  const keys = await vapidKeys(db);
  let sent = 0; const errors: string[] = [];
  for (const s of subs) {
    const r = await sendPush(s, payload, keys, PUSH_SUBJECT(), { urgency: opts.urgent ? "high" : "normal", fetchImpl: opts.fetchImpl });
    if (r.ok) { sent++; await db.query("UPDATE push_subscriptions SET last_ok_at = now(), last_error = NULL, failures = 0 WHERE id = $1", [s.id]); continue; }
    errors.push(`${r.status || "network"}: ${r.error ?? ""}`.slice(0, 200));
    if (r.gone) await db.query("DELETE FROM push_subscriptions WHERE id = $1", [s.id]);
    else await db.query("UPDATE push_subscriptions SET last_error = $2, failures = failures + 1 WHERE id = $1", [s.id, r.error ?? `HTTP ${r.status}`]);
  }
  return { devices: subs.length, sent, errors };
}

export async function deliverDue(db: Db, now: Date, opts: { fetchImpl?: typeof fetch } = {}) {
  const due = (await db.query(
    `SELECT id, title, body, link, severity FROM notifications WHERE pushed_at IS NULL AND push_due_at IS NOT NULL AND push_due_at <= $1
      ORDER BY push_due_at, id LIMIT 20`, [now])).rows;
  let sent = 0;
  for (const n of due) {
    const r = await pushToDevices(db, { title: n.title, body: n.body, link: n.link, tag: `n${n.id}` }, { fetchImpl: opts.fetchImpl, urgent: n.severity === "urgent" });
    sent += r.sent;
    await db.query("UPDATE notifications SET pushed_at = $2, push_result = $3 WHERE id = $1", [n.id, now,
      r.devices === 0 ? "no device" : r.sent === r.devices ? `sent to ${r.sent}` : `sent to ${r.sent} of ${r.devices}: ${r.errors[0] ?? ""}`.slice(0, 300)]);
  }
  return { due: due.length, sent };
}

/** Once a day at the digest hour: one push summarizing undigested digest alerts. */
export async function sendDigest(db: Db, now: Date, prefs: Prefs, opts: { fetchImpl?: typeof fetch } = {}) {
  const l = local(now);
  if (l.hour !== prefs.digestHour) return { sent: false, reason: "not digest hour" };
  const items = (await db.query(
    `SELECT id, title FROM notifications WHERE delivery = 'digest' AND digested_at IS NULL AND read_at IS NULL ORDER BY created_at DESC LIMIT 20`)).rows;
  if (!items.length) return { sent: false, reason: "nothing waiting" };
  const created = await raise(db, { kind: "digest", severity: "info", delivery: "immediate", title: `Today: ${items.length} thing${items.length === 1 ? "" : "s"} for you`,
    body: items.slice(0, 5).map((i) => `• ${i.title}`).join("\n"), link: "/alerts", dedupeKey: `digest:${l.date}` }, { ...prefs, muted: [] }, now);
  if (!created) return { sent: false, reason: "already sent today" };
  await db.query("UPDATE notifications SET digested_at = $2 WHERE id = ANY($1::bigint[])", [items.map((i) => i.id), now]);
  await deliverDue(db, now, opts);
  return { sent: true, items: items.length };
}

/** The worker job: evaluate rules, push what is due, and the daily digest. */
export async function runNotifications(db: Db, now = new Date(), opts: { fetchImpl?: typeof fetch } = {}) {
  const prefs = await getPrefs(db);
  const capUsd = Number(process.env.AI_MONTHLY_CAP_USD) || 25;
  const events = await collectEvents(db, { now, prefs, capUsd });
  let created = 0;
  for (const e of events) if (await raise(db, e, prefs, now)) created++;
  const pushed = await deliverDue(db, now, opts);
  const digest = await sendDigest(db, now, prefs, opts);
  return { events: events.length, created, pushed, digest };
}
