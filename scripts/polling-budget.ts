/**
 * Prints the request budget for the target production volume (13 originals/day, IG + TikTok, 3 IG Trial
 * Reels per original, optional YouTube Shorts) at month 1 and month 12. Run: npm run budget
 */
import { LIMITS, planBudget, type PlatformLoad } from "../src/polling/schedule.js";

const ORIGINALS = 13;
const TRIALS_PER_ORIGINAL = 3;
const IG_IMPRESSIONS_24H = Number(process.env.IG_IMPRESSIONS_24H ?? 20_000);

for (const month of [1, 12]) {
  const daysOlder = Math.max(0, month * 30 - 30);
  const loads: [PlatformLoad, Parameters<typeof planBudget>[1]][] = [
    [{ platform: "instagram", newPostsPerDay: ORIGINALS * (1 + TRIALS_PER_ORIGINAL), libraryOlderThan30d: ORIGINALS * (1 + TRIALS_PER_ORIGINAL) * daysOlder, itemsPerRequest: 1, unitsPerRequest: 1, overheadRequestsPerDay: 500 }, LIMITS.instagram(IG_IMPRESSIONS_24H)],
    [{ platform: "tiktok", newPostsPerDay: ORIGINALS, libraryOlderThan30d: ORIGINALS * daysOlder, itemsPerRequest: 20, unitsPerRequest: 1, overheadRequestsPerDay: 200 }, LIMITS.tiktokVideoQuery],
    [{ platform: "youtube", newPostsPerDay: ORIGINALS, libraryOlderThan30d: 112 + ORIGINALS * daysOlder, itemsPerRequest: 50, unitsPerRequest: 1, overheadRequestsPerDay: 300 }, LIMITS.youtubeData],
  ];
  console.log(`\nMonth ${month} (IG impressions/24h assumed ${IG_IMPRESSIONS_24H.toLocaleString()})`);
  console.table(loads.map(([l, lim]) => {
    const r = planBudget(l, lim);
    return { platform: r.platform, pollsPerDay: r.pollsPerDay, requestsPerDay: r.requestsPerDay, peakReqPerMin: r.peakRequestsPerMin, limit: `${r.limitPerWindow.toLocaleString()}/${r.windowMin}min`, utilisation: `${(r.utilisation * 100).toFixed(1)}%`, fits: r.fits, scaleNeeded: r.requiredScale };
  }));
}
