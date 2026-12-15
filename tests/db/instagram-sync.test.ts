import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InstagramClient } from "../../src/connectors/instagram.ts";
import { syncInstagram } from "../../src/connectors/instagramSync.ts";
import { fakeFetch, path } from "../fakes/graph.ts";
import { freshDb } from "./helpers.ts";

let db: pg.Client;
const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
const now = new Date(Date.now() - 60_000);
const iso = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString().replace("Z", "+0000");

function graph(opts: { failInsightsFor?: string } = {}) {
  return fakeFetch([
    { match: path("/debug_token"), respond: () => ({ body: { data: { is_valid: true, expires_at: 0, type: "SYSTEM_USER", scopes: ["instagram_basic"] } } }) },
    { match: path("/17841/media"), respond: () => ({ body: { data: [
      { id: "m-new", media_type: "VIDEO", media_product_type: "REELS", caption: "fresh", permalink: "https://www.instagram.com/reel/N/", thumbnail_url: "https://cdn/n.jpg", timestamp: iso(2), like_count: 5, comments_count: 1 },
      { id: "m-old", media_type: "CAROUSEL_ALBUM", media_product_type: "FEED", permalink: "https://www.instagram.com/p/O/", media_url: "https://cdn/o.jpg", timestamp: iso(24 * 10), like_count: 50, comments_count: 4 },
      { id: "m-oldest", media_type: "IMAGE", media_product_type: "FEED", timestamp: iso(24 * 40), like_count: 9, comments_count: 0 },
    ] } }) },
    { match: path(/\/m-[a-z]+\/insights$/), respond: (u) => {
      if (opts.failInsightsFor && u.pathname.includes(opts.failInsightsFor)) return { status: 400, body: { error: { code: 10, message: "permission" } } };
      const metrics = u.searchParams.get("metric")!.split(",");
      return { body: { data: metrics.map((m) => ({ name: m, period: "lifetime", values: [{ value: m === "views" ? 1000 : 10 }] })) } };
    } },
    { match: path("/17841/insights"), respond: (u) => {
      const dim = u.searchParams.get("breakdown");
      if (dim) {
        const vals = dim === "follow_type" ? ["FOLLOWER", "NON_FOLLOWER"] : ["FOLLOWER", "NON_FOLLOWER"];
        return { body: { data: [{ name: u.searchParams.get("metric"), period: "day", total_value: { breakdowns: [{ dimension_keys: [dim], results: vals.map((v, i) => ({ dimension_values: [v], value: 10 + i })) }] } }] } };
      }
      return { body: { data: u.searchParams.get("metric")!.split(",").map((m) => ({ name: m, period: "day", total_value: { value: 123 } })) } };
    } },
    { match: path("/17841"), respond: () => ({ body: { id: "17841", username: "hak1msaif", followers_count: 32400 } }) },
  ]);
}

beforeAll(async () => {
  db = await freshDb();
  // Simulate the Buzzfy import: placeholder account + one already-known publication.
  const a = (await db.query("INSERT INTO social_accounts (platform, platform_account_id, handle, id_is_placeholder) VALUES ('instagram','handle:hak1msaif','hak1msaif',true) RETURNING id")).rows[0].id;
  await db.query("INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, caption, published_at, is_trial_reel) VALUES ($1,'instagram','m-old','carousel','from buzzfy',now() - interval '10 days', false)", [a]);
});
afterAll(async () => { await db?.end(); });

