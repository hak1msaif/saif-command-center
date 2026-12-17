import type pg from "pg";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classificationHistory, classificationRows, classificationSummary, setReelClassification } from "../../src/trials/classification.ts";
import { InstagramClient } from "../../src/connectors/instagram.ts";
import { syncInstagram } from "../../src/connectors/instagramSync.ts";
import { reelClassification } from "../../src/mcp/analytics.ts";
import { fakeFetch, path } from "../fakes/graph.ts";
import { expectDbError, freshDb } from "./helpers.ts";

let db: pg.Client;
let acct: string;
let owner: { id: string; role: string }, admin: { id: string; role: string };
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const all = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
const now = new Date(Date.now() - 60_000);
const iso = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString().replace("Z", "+0000");
let n = 0;
const reel = async (o: { mediaId?: string; trial?: boolean } = {}) =>
  (await one(`INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, caption, published_at, is_trial_reel)
     VALUES ($1, 'instagram', $2, 'reel', 'cap', now() - interval '1 day', $3) RETURNING id`, [acct, o.mediaId ?? `r${n++}`, !!o.trial])).id as string;

beforeAll(async () => {
  db = await freshDb();
  acct = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram','17841','hak1msaif') RETURNING id")).id;
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Hakim','owner') RETURNING id")).id, role: "owner" };
  admin = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@example.com','Ops','admin') RETURNING id")).id, role: "admin" };
});
afterAll(async () => { await db?.end(); });

