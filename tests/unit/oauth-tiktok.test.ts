import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { makeCodeVerifier, needsRefresh, rfc7636Challenge, tiktokCodeChallenge } from "../../src/connectors/oauth.ts";
import {
  TikTokClient, classifyTikTokError, exchangeTikTokCode, refreshTikTokToken, tiktokAuthorizeUrl,
} from "../../src/connectors/tiktok.ts";
import { noSleep, recordingFetch } from "../fakes/http.ts";

const cfg = { clientKey: "ck", clientSecret: "cs", redirectUri: "http://localhost:3000/api/auth/tiktok/callback/" };
const fastRetry = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 };

describe("PKCE helpers", () => {
  it("makes RFC 7636 verifiers", () => {
    const v = makeCodeVerifier();
    expect(v).toMatch(/^[A-Za-z0-9\-._~]{64}$/);
    expect(() => makeCodeVerifier(42)).toThrow();
  });
  it("TikTok challenge is hex sha256; Google's is base64url", () => {
    expect(tiktokCodeChallenge("abc")).toBe(createHash("sha256").update("abc").digest("hex"));
    expect(rfc7636Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
  it("refreshes within the skew window", () => {
    const now = new Date("2026-12-15T10:00:00Z");
    expect(needsRefresh({ accessExpiresAt: new Date("2026-12-15T10:04:00Z") }, now)).toBe(true);
    expect(needsRefresh({ accessExpiresAt: new Date("2026-12-15T11:00:00Z") }, now)).toBe(false);
  });
});

describe("TikTok auth", () => {
  it("builds the authorize URL with exact redirect and hex S256 challenge", () => {
    const { url, state } = tiktokAuthorizeUrl(cfg, "verifier-".padEnd(50, "x"), "st8");
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://www.tiktok.com/v2/auth/authorize/");
    expect(u.searchParams.get("redirect_uri")).toBe(cfg.redirectUri);
    expect(u.searchParams.get("scope")).toBe("user.info.basic,user.info.profile,user.info.stats,video.list");
    expect(u.searchParams.get("code_challenge")).toMatch(/^[0-9a-f]{64}$/);
    expect(state).toBe("st8");
  });

  it("exchanges a code (form-encoded) and parses lifetimes", async () => {
    const f = recordingFetch(() => ({ body: { open_id: "oid", scope: "user.info.basic,video.list", access_token: "at", expires_in: 86400, refresh_token: "rt", refresh_expires_in: 31536000, token_type: "Bearer" } }));
    const now = new Date("2026-12-15T00:00:00Z");
    const t = await exchangeTikTokCode({ ...cfg, fetchImpl: f.impl }, "code%2Ax", "ver", now);
    const body = new URLSearchParams(f.calls[0]!.body);
    expect(f.calls[0]!.method).toBe("POST");
    expect(body.get("code")).toBe("code*x");
    expect(body.get("code_verifier")).toBe("ver");
    expect(body.get("client_secret")).toBe("cs");
    expect(t.accessExpiresAt.toISOString()).toBe("2026-12-16T00:00:00.000Z");
    expect(t.scopes).toEqual(["user.info.basic", "video.list"]);
    expect(t.subject).toBe("oid");
  });

  it("surfaces invalid_grant on refresh as an auth error", async () => {
    const f = recordingFetch(() => ({ status: 400, body: { error: "invalid_grant", error_description: "Refresh token is invalid or expired." } }));
    await expect(refreshTikTokToken({ ...cfg, fetchImpl: f.impl }, "old")).rejects.toMatchObject({ kind: "auth" });
  });

  it("classifies API errors", () => {
    expect(classifyTikTokError(200, { data: {}, error: { code: "ok", message: "" } })).toBeNull();
    expect(classifyTikTokError(429, { error: { code: "rate_limit_exceeded" } })?.kind).toBe("rate_limit");
    expect(classifyTikTokError(401, { error: { code: "access_token_invalid" } })?.kind).toBe("auth");
    expect(classifyTikTokError(403, { error: { code: "scope_not_authorized" } })?.kind).toBe("permission");
    expect(classifyTikTokError(500, { error: { code: "internal_error" } })?.kind).toBe("transient");
  });
});

describe("TikTokClient", () => {
  const vid = (i: number) => ({ id: `v${i}`, create_time: 1765000000 + i, view_count: i });

  it("paginates video/list with cursor and stops at the limit", async () => {
    const f = recordingFetch((req, n) => {
      if (!req.url.pathname.endsWith("/v2/video/list/")) return undefined;
      const b = JSON.parse(req.body!);
      const start = n === 1 ? 0 : 20;
      return { body: { data: { videos: Array.from({ length: b.max_count }, (_, i) => vid(start + i)), cursor: 999 - n, has_more: true }, error: { code: "ok" } } };
    });
    const c = new TikTokClient("tok", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep });
    const out = await c.listVideos(25);
    expect(out).toHaveLength(25);
    expect(JSON.parse(f.calls[0]!.body!)).toEqual({ max_count: 20 });
    expect(JSON.parse(f.calls[1]!.body!)).toEqual({ max_count: 5, cursor: 998 });
    expect(f.calls[0]!.headers.authorization).toBe("Bearer tok");
    expect(f.calls[0]!.url.searchParams.get("fields")).toContain("view_count");
  });

  it("batches video/query at 20 ids", async () => {
    const f = recordingFetch((req) => {
      const ids: string[] = JSON.parse(req.body!).filters.video_ids;
      return { body: { data: { videos: ids.map((id) => ({ id, create_time: 1 })) }, error: { code: "ok" } } };
    });
    const c = new TikTokClient("tok", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep });
    const ids = Array.from({ length: 45 }, (_, i) => `v${i}`);
    expect(await c.queryVideos(ids)).toHaveLength(45);
    expect(f.calls.map((x) => JSON.parse(x.body!).filters.video_ids.length)).toEqual([20, 20, 5]);
  });

  it("retries rate limits then succeeds", async () => {
    const f = recordingFetch((_req, n) => n === 1
      ? { status: 429, body: { error: { code: "rate_limit_exceeded", message: "slow" } } }
      : { body: { data: { user: { open_id: "o" } }, error: { code: "ok" } } });
    const c = new TikTokClient("tok", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep });
    expect((await c.user()).open_id).toBe("o");
    expect(f.calls).toHaveLength(2);
  });

  it("keeps fetched pages when a later list page stays rate limited", async () => {
    const waits: number[] = [];
    const f = recordingFetch((_req, n) => n === 1
      ? { body: { data: { videos: Array.from({ length: 20 }, (_, i) => ({ id: `v${i}`, create_time: 1 })), cursor: 99, has_more: true }, error: { code: "ok" } } }
      : { status: 429, body: { error: { code: "rate_limit_exceeded", message: "slow" } } });
    const c = new TikTokClient("tok", { fetchImpl: f.impl, retry: fastRetry, sleeper: async (ms) => { waits.push(ms); } });
    const r = await c.listVideosPaged(100);
    expect(r.videos).toHaveLength(20);
    expect(r.error?.kind).toBe("rate_limit");
    expect(waits[0]).toBe(1500);
    await expect(c.listVideos(100)).rejects.toThrow(/slow/);
  });
});
