import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureIntegration, loadTokens, markReauthRequired, saveTokens } from "../../src/connectors/oauth.ts";
import { TikTokClient } from "../../src/connectors/tiktok.ts";
import { COVER_TTL_MS, syncTikTok } from "../../src/connectors/tiktokSync.ts";
import { YouTubeClient } from "../../src/connectors/youtube.ts";
import { syncYouTube } from "../../src/connectors/youtubeSync.ts";
import { pacificMidnight, recordQuotaUse } from "../../src/connectors/quota.ts";
import { noSleep, recordingFetch } from "../fakes/http.ts";
import { freshDb } from "./helpers.ts";

let db: pg.Client;
const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
const fastRetry = { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 };
const now = new Date(Date.now() - 60_000);

beforeAll(async () => { db = await freshDb(); });
afterAll(async () => { await db?.end(); });

describe("token storage", () => {
  it("encrypts tokens at rest, binds them to the row, and records scopes", async () => {
    const acct = (await q("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('tiktok','oid-1','hak1m') RETURNING id"))[0].id;
    const id = await ensureIntegration(db, acct, "tiktok_display", "v2");
    expect(await ensureIntegration(db, acct, "tiktok_display", "v2")).toBe(id);
    const key = randomBytes(32);
    await saveTokens(db, id, { accessToken: "act.secret", refreshToken: "rft.secret", accessExpiresAt: new Date(now.getTime() + 86_400_000), scopes: ["video.list", "user.info.basic"] }, key, "k1");
    const raw = (await q("SELECT access_token_enc, status FROM platform_integrations WHERE id=$1", [id]))[0];
    expect(raw.status).toBe("active");
    expect(Buffer.from(raw.access_token_enc).toString("utf8")).not.toContain("act.secret");
    const t = await loadTokens(db, id, key);
    expect(t).toMatchObject({ accessToken: "act.secret", refreshToken: "rft.secret" });
    expect([...t!.scopes].sort()).toEqual(["user.info.basic", "video.list"]);
    await expect(loadTokens(db, id, randomBytes(32))).rejects.toThrow();
  });

  it("raises one critical re-auth alert per 12 h", async () => {
    const id = (await q("SELECT id FROM platform_integrations LIMIT 1"))[0].id;
    await markReauthRequired(db, id, "invalid_grant");
    await markReauthRequired(db, id, "invalid_grant");
    expect((await q("SELECT count(*)::int AS n FROM alerts WHERE dedupe_key=$1", [`reauth:${id}`]))[0].n).toBe(1);
    expect((await q("SELECT status FROM platform_integrations WHERE id=$1", [id]))[0].status).toBe("expired");
  });
});

describe("syncTikTok", () => {
  const created = Math.floor(now.getTime() / 1000);
  const fake = () => recordingFetch((req) => {
    if (req.url.pathname.endsWith("/v2/user/info/")) return { body: { data: { user: { open_id: "oid-1", username: "hak1m", display_name: "Hakim", follower_count: 1200, video_count: 2 } }, error: { code: "ok" } } };
    if (req.url.pathname.endsWith("/v2/video/list/")) return { body: { data: { videos: [
      { id: "t1", create_time: created - 3600, video_description: "new one", share_url: "https://www.tiktok.com/@hak1m/video/t1", cover_image_url: "https://p16/c1.jpg", duration: 14.5, view_count: 900, like_count: 80, comment_count: 4, share_count: 2 },
      { id: "t2", create_time: created - 86_400 * 9, video_description: "", view_count: 5000, like_count: 300 },
    ], cursor: 0, has_more: false }, error: { code: "ok" } } };
    return undefined;
  });

  it("stores videos, cover expiry and public counters", async () => {
    const f = fake();
    const s = await syncTikTok(db, new TikTokClient("t", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep }), { videoLimit: 20, now });
    expect(s.videos).toEqual({ seen: 2, inserted: 2, updated: 0 });
    const p = (await q("SELECT * FROM publications WHERE platform_media_id='t1'"))[0];
    expect(p.duration_ms).toBe(14_500);
    expect(new Date(p.thumbnail_expires_at).getTime()).toBe(now.getTime() + COVER_TTL_MS);
    expect((await q("SELECT caption FROM publications WHERE platform_media_id='t2'"))[0].caption).toBeNull();
    const obs = await q("SELECT metric_name, value::float AS v, quality::text FROM metric_observations WHERE platform='tiktok' ORDER BY 1, 2");
    expect(obs).toContainEqual({ metric_name: "views", v: 900, quality: "provisional" });
    expect(obs).toContainEqual({ metric_name: "views", v: 5000, quality: "ok" });
    expect(obs).toContainEqual({ metric_name: "account_follower_count", v: 1200, quality: "ok" });
    // t2 has no comment/share counts: nothing stored rather than zeros
    expect(obs.filter((o) => o.metric_name === "shares")).toHaveLength(1);
    expect((await q("SELECT units_used FROM api_quota_ledger WHERE provider='tiktok_display'"))[0].units_used).toBe(2);
  });

  it("re-running in the same bucket adds no duplicate observations", async () => {
    const f = fake();
    const s = await syncTikTok(db, new TikTokClient("t", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep }), { videoLimit: 20, now });
    expect(s.videos.updated).toBe(2);
    expect(s.observations).toBe(0);
  });
});

