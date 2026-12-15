import { describe, expect, it } from "vitest";
import { InstagramClient, classifyGraphError, mediaKindOf, parseBucUsage, tokenFlavor } from "../../src/connectors/instagram.ts";
import { safeUrl } from "../../src/connectors/http.ts";
import { fakeFetch, path } from "../fakes/graph.ts";

const noSleep = async () => {};
const FB = "EAAtestfacebooktoken";
const IGT = "IGQtestinstagramtoken";

describe("Instagram client basics", () => {
  it("detects token flavour and host", () => {
    expect(tokenFlavor(FB)).toBe("facebook");
    expect(tokenFlavor(IGT)).toBe("instagram");
    expect(new InstagramClient({ token: FB, igUserId: "1" }).base).toMatch(/^https:\/\/graph\.facebook\.com\/v26\.0$/);
    expect(new InstagramClient({ token: IGT, igUserId: "1" }).base).toMatch(/^https:\/\/graph\.instagram\.com\//);
  });

  it("maps media kinds using media_product_type", () => {
    expect(mediaKindOf({ media_type: "VIDEO", media_product_type: "REELS" })).toBe("reel");
    expect(mediaKindOf({ media_type: "CAROUSEL_ALBUM", media_product_type: "FEED" })).toBe("carousel");
    expect(mediaKindOf({ media_type: "IMAGE", media_product_type: "STORY" })).toBe("story");
    expect(mediaKindOf({ media_type: "IMAGE", media_product_type: "FEED" })).toBe("image");
  });

  it("classifies Graph errors", () => {
    expect(classifyGraphError(200, { data: [] })).toBeNull();
    expect(classifyGraphError(400, { error: { code: 190, message: "expired" } })!.kind).toBe("auth");
    expect(classifyGraphError(400, { error: { code: 4 } })!.kind).toBe("rate_limit");
    expect(classifyGraphError(400, { error: { code: 80002 } })!.kind).toBe("rate_limit");
    expect(classifyGraphError(403, { error: { code: 10 } })!.kind).toBe("permission");
    expect(classifyGraphError(400, { error: { code: 100 } })!.kind).toBe("invalid_param");
    expect(classifyGraphError(500, {})!.kind).toBe("transient");
  });

  it("parses X-Business-Use-Case-Usage", () => {
    const u = parseBucUsage(JSON.stringify({ "1784": [{ type: "instagram", call_count: 12, total_cputime: 30, total_time: 4, estimated_time_to_regain_access: 0 }] }));
    expect(u!.maxPercent).toBe(30);
    expect(parseBucUsage("not json")).toBeNull();
  });

  it("never leaks tokens in URLs used for errors", () => {
    expect(safeUrl("https://x.com/a?access_token=SECRET&appsecret_proof=P&fields=id")).toBe("https://x.com/a?access_token=%5BREDACTED%5D&appsecret_proof=%5BREDACTED%5D&fields=id");
  });
});

describe("Instagram client requests", () => {
  it("sends appsecret_proof with Facebook tokens and retries rate limits", async () => {
    const f = fakeFetch([{ match: path("/17841"), respond: (_u, n) => n === 1
        ? { status: 400, body: { error: { code: 4, message: "Application request limit reached" } } }
        : { body: { id: "17841", username: "hak1msaif", followers_count: 32302 }, headers: { "x-business-use-case-usage": JSON.stringify({ a: [{ call_count: 5 }] }) } } }]);
    const c = new InstagramClient({ token: FB, igUserId: "17841", appSecret: "s3cret", fetchImpl: f.impl, sleeper: noSleep });
    const a = await c.account();
    expect(a.followers_count).toBe(32302);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]!.searchParams.get("appsecret_proof")).toMatch(/^[0-9a-f]{64}$/);
    expect(c.usage!.maxPercent).toBe(5);
  });

  it("does not retry auth errors", async () => {
    const f = fakeFetch([{ match: path("/17841"), respond: () => ({ status: 400, body: { error: { code: 190, message: "Error validating access token" } } }) }]);
    const c = new InstagramClient({ token: FB, igUserId: "17841", fetchImpl: f.impl, sleeper: noSleep });
    await expect(c.account()).rejects.toMatchObject({ kind: "auth" });
    expect(f.calls).toHaveLength(1);
  });

  it("checks Facebook token lifetime with debug_token", async () => {
    const f = fakeFetch([{ match: path("/debug_token"), respond: (u) => ({ body: { data: { is_valid: true, expires_at: u.searchParams.get("access_token") === "app|sec" ? 1_800_000_000 : 1, scopes: ["instagram_basic", "instagram_manage_insights"], type: "USER" } } }) }]);
    const c = new InstagramClient({ token: FB, igUserId: "1", appId: "app", appSecret: "sec", fetchImpl: f.impl, sleeper: noSleep });
    const t = await c.checkToken();
    expect(t).toMatchObject({ valid: true, neverExpires: false, scopes: ["instagram_basic", "instagram_manage_insights"] });
    expect(t.expiresAt!.toISOString()).toBe("2027-01-15T08:00:00.000Z");
  });

  it("treats debug_token expires_at=0 as a never-expiring token", async () => {
    const f = fakeFetch([{ match: path("/debug_token"), respond: () => ({ body: { data: { is_valid: true, expires_at: 0, type: "SYSTEM_USER" } } }) }]);
    const t = await new InstagramClient({ token: FB, igUserId: "1", appId: "a", appSecret: "s", fetchImpl: f.impl }).checkToken();
    expect(t).toMatchObject({ valid: true, neverExpires: true, expiresAt: null });
  });

  it("refreshes 60-day Instagram tokens and uses the new token afterwards", async () => {
    const f = fakeFetch([
      { match: path("/refresh_access_token"), respond: () => ({ body: { access_token: "IGQnewtoken", token_type: "bearer", expires_in: 5_184_000 } }) },
      { match: path("/1"), respond: () => ({ body: { id: "1", username: "x" } }) },
    ]);
    const c = new InstagramClient({ token: IGT, igUserId: "1", fetchImpl: f.impl });
    const now = new Date("2026-12-15T10:00:00Z");
    const t = await c.checkToken(now);
    expect(t).toMatchObject({ valid: true, refreshed: true });
    expect(t.expiresAt!.toISOString()).toBe("2027-02-13T10:00:00.000Z");
    await c.account();
    expect(f.calls[1]!.searchParams.get("access_token")).toBe("IGQnewtoken");
  });

  it("paginates media and stops at the limit", async () => {
    const page = (ids: string[], after?: string) => ({
      data: ids.map((id) => ({ id, media_type: "VIDEO", media_product_type: "REELS", timestamp: "2026-12-14T00:00:00+0000" })),
      paging: after ? { cursors: { after }, next: "https://graph.facebook.com/next" } : {},
    });
    const f = fakeFetch([{ match: path("/1/media"), respond: (u) => ({ body: u.searchParams.get("after") === "c1" ? page(["3", "4"], "c2") : u.searchParams.get("after") === "c2" ? page(["5"]) : page(["1", "2"], "c1") }) }]);
    const c = new InstagramClient({ token: FB, igUserId: "1", fetchImpl: f.impl });
    expect((await c.listMedia({ limit: 10 })).map((m) => m.id)).toEqual(["1", "2", "3", "4", "5"]);
    expect((await c.listMedia({ limit: 3 })).map((m) => m.id)).toEqual(["1", "2", "3"]);
  });

  it("requests only documented metrics for the media kind and isolates rejected metrics", async () => {
    const f = fakeFetch([{
      match: path("/m1/insights"),
      respond: (u) => {
        const metric = u.searchParams.get("metric")!;
        if (metric.includes(",")) return { status: 400, body: { error: { code: 100, message: "(#100) metric[5] must be one of ..." } } };
        if (metric === "reels_skip_rate") return { status: 400, body: { error: { code: 100, message: "unsupported" } } };
        return { body: { data: [{ name: metric, period: "lifetime", values: [{ value: 7 }] }] } };
      },
    }]);
    const c = new InstagramClient({ token: FB, igUserId: "1", fetchImpl: f.impl });
    const r = await c.mediaInsights("m1", "reel");
    const bundle = f.calls[0]!.searchParams.get("metric")!.split(",");
    expect(bundle).toEqual(expect.arrayContaining(["views", "reach", "saved", "ig_reels_avg_watch_time"]));
    expect(bundle).not.toContain("impressions");
    expect(bundle).not.toContain("follows"); // not available for Reels
    expect(bundle).not.toContain("crossposted_views"); // opt-in only
    expect(r.rejected).toEqual(["reels_skip_rate"]);
    expect(r.values.views).toBe(7);
  });
});