describe("syncInstagram", () => {
  it("reconciles the placeholder account, discovers media and stores insights", async () => {
    const f = graph();
    const c = new InstagramClient({ token: "EAAfake", igUserId: "17841", appId: "app", appSecret: "sec", fetchImpl: f.impl, sleeper: async () => {} });
    const s = await syncInstagram(db, c, { mediaLimit: 10, insightsLimit: 2, now });
    expect(s.reconciledPlaceholder).toBe(true);
    expect(s.token).toMatchObject({ valid: true, neverExpires: true });
    expect(s.media).toEqual({ seen: 3, inserted: 2, updated: 1 });
    expect(s.insights.mediaQueried).toBe(2);
    expect(s.insights.failures).toEqual([]);
    expect(s.account.observations).toBe(16); // 10 totals + views by follower_type + reach and follows/unfollows by follow_type
    const [acct] = await q("SELECT platform_account_id, id_is_placeholder FROM social_accounts");
    expect(acct).toEqual({ platform_account_id: "17841", id_is_placeholder: false });
    const [integ] = await q("SELECT provider, status, api_version FROM platform_integrations");
    expect(integ).toEqual({ provider: "instagram_facebook_login", status: "active", api_version: "v26.0" });
  });

  it("keeps imported captions, fills thumbnails/links, and marks young media provisional", async () => {
    const pubs = await q("SELECT platform_media_id AS id, caption, permalink, thumbnail_url, media_kind FROM publications ORDER BY 1");
    expect(pubs.find((p) => p.id === "m-old")).toMatchObject({ caption: "from buzzfy", permalink: "https://www.instagram.com/p/O/", thumbnail_url: "https://cdn/o.jpg", media_kind: "carousel" });
    expect(pubs.find((p) => p.id === "m-new")).toMatchObject({ thumbnail_url: "https://cdn/n.jpg", media_kind: "reel" });
    const obs = await q(`SELECT p.platform_media_id AS id, o.metric_name, o.quality, o.source FROM metric_observations o JOIN publications p ON p.id=o.publication_id`);
    expect(obs.filter((o) => o.id === "m-new").every((o) => o.quality === "provisional")).toBe(true);
    expect(obs.filter((o) => o.id === "m-old").every((o) => o.quality === "ok")).toBe(true);
    expect(obs.filter((o) => o.id === "m-new").map((o) => o.metric_name)).toContain("ig_reels_avg_watch_time");
    expect(obs.filter((o) => o.id === "m-old").map((o) => o.metric_name)).toContain("follows"); // carousel-only metric
    expect(obs.filter((o) => o.id === "m-oldest").map((o) => o.metric_name).sort()).toEqual(["comments", "likes"]); // beyond insightsLimit
    expect(obs.every((o) => o.source === "instagram_api")).toBe(true);
  });

  it("stores the follower count and yesterday's account totals as intervals", async () => {
    const rows = await q("SELECT metric_name, kind, value::float AS v, interval_end - interval_start AS span FROM metric_observations WHERE publication_id IS NULL ORDER BY metric_name");
    expect(rows.find((r) => r.metric_name === "account_followers_count")).toMatchObject({ kind: "gauge", v: 32400 });
    expect(rows.find((r) => r.metric_name === "account_reach")).toMatchObject({ kind: "interval", v: 123 });
  });

  it("is idempotent within the same minute and records failures without aborting", async () => {
    const before = (await q("SELECT count(*)::int AS n FROM metric_observations"))[0].n;
    const f = graph({ failInsightsFor: "m-new" });
    const c = new InstagramClient({ token: "EAAfake", igUserId: "17841", appId: "app", appSecret: "sec", fetchImpl: f.impl, sleeper: async () => {} });
    const s = await syncInstagram(db, c, { mediaLimit: 10, insightsLimit: 2, now });
    expect(s.reconciledPlaceholder).toBe(false);
    expect(s.insights.failures).toHaveLength(1);
    expect(s.insights.failures[0]).toMatch(/^m-new: permission/);
    const after = (await q("SELECT count(*)::int AS n FROM metric_observations"))[0].n;
    expect(after).toBe(before);
    const [integ] = await q("SELECT last_error FROM platform_integrations");
    expect(integ.last_error).toMatch(/m-new/);
  });

  it("refuses to sync with an invalid token", async () => {
    const f = fakeFetch([{ match: path("/debug_token"), respond: () => ({ body: { data: { is_valid: false, expires_at: 1 } } }) }]);
    const c = new InstagramClient({ token: "EAAfake", igUserId: "17841", appId: "app", appSecret: "sec", fetchImpl: f.impl });
    await expect(syncInstagram(db, c, { mediaLimit: 1, insightsLimit: 1, now })).rejects.toThrow(/invalid or expired/);
  });

  it("backfills settled account days once and re-reads only recent days", async () => {
    const f = graph();
    const c = new InstagramClient({ token: "EAAfake", igUserId: "17841", appId: "app", appSecret: "sec", fetchImpl: f.impl, sleeper: async () => {} });
    const later = new Date(now.getTime() + 2 * 60_000);
    const s = await syncInstagram(db, c, { mediaLimit: 1, insightsLimit: 0, now: later, accountDays: 5 });
    const days = await q("SELECT DISTINCT interval_start FROM metric_observations WHERE metric_name='account_views' AND breakdown='{}'::jsonb");
    expect(days.length).toBe(5);
    const split = await q("SELECT DISTINCT breakdown->>'follower_type' AS t, breakdown FROM metric_observations WHERE metric_name='account_views' AND breakdown <> '{}'::jsonb ORDER BY 1");
    expect(split.map((r) => r.breakdown)).toEqual([{ follower_type: "FOLLOWER" }, { follower_type: "NON_FOLLOWER" }]);
    expect(s.account.error).toBeUndefined();
    const calls = () => f.calls.filter((u) => u.pathname.endsWith("/17841/insights")).length;
    const before = calls();
    await syncInstagram(db, c, { mediaLimit: 1, insightsLimit: 0, now: new Date(later.getTime() + 60_000), accountDays: 5 });
    // settled days (3 of the 5, older than 48 h) are skipped; the 2 recent days are re-read (4 calls each)
    expect(calls() - before).toBe(2 * 4);
  });
});
