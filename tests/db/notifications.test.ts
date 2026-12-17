import type pg from "pg";
import { readFile } from "node:fs/promises";
import { createECDH } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collectEvents, deliverDue, DEFAULT_PREFS, getCostSettings, getPrefs, local, parsePrefs, pushDueAt, raise, runNotifications,
  saveCostSettings, savePrefs, sendDigest, vapidKeys,
} from "../../src/notify/center.ts";
import { b64u } from "../../src/notify/webpush.ts";
import { expectDbError, freshDb } from "./helpers.ts";

let db: pg.Client;
let owner: { id: string; role: string }, admin: { id: string; role: string };
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
// 2026-12-17 15:00 UTC = 10:00 New York
const noon = new Date("2026-12-17T15:00:00Z");
const night = new Date("2026-12-18T04:30:00Z");   // 23:30 New York

beforeAll(async () => {
  db = await freshDb();
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Hakim','owner') RETURNING id")).id, role: "owner" };
  admin = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@example.com','Ops','admin') RETURNING id")).id, role: "admin" };
});
afterAll(async () => { await db.end(); });

describe("preferences and quiet hours", () => {
  it("parses safely and only the owner saves", async () => {
    expect(parsePrefs({ quietStart: "25:00", digestHour: 99, muted: ["breakout", "nope"] })).toEqual({ ...DEFAULT_PREFS, muted: ["breakout"] });
    await expectDbError(savePrefs(db, admin, DEFAULT_PREFS), /Only the owner/);
    await savePrefs(db, owner, { quietStart: "23:00", quietEnd: "06:30", digestHour: 9, muted: [] });
    expect(await getPrefs(db)).toEqual({ quietStart: "23:00", quietEnd: "06:30", digestHour: 9, muted: [] });
    await savePrefs(db, owner, DEFAULT_PREFS);
  });

  it("holds non-urgent pushes until quiet hours end (New York time); urgent goes now", () => {
    expect(local(noon)).toMatchObject({ date: "2026-12-17", hour: 10 });
    expect(pushDueAt(noon, DEFAULT_PREFS, "warn")).toEqual(noon);
    expect(pushDueAt(night, DEFAULT_PREFS, "urgent")).toEqual(night);
    expect(pushDueAt(night, DEFAULT_PREFS, "warn").toISOString()).toBe("2026-12-18T12:00:00.000Z");   // 07:00 New York
  });
});

