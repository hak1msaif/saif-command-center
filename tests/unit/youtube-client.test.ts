import { describe, expect, it } from "vitest";
import { YouTubeClient, classifyGoogleError, googleAuthorizeUrl, parseIsoDuration, refreshGoogleToken } from "../../src/connectors/youtube.ts";
import { pacificDayBounds } from "../../src/connectors/youtubeSync.ts";
import { pacificMidnight } from "../../src/connectors/quota.ts";
import { noSleep, recordingFetch } from "../fakes/http.ts";

const fastRetry = { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 };

describe("Google auth", () => {
  it("requests offline access with read-only scopes and PKCE", () => {
    const u = new URL(googleAuthorizeUrl({ clientId: "cid", redirectUri: "http://localhost:3000/api/auth/google/callback" }, "v".repeat(64), "s").url);
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it("refresh without refresh_token in response leaves it undefined", async () => {
    const f = recordingFetch(() => ({ body: { access_token: "a2", expires_in: 3599, scope: "https://www.googleapis.com/auth/youtube.readonly", token_type: "Bearer" } }));
    const t = await refreshGoogleToken({ clientId: "c", clientSecret: "s", redirectUri: "r", fetchImpl: f.impl }, "rt");
    expect(t.refreshToken).toBeUndefined();
    expect(new URLSearchParams(f.calls[0]!.body).get("grant_type")).toBe("refresh_token");
  });
  it("classifies errors (quota is not retried)", () => {
    expect(classifyGoogleError(400, { error: "invalid_grant" })?.kind).toBe("auth");
    expect(classifyGoogleError(403, { error: { code: 403, errors: [{ reason: "quotaExceeded" }] } })?.kind).toBe("other");
    expect(classifyGoogleError(403, { error: { code: 403, errors: [{ reason: "rateLimitExceeded" }] } })?.kind).toBe("rate_limit");
    expect(classifyGoogleError(403, { error: { code: 403, errors: [{ reason: "forbidden" }] } })?.kind).toBe("permission");
    expect(classifyGoogleError(200, { items: [] })).toBeNull();
  });
});

describe("helpers", () => {
  it("parses ISO 8601 durations", () => {
    expect(parseIsoDuration("PT59S")).toBe(59_000);
    expect(parseIsoDuration("PT1H2M3S")).toBe(3_723_000);
    expect(parseIsoDuration("P1DT1M")).toBe(86_460_000);
    expect(parseIsoDuration("bogus")).toBeNull();
  });
  it("computes Pacific midnights across DST", () => {
    expect(pacificMidnight(new Date("2026-12-15T10:00:00Z")).toISOString()).toBe("2026-12-15T08:00:00.000Z");
    expect(pacificMidnight(new Date("2026-07-01T06:00:00Z")).toISOString()).toBe("2026-06-30T07:00:00.000Z");
    expect(pacificDayBounds("2026-12-10")).toEqual({ start: new Date("2026-12-10T08:00:00Z"), end: new Date("2026-12-11T08:00:00Z") });
  });
});

describe("YouTubeClient", () => {
  it("pages the uploads playlist, batches videos.list at 50 and counts units", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `vid${i}`);
    const f = recordingFetch((req) => {
      const p = req.url.pathname;
      if (p.endsWith("/playlistItems")) {
        const start = req.url.searchParams.get("pageToken") ? 50 : 0;
        const n = Number(req.url.searchParams.get("maxResults"));
        return { body: { items: ids.slice(start, start + n).map((videoId) => ({ contentDetails: { videoId } })), nextPageToken: start === 0 ? "p2" : undefined } };
      }
      if (p.endsWith("/videos")) {
        const got = req.url.searchParams.get("id")!.split(",");
        return { body: { items: got.map((id) => ({ id, snippet: { title: id, publishedAt: "2026-12-01T00:00:00Z" }, contentDetails: { duration: "PT30S" }, statistics: { viewCount: "10", commentCount: "1" } })) } };
      }
      return undefined;
    });
    const c = new YouTubeClient("tok", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep });
    const got = await c.uploadIds("UUx", 60);
    expect(got).toHaveLength(60);
    const vids = await c.videos(got);
    expect(vids).toHaveLength(60);
    expect(vids[0]).toMatchObject({ viewCount: 10, commentCount: 1, durationMs: 30_000 });
    expect(vids[0]!.likeCount).toBeUndefined(); // hidden likes stay missing, never 0
    expect(c.dataUnits).toBe(4);
    expect(f.calls[0]!.headers.authorization).toBe("Bearer tok");
  });

  it("maps analytics rows by column header", async () => {
    const f = recordingFetch(() => ({ body: { columnHeaders: [{ name: "day" }, { name: "views" }, { name: "likes" }], rows: [["2026-12-10", 100, 5], ["2026-12-11", 50, 2]] } }));
    const c = new YouTubeClient("tok", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep });
    const rows = await c.videoDaily("v1", "2026-12-10", "2026-12-11", ["views", "likes"]);
    expect(rows).toEqual([{ day: "2026-12-10", values: { views: 100, likes: 5 } }, { day: "2026-12-11", values: { views: 50, likes: 2 } }]);
    expect(f.calls[0]!.url.searchParams.get("filters")).toBe("video==v1");
    expect(c.analyticsCalls).toBe(1);
  });
});
