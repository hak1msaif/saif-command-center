import { describe, expect, it } from "vitest";
import { METRICS, UnsupportedMetricError, assertSupported, metricsFor } from "../../src/platforms/registry.ts";

describe("metric registry", () => {
  it("has unique keys and an official source for every metric", () => {
    const keys = METRICS.map((m) => `${m.platform}:${m.provider}:${m.metricName}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const m of METRICS) expect(m.sourceDocUrl).toMatch(/^https:\/\/(developers\.facebook|developers\.tiktok|business-api\.tiktok|developers\.google)\.com\//);
  });

  it("rejects deprecated or invented Instagram fields", () => {
    expect(() => assertSupported("instagram", "instagram_login", "impressions")).toThrow(UnsupportedMetricError);
    expect(() => assertSupported("instagram", "instagram_login", "plays")).toThrow(/Deprecated/);
    expect(() => assertSupported("instagram", "instagram_login", "trial_reel_non_follower_reach")).toThrow(UnsupportedMetricError);
    expect(() => assertSupported("instagram", "instagram_login", "made_up_metric")).toThrow(/not a documented metric/);
  });

  it("enforces media-type applicability", () => {
    expect(assertSupported("instagram", "instagram_login", "ig_reels_avg_watch_time", "reel").unit).toBe("milliseconds");
    expect(() => assertSupported("instagram", "instagram_login", "ig_reels_avg_watch_time", "story")).toThrow(/does not apply/);
    expect(() => assertSupported("instagram", "instagram_login", "follows", "reel")).toThrow(/does not apply/);
  });

  it("treats Facebook Login the same as Instagram Login for insights", () => {
    expect(assertSupported("instagram", "instagram_facebook_login", "views", "reel").metricName).toBe("views");
  });

  it("blocks unverified TikTok Business fields until confirmed", () => {
    expect(() => assertSupported("tiktok", "tiktok_business", "biz_average_time_watched")).toThrow(/not yet verified/);
    expect(assertSupported("tiktok", "tiktok_business", "biz_average_time_watched", undefined, { allowUnverified: true }).evidence).toBe("unverified");
  });

  it("lists what to request for a Reel", () => {
    const names = metricsFor("instagram", "instagram_login", "reel").map((m) => m.metricName);
    expect(names).toEqual(expect.arrayContaining(["views", "reach", "likes", "shares", "saved", "ig_reels_avg_watch_time"]));
    expect(names).not.toContain("follows");
    expect(names).not.toContain("replies");
  });

  it("separates YouTube public counters from Analytics values", () => {
    const data = assertSupported("youtube", "youtube_data", "data_viewCount");
    const analytics = assertSupported("youtube", "youtube_analytics", "yta_views");
    expect(data.kind).toBe("cumulative");
    expect(analytics.kind).toBe("interval");
    expect(analytics.latencyNote).toMatch(/48-72h/);
  });
});