describe("Instagram Reel classification", () => {
  it("new Reels start unclassified even if a writer says is_trial_reel; non-Reels never carry a class", async () => {
    const a = await reel({ trial: true });
    expect(await one("SELECT reel_class::text AS c, reel_class_source AS s, is_trial_reel FROM publications WHERE id = $1", [a])).toEqual({ c: "unclassified", s: "none", is_trial_reel: false });
    const car = (await one(`INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, reel_class) VALUES ($1,'instagram','c1','carousel','trial') RETURNING id`, [acct])).id;
    expect(await one("SELECT reel_class, is_trial_reel FROM publications WHERE id = $1", [car])).toEqual({ reel_class: null, is_trial_reel: false });
  });

  it("owner classifies in bulk, locks, can't change a locked Reel without unlocking, and every change is an event", async () => {
    const [a, b, c] = [await reel(), await reel(), await reel()];
    await expectDbError(setReelClassification(db, admin, [a], { to: "trial" }), /Only the owner/);
    expect(await setReelClassification(db, owner, [a, b], { to: "trial", note: "posted as trial" })).toMatchObject({ changed: 2, skippedLocked: 0 });
    expect(await one("SELECT is_trial_reel, reel_class_source AS s, reel_class_set_by AS by FROM publications WHERE id = $1", [a])).toEqual({ is_trial_reel: true, s: "owner", by: owner.id });
    expect(await setReelClassification(db, owner, [a], { lock: true })).toMatchObject({ changed: 1 });
    // locked: a bulk change skips it, the other one changes
    expect(await setReelClassification(db, owner, [a, b, c], { to: "original" })).toMatchObject({ changed: 2, skippedLocked: 1 });
    expect((await one("SELECT reel_class::text AS c FROM publications WHERE id = $1", [a])).c).toBe("trial");
    // the database itself refuses a direct change of a locked class
    await expectDbError(db.query("UPDATE publications SET reel_class = 'original' WHERE id = $1", [a]), /locked/);
    // unlock and correct in one explicit step
    expect(await setReelClassification(db, owner, [a], { to: "graduated_trial", lock: false })).toMatchObject({ changed: 1 });
    expect(await one("SELECT reel_class::text AS c, is_trial_reel, reel_class_locked AS l FROM publications WHERE id = $1", [a])).toEqual({ c: "graduated_trial", is_trial_reel: true, l: false });
    const h = await classificationHistory(db, a);
    expect(h.map((e) => [e.from, e.to, e.toLocked])).toEqual([["trial", "graduated_trial", false], ["trial", "trial", true], ["unclassified", "trial", false]]);
    expect(h[2]).toMatchObject({ actor: "Hakim", note: "posted as trial", source: "owner" });
    await expectDbError(db.query("DELETE FROM publication_class_events"), /append-only/);
    expect((await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'reels_classified'")).n).toBe(4);
    const list = await classificationRows(db, { cls: "original" });
    expect(list.rows.map((r) => r.id).sort()).toEqual([b, c].sort());
  });

  it("an Instagram sync never touches the classification, and records is_shared_to_feed and when it flips", async () => {
    const id = await reel({ mediaId: "m-sync" });
    await setReelClassification(db, owner, [id], { to: "trial", lock: true });
    let shared = false;
    const f = fakeFetch([
      { match: path("/debug_token"), respond: () => ({ body: { data: { is_valid: true, expires_at: 0, type: "SYSTEM_USER", scopes: ["instagram_basic"] } } }) },
      { match: path("/17841/media"), respond: () => ({ body: { data: [
        { id: "m-sync", media_type: "VIDEO", media_product_type: "REELS", caption: "x", timestamp: iso(20), is_shared_to_feed: shared },
      ] } }) },
      { match: path(/\/m-[a-z-]+\/insights$/), respond: (u) => ({ body: { data: u.searchParams.get("metric")!.split(",").map((m) => ({ name: m, period: "lifetime", values: [{ value: 5 }] })) } }) },
      { match: path("/17841/insights"), respond: () => ({ body: { data: [] } }) },
      { match: path("/17841"), respond: () => ({ body: { id: "17841", username: "hak1msaif", followers_count: 10 } }) },
    ]);
    const c = new InstagramClient({ token: "EAAfake", igUserId: "17841", appId: "app", appSecret: "sec", fetchImpl: f.impl, sleeper: async () => {} });
    await syncInstagram(db, c, { mediaLimit: 5, insightsLimit: 1, now });
    expect(await one("SELECT reel_class::text AS c, reel_class_locked AS l, shared_to_feed AS s, shared_to_feed_changed_at AS ch FROM publications WHERE id = $1", [id]))
      .toEqual({ c: "trial", l: true, s: false, ch: null });
    shared = true;
    await syncInstagram(db, c, { mediaLimit: 5, insightsLimit: 1, now });
    const r = await one("SELECT reel_class::text AS c, shared_to_feed AS s, shared_to_feed_changed_at AS ch FROM publications WHERE id = $1", [id]);
    expect(r.c).toBe("trial");
    expect(r.s).toBe(true);
    expect(r.ch).not.toBeNull();
    expect((await classificationSummary(db)).flagged).toBe(1); // a trial now in the Feed is flagged for review, not reclassified
    const mcp = await reelClassification(db, { classification: "trial", limit: 5 });
    expect(mcp.totals.trials_now_shared_to_feed).toBe(1);
    expect(mcp.reels!.some((x) => x.id === id && x.shared_to_feed === true && x.locked)).toBe(true);
  });

  it("migration 0020 keeps publish-job and one-by-one owner labels, resets blanket labels, and rolls back", async () => {
    const down = await readFile(new URL("../../db/rollback/0020_reel_classification.down.sql", import.meta.url), "utf8");
    const up = await readFile(new URL("../../db/migrations/0020_reel_classification.sql", import.meta.url), "utf8");
    await db.query(down);
    expect((await one("SELECT to_regclass('public.publication_class_events') AS t")).t).toBeNull();
    // Pre-0020 shapes: blanket label, a publish job post, an owner one-by-one pick, a grid-visible reel.
    const blanket = (await one(`INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, is_trial_reel, profile_grid_visible, match_method)
      VALUES ($1,'instagram','L1','reel',true,false,'owner_confirmed_hidden_from_grid') RETURNING id`, [acct])).id;
    const job = (await one(`INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, is_trial_reel, match_method)
      VALUES ($1,'instagram','L2','reel',false,'publish_job') RETURNING id`, [acct])).id;
    const picked = (await one(`INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, is_trial_reel)
      VALUES ($1,'instagram','L3','reel',true) RETURNING id`, [acct])).id;
    await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, detail) VALUES ($1, 'reels_classified', 'publication', $2)", [owner.id, JSON.stringify({ as: "trial", ids: [picked] })]);
    const grid = (await one(`INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, is_trial_reel, profile_grid_visible)
      VALUES ($1,'instagram','L4','reel',false,true) RETURNING id`, [acct])).id;
    await db.query("BEGIN"); await db.query(up); await db.query("COMMIT");
    const got = async (id: string) => one("SELECT reel_class::text AS c, reel_class_source AS s, is_trial_reel AS t, legacy_is_trial_reel AS l FROM publications WHERE id = $1", [id]);
    expect(await got(blanket)).toEqual({ c: "unclassified", s: "none", t: false, l: true });
    expect(await got(job)).toEqual({ c: "original", s: "publish_job", t: false, l: false });
    expect(await got(picked)).toEqual({ c: "trial", s: "owner", t: true, l: true });
    expect(await got(grid)).toEqual({ c: "unclassified", s: "none", t: false, l: false });
    const ev = await all("SELECT note FROM publication_class_events WHERE publication_id = $1", [blanket]);
    expect(ev[0].note).toMatch(/Reset: .*hidden from the profile grid/);
    // rollback restores the old is_trial_reel values
    await db.query(down);
    expect((await one("SELECT is_trial_reel FROM publications WHERE id = $1", [blanket])).is_trial_reel).toBe(true);
    await db.query("BEGIN"); await db.query(up); await db.query("INSERT INTO schema_migrations (version) VALUES ('0020_reel_classification')"); await db.query("COMMIT");
  });
});