describe("rules", () => {
  it("raises each alert once; muted kinds are kept but never pushed", async () => {
    const ev = { kind: "breakout", severity: "info" as const, title: "Breakout", dedupeKey: "t:1" };
    expect(await raise(db, ev, DEFAULT_PREFS, noon)).toBe(true);
    expect(await raise(db, ev, DEFAULT_PREFS, noon)).toBe(false);
    await raise(db, { ...ev, dedupeKey: "t:2" }, { ...DEFAULT_PREFS, muted: ["breakout"] }, noon);
    expect(await one("SELECT delivery, push_due_at FROM notifications WHERE dedupe_key = 't:2'")).toEqual({ delivery: "silent", push_due_at: null });
    await db.query("DELETE FROM notifications");
  });

  it("finds failed and silent syncs, AI spend near the cap, released hold, expiring credits and waiting approvals", async () => {
    const log = (job: string, message: string, at: string, error?: string) =>
      db.query("INSERT INTO system_logs (service, level, message, context, created_at) VALUES ('worker','info',$1,$2,$3)", [message, JSON.stringify({ job, ...(error ? { error } : {}) }), at]);
    await log("instagram:hourly", "job done", "2026-12-17T13:45:00Z");
    await log("instagram:hourly", "job failed", "2026-12-17T14:30:00Z", "token expired");
    await log("tiktok", "job done", "2026-12-16T20:00:00Z");     // 19 h ago, cadence 6 h -> stale
    await log("youtube", "job done", "2026-12-17T12:00:00Z");    // fine
    const agent = await one("SELECT id FROM ai_agents WHERE provider = 'xai'");
    const v = (await one("INSERT INTO ai_agent_versions (agent_id, version, instructions, model, content_hash) VALUES ($1, 9, 'x', 'grok-4.7', 'hx') RETURNING id", [agent.id])).id;
    await db.query("INSERT INTO agent_runs (agent_id, agent_version_id, status, model, cost_usd, created_at) VALUES ($1, $2, 'succeeded', 'grok-4.7', 21, '2026-12-10T10:00:00Z')", [agent.id, v]);
    await db.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('publishing_paused', 'false', now()), ('daily_cycle', '{"enabled": false}', now())
                    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`);
    await expectDbError(saveCostSettings(db, admin, { credits: [], fixed: [] }), /Only the owner/);
    await saveCostSettings(db, owner, { credits: [{ label: "OpenAI credit", provider: "openai", amountUsd: 33.98, expiresOn: "2026-12-26", verified: false }], fixed: [{ label: "Droplet", usdPerMonth: 24 }] });
    expect((await getCostSettings(db)).credits[0]).toMatchObject({ amountUsd: 33.98, verified: false });

    const evs = await collectEvents(db, { now: noon, prefs: DEFAULT_PREFS, capUsd: 25 });
    const by = (k: string) => evs.filter((e) => e.kind === k);
    expect(by("job_failed")).toHaveLength(1);
    expect(by("job_failed")[0]).toMatchObject({ title: "Instagram hourly sync failed", body: "token expired" });
    expect(by("job_stale").map((e) => e.title)).toEqual(["TikTok sync hasn't succeeded in 19 h"]);
    expect(by("ai_spend")[0]).toMatchObject({ severity: "warn", title: "Grok (xAI) is at 84% of its monthly cap" });
    expect(by("hold_changed").map((e) => e.title)).toEqual(["Publishing is no longer paused"]);
    expect(by("credit_expiry")[0]).toMatchObject({ severity: "warn", title: "OpenAI credit expires in 9 days" });
    expect(by("credit_expiry")[0]!.body).toMatch(/not yet checked/);
    expect(by("approvals")).toHaveLength(0);
    expect(by("breakout")).toHaveLength(0);
  });
});

describe("delivery", () => {
  it("pushes due alerts to subscribed devices, drops gone devices, and sends one digest at the digest hour", async () => {
    const keys = await vapidKeys(db);
    expect((await vapidKeys(db)).publicKey).toBe(keys.publicKey);   // stable once made
    const ua = createECDH("prime256v1"); ua.generateKeys();
    await db.query("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES ($1, 'https://web.push.apple.com/ok', $2, $3), ($1, 'https://fcm.googleapis.com/fcm/send/gone', $2, $3)",
      [owner.id, b64u(ua.getPublicKey()), b64u(Buffer.alloc(16, 1))]);
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => { calls.push(url); return new Response(null, { status: url.includes("gone") ? 410 : 201 }); }) as unknown as typeof fetch;

    const r = await runNotifications(db, noon, { fetchImpl });
    expect(r.created).toBeGreaterThanOrEqual(5);
    expect(r.pushed.sent).toBeGreaterThanOrEqual(1);
    expect((await one("SELECT count(*)::int AS n FROM push_subscriptions")).n).toBe(1);    // the 410 device is gone
    expect(calls.every((u) => u.startsWith("https://web.push.apple.com") || u.includes("gone"))).toBe(true);
    const again = await runNotifications(db, new Date(noon.getTime() + 300_000), { fetchImpl });
    expect(again.created).toBe(0);                                                        // nothing raised twice

    // Night: a warn waits for 07:00, urgent goes now.
    await raise(db, { kind: "job_failed", severity: "warn", title: "late", dedupeKey: "late:1" }, DEFAULT_PREFS, night);
    await raise(db, { kind: "publish_failed", severity: "urgent", title: "urgent", dedupeKey: "late:2" }, DEFAULT_PREFS, night);
    const d = await deliverDue(db, night, { fetchImpl });
    expect(d.due).toBe(1);
    expect((await one("SELECT pushed_at FROM notifications WHERE dedupe_key = 'late:1'")).pushed_at).toBeNull();

    // Digest at 08:00 New York (13:00 UTC), once.
    await raise(db, { kind: "approvals", severity: "info", title: "2 items waiting", dedupeKey: "ap:1" }, DEFAULT_PREFS, noon);
    expect(await sendDigest(db, noon, DEFAULT_PREFS, { fetchImpl })).toMatchObject({ sent: false, reason: "not digest hour" });
    const eight = new Date("2026-12-18T13:05:00Z");
    expect(await sendDigest(db, eight, DEFAULT_PREFS, { fetchImpl })).toMatchObject({ sent: true });
    expect(await sendDigest(db, eight, DEFAULT_PREFS, { fetchImpl })).toMatchObject({ sent: false });
    expect(await one("SELECT body, pushed_at IS NOT NULL AS pushed FROM notifications WHERE kind = 'digest'")).toMatchObject({ body: expect.stringContaining("2 items waiting"), pushed: true });
  });

  it("migration 0022 rolls back cleanly and re-applies", async () => {
    const down = await readFile(new URL("../../db/rollback/0022_notifications.down.sql", import.meta.url), "utf8");
    const up = await readFile(new URL("../../db/migrations/0022_notifications.sql", import.meta.url), "utf8");
    await db.query(down);
    expect((await one("SELECT to_regclass('public.notifications') AS t")).t).toBeNull();
    expect((await one("SELECT count(*)::int AS n FROM app_settings WHERE key = 'web_push_vapid'")).n).toBe(0);
    await db.query("BEGIN"); await db.query(up); await db.query("INSERT INTO schema_migrations (version) VALUES ('0022_notifications')"); await db.query("COMMIT");
  });
});