describe("syncYouTube", () => {
  const pub = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
  const fake = (o: { analyticsFail?: boolean } = {}) => recordingFetch((req) => {
    const p = req.url.pathname;
    if (p.endsWith("/channels")) return { body: { items: [{ id: "UC7", snippet: { title: "Hakim Saif", customUrl: "@hak1msaif" }, contentDetails: { relatedPlaylists: { uploads: "UU7" } }, statistics: { subscriberCount: "1990", hiddenSubscriberCount: false } }] } };
    if (p.endsWith("/playlistItems")) return { body: { items: [{ contentDetails: { videoId: "y1" } }, { contentDetails: { videoId: "y2" } }] } };
    if (p.endsWith("/videos")) return { body: { items: [
      { id: "y2", snippet: { title: "older", publishedAt: pub(20), liveBroadcastContent: "none" }, contentDetails: { duration: "PT8M" }, status: { privacyStatus: "public" }, statistics: { viewCount: "4000", likeCount: "100", commentCount: "9" } },
      { id: "y1", snippet: { title: "newer", publishedAt: pub(2), liveBroadcastContent: "none" }, contentDetails: { duration: "PT45S" }, status: { privacyStatus: "public" }, statistics: { viewCount: "700", commentCount: "3" } },
    ] } };
    if (p.endsWith("/v2/reports")) {
      if (o.analyticsFail) return { status: 403, body: { error: { code: 403, message: "Forbidden", errors: [{ reason: "forbidden" }] } } };
      const start = req.url.searchParams.get("startDate")!;
      return { body: { columnHeaders: [{ name: "day" }, { name: "views" }, { name: "averageViewDuration" }], rows: [[start, 300, 21.5]] } };
    }
    return undefined;
  });

  it("stores channel, uploads, counters and daily analytics without pre-publish days", async () => {
    const f = fake();
    const c = new YouTubeClient("t", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep });
    const s = await syncYouTube(db, c, { videoLimit: 10, analyticsLimit: 1, analyticsDays: 28, now });
    expect(s.videos).toMatchObject({ seen: 2, inserted: 2 });
    expect(s.dataUnits).toBe(3);
    expect(s.analyticsFailures).toEqual([]);
    // only the newest video (y1) got analytics; its start date is its publish day, not 28 days ago
    const reportCalls = f.calls.filter((x) => x.url.pathname.endsWith("/v2/reports"));
    expect(reportCalls).toHaveLength(1);
    expect(reportCalls[0]!.url.searchParams.get("filters")).toBe("video==y1");
    const pubDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date(pub(2)));
    expect(reportCalls[0]!.url.searchParams.get("startDate")).toBe(pubDay);
    const ya = await q("SELECT metric_name, kind::text, quality::text, interval_start FROM metric_observations WHERE source='youtube_analytics_api' ORDER BY 1");
    expect(ya.map((r) => r.metric_name)).toEqual(["yta_averageViewDuration", "yta_views"]);
    expect(ya.every((r) => r.quality === "provisional")).toBe(true);
    const likes = await q("SELECT p.platform_media_id FROM metric_observations o JOIN publications p ON p.id=o.publication_id WHERE o.metric_name='data_likeCount'");
    expect(likes.map((r) => r.platform_media_id)).toEqual(["y2"]); // hidden like count on y1 is not stored as 0
    expect((await q("SELECT value::int AS v, quality::text FROM metric_observations WHERE metric_name='data_subscriberCount'"))[0]).toEqual({ v: 1990, quality: "estimated" });
    expect((await q("SELECT units_used FROM api_quota_ledger WHERE provider='youtube_data' AND window_start=$1", [pacificMidnight(now)]))[0].units_used).toBe(3);
  });

  it("records analytics failures and refuses to run past the quota reserve", async () => {
    const f = fake({ analyticsFail: true });
    const s = await syncYouTube(db, new YouTubeClient("t", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep }), { videoLimit: 10, analyticsLimit: 2, analyticsDays: 7, now });
    expect(s.analyticsFailures).toHaveLength(2);
    expect(s.analyticsFailures[0]).toMatch(/permission/);
    await recordQuotaUse(db, "youtube_data", "day", now, 9_900, 10_000, pacificMidnight(now));
    await expect(syncYouTube(db, new YouTubeClient("t", { fetchImpl: fake().impl }), { videoLimit: 10, analyticsLimit: 0, analyticsDays: 0, now })).rejects.toThrow(/budget/);
  });
});

