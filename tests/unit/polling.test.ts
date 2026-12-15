import { describe, expect, it } from "vitest";
import { LIMITS, nextIntervalMin, planBudget, steadyStatePollsPerDay, tierFor } from "../../src/polling/schedule.js";

describe("polling tiers", () => {
  it("matches the requested cadence by age", () => {
    expect(tierFor(0).intervalMin).toBe(1);
    expect(tierFor(59).intervalMin).toBe(1);
    expect(tierFor(60).intervalMin).toBe(5);
    expect(tierFor(23 * 60).intervalMin).toBe(15);
    expect(tierFor(3 * 24 * 60).intervalMin).toBe(60);
    expect(tierFor(10 * 24 * 60).intervalMin).toBe(360);
    expect(tierFor(400 * 24 * 60).intervalMin).toBe(1440);
  });

  it("boosts fast growers, backs off on errors and respects observed platform refresh", () => {
    expect(nextIntervalMin({ ageMin: 120, velocityPercentile: 95 })).toBe(2.5);
    expect(nextIntervalMin({ ageMin: 10, velocityPercentile: 99 })).toBe(1);
    expect(nextIntervalMin({ ageMin: 120, consecutiveErrors: 3 })).toBe(40);
    expect(nextIntervalMin({ ageMin: 10, observedUpdateIntervalMin: 5 })).toBe(5);
    expect(nextIntervalMin({ ageMin: 3000, consecutiveErrors: 10 })).toBe(360);
  });
});

describe("request budget", () => {
  it("counts 428 polls per post over its first 30 days", () => {
    const polls = steadyStatePollsPerDay({ platform: "instagram", newPostsPerDay: 1, libraryOlderThan30d: 0, itemsPerRequest: 1, unitsPerRequest: 1, overheadRequestsPerDay: 0 });
    expect(Math.round(polls)).toBe(60 + 60 + 72 + 144 + 92);
  });

  it("YouTube default quota fits batched polling for 13 Shorts/day", () => {
    const r = planBudget(
      { platform: "youtube", newPostsPerDay: 13, libraryOlderThan30d: 500, itemsPerRequest: 50, unitsPerRequest: 1, overheadRequestsPerDay: 200 },
      LIMITS.youtubeData,
    );
    expect(r.fits).toBe(true);
    expect(r.unitsPerDay).toBeLessThan(10_000);
  });

  it("TikTok per-minute limit is far from binding with 20-id batches", () => {
    const r = planBudget(
      { platform: "tiktok", newPostsPerDay: 13, libraryOlderThan30d: 300, itemsPerRequest: 20, unitsPerRequest: 1, overheadRequestsPerDay: 100 },
      LIMITS.tiktokVideoQuery,
    );
    expect(r.fits).toBe(true);
    expect(r.peakRequestsPerMin).toBeLessThan(10);
  });

  it("scales intervals when Instagram impressions are too low for the plan", () => {
    const r = planBudget(
      { platform: "instagram", newPostsPerDay: 52, libraryOlderThan30d: 1000, itemsPerRequest: 1, unitsPerRequest: 1, overheadRequestsPerDay: 300 },
      LIMITS.instagram(10),
    );
    expect(r.fits).toBe(false);
    expect(r.requiredScale).toBeGreaterThan(1);
    expect(Number.isFinite(r.requiredScale)).toBe(true);
    const impossible = planBudget(
      { platform: "instagram", newPostsPerDay: 52, libraryOlderThan30d: 1000, itemsPerRequest: 1, unitsPerRequest: 1, overheadRequestsPerDay: 300 },
      LIMITS.instagram(1),
    );
    expect(impossible.requiredScale).toBe(Number.POSITIVE_INFINITY); // first-hour minute polling alone exceeds the budget
    const ok = planBudget(
      { platform: "instagram", newPostsPerDay: 52, libraryOlderThan30d: 1000, itemsPerRequest: 1, unitsPerRequest: 1, overheadRequestsPerDay: 300 },
      LIMITS.instagram(50_000),
    );
    expect(ok.fits).toBe(true);
  });
});