describe("freshAccessToken", () => {
  it("keeps a valid token, refreshes near expiry (keeping Google's refresh token) and flags revoked sign-ins", async () => {
    const { freshAccessToken } = await import("../../src/connectors/tokens.ts");
    const { ApiError } = await import("../../src/connectors/http.ts");
    const acct = (await q("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('youtube','UCx','x') RETURNING id"))[0].id;
    const id = await ensureIntegration(db, acct, "youtube_data", "v3");
    const key = randomBytes(32);
    const t0 = new Date("2026-12-15T10:00:00Z");
    await saveTokens(db, id, { accessToken: "a1", refreshToken: "r1", accessExpiresAt: new Date(t0.getTime() + 3_600_000), scopes: ["s"] }, key, "k1");
    let refreshed = 0;
    const refresh = async () => { refreshed++; return { accessToken: "a2", accessExpiresAt: new Date(t0.getTime() + 7_200_000), scopes: [] }; };
    expect((await freshAccessToken(db, id, key, "k1", refresh, t0)).accessToken).toBe("a1");
    const near = new Date(t0.getTime() + 3_500_000);
    const t = await freshAccessToken(db, id, key, "k1", refresh, near);
    expect(t).toMatchObject({ accessToken: "a2", refreshToken: "r1", scopes: ["s"] });
    expect(refreshed).toBe(1);
    expect((await loadTokens(db, id, key))!.refreshToken).toBe("r1");
    const revoked = async (): Promise<never> => { throw new ApiError("bad", 400, "invalid_grant", "auth"); };
    await expect(freshAccessToken(db, id, key, "k1", revoked, new Date(t0.getTime() + 8_000_000))).rejects.toThrow(/sign-in command/);
    expect((await q("SELECT status FROM platform_integrations WHERE id=$1", [id]))[0].status).toBe("expired");
  });
});

describe("value sign rule", () => {
  it("allows negative net interval values but refuses negative cumulative counters", async () => {
    const acct = (await q("SELECT id FROM social_accounts WHERE platform='youtube' LIMIT 1"))[0].id;
    const base = "INSERT INTO metric_observations (platform, social_account_id, metric_name, kind, value, observed_at, interval_start, interval_end, source, quality, dedupe_key) VALUES ('youtube',$1,$2,$3,$4,now(),$5,$6,'youtube_analytics_api','ok',$7)";
    await db.query(base, [acct, "yta_likes", "interval", -2, "2026-12-01T08:00:00Z", "2026-12-02T08:00:00Z", "neg-interval"]);
    await expect(db.query(base, [acct, "data_viewCount", "cumulative", -1, null, null, "neg-cumulative"])).rejects.toThrow(/metric_observations_value_sign/);
  });
});

describe("syncYouTube fullHistory", () => {
  it("backfills from the publish day once, then only re-fetches the latency window", async () => {
    const d = await freshDb();
    const days = (a: string, b: string) => { const out: string[] = []; for (let t = Date.parse(`${a}T12:00:00Z`); t <= Date.parse(`${b}T12:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10)); return out; };
    const published = new Date(Date.now() - 20 * 86_400_000).toISOString();
    const f = recordingFetch((req) => {
      const p = req.url.pathname;
      if (p.endsWith("/channels")) return { body: { items: [{ id: "UCh", snippet: { title: "H" }, contentDetails: { relatedPlaylists: { uploads: "UUh" } }, statistics: { hiddenSubscriberCount: true } }] } };
      if (p.endsWith("/playlistItems")) return { body: { items: [{ contentDetails: { videoId: "v1" } }] } };
      if (p.endsWith("/videos")) return { body: { items: [{ id: "v1", snippet: { title: "t", publishedAt: published }, statistics: { viewCount: "5" } }] } };
      if (p.endsWith("/v2/reports")) {
        const rows = days(req.url.searchParams.get("startDate")!, req.url.searchParams.get("endDate")!).map((dd) => [dd, 10]);
        return { body: { columnHeaders: [{ name: "day" }, { name: "views" }], rows } };
      }
      return undefined;
    });
    const mk = () => new YouTubeClient("t", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep });
    const now1 = new Date();
    await syncYouTube(d, mk(), { videoLimit: 10, analyticsLimit: 10, analyticsDays: 0, fullHistory: true, now: now1 });
    const reports = () => f.calls.filter((c) => c.url.pathname.endsWith("/v2/reports"));
    const pubDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date(published));
    expect(reports()[0]!.url.searchParams.get("startDate")).toBe(pubDay);
    const firstCount = (await d.query("SELECT count(*)::int AS n FROM metric_observations WHERE metric_name='yta_views'")).rows[0].n;
    expect(firstCount).toBeGreaterThanOrEqual(19);
    await syncYouTube(d, mk(), { videoLimit: 10, analyticsLimit: 10, analyticsDays: 0, fullHistory: true, now: new Date(now1.getTime() + 61_000) });
    const second = reports()[1]!.url.searchParams.get("startDate")!;
    expect(second > pubDay).toBe(true);
    const span = days(second, reports()[1]!.url.searchParams.get("endDate")!).length;
    expect(span).toBeLessThanOrEqual(5);
    await d.end();
  });
});
