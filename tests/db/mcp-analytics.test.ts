import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audience, followerGrowth, listVideos, platformOverview, trialReelResults, videoPerformance } from "../../src/mcp/analytics.ts";
import { freshDb } from "./helpers.ts";

// Hakim, Dec 16: expose analytics through MCP so the Chief Creative Director can read platform metrics, single-video
// performance, audience intelligence and Trial Reel results. Same data rules as the dashboard.

let db: pg.Client;
let ig: string, tt: string, rival: string;
const NOW = new Date(Date.now() - 60_000); // observations may not be in the future (DB check)
const H = 3_600_000;
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * H);
let key = 0;
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];

async function pub(acct: string, platform: string, mediaId: string, hoursAgo: number, o: { trial?: boolean; kind?: string; caption?: string } = {}) {
  return (await one(
    `INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, caption, published_at, is_trial_reel, profile_grid_visible, reel_class, reel_class_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::reel_class, 'owner') RETURNING id`,
    [acct, platform, mediaId, o.kind ?? "reel", o.caption ?? mediaId, at(hoursAgo), !!o.trial, !o.trial, o.trial ? "trial" : "original"])).id as string;
}
async function obs(acct: string, platform: string, pubId: string | null, metric: string, value: number, hoursAgo: number,
  o: { kind?: string; source?: string; quality?: string; breakdown?: object; start?: Date; end?: Date; supersedes?: string } = {}) {
  return (await one(
    `INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, kind, value, breakdown, observed_at, interval_start, interval_end, source, quality, dedupe_key, supersedes_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [platform, acct, pubId, metric, o.kind ?? (pubId ? "cumulative" : "gauge"), value, JSON.stringify(o.breakdown ?? {}), at(hoursAgo), o.start ?? null, o.end ?? null,
      o.source ?? (platform === "instagram" ? "instagram_api" : "tiktok_display_api"), o.quality ?? "ok", `k${key++}`, o.supersedes ?? null])).id as string;
}
/** One collection run: all metrics for a post at the same moment. */
async function run(acct: string, platform: string, p: string, hoursAgo: number, m: Record<string, number>) {
  for (const [k, v] of Object.entries(m)) await obs(acct, platform, p, k, v, hoursAgo);
}

let reelA: string, reelB: string, trial1: string, trial2: string, trial3: string, ttVid: string;

beforeAll(async () => {
  db = await freshDb();
  ig = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram','1784','hak1msaif') RETURNING id")).id;
  tt = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('tiktok','tt1','hak1m') RETURNING id")).id;
  rival = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle, is_owned) VALUES ('instagram','999','someone_else', false) RETURNING id")).id;

  // Followers: 40 days ago 30,000; 10 days ago 31,500 (a rejected 99,999 must be ignored); now 32,300.
  await obs(ig, "instagram", null, "account_followers_count", 30_000, 40 * 24);
  await obs(ig, "instagram", null, "account_followers_count", 31_500, 10 * 24);
  await obs(ig, "instagram", null, "account_followers_count", 99_999, 5, { quality: "rejected" });
  await obs(ig, "instagram", null, "account_followers_count", 32_300, 1);
  await obs(tt, "tiktok", null, "account_follower_count", 5_000, 2);
  await obs(tt, "tiktok", null, "account_likes_count", 120_000, 2);

  // Regular reel A (5 days old): latest valid run 2 h ago. A later rejected value must not be used.
  reelA = await pub(ig, "instagram", "A", 5 * 24, { caption: "Morning routine reel" });
  await run(ig, "instagram", reelA, 3 * 24, { views: 5_000, likes: 200, comments: 10, shares: 20, saved: 30, total_interactions: 260 });
  await run(ig, "instagram", reelA, 2, { views: 10_000, likes: 400, comments: 20, shares: 50, saved: 60, total_interactions: 530, reach: 8_000, ig_reels_avg_watch_time: 6_500, reels_skip_rate: 41.2 });
  await obs(ig, "instagram", reelA, "views", 99_999, 1, { quality: "rejected" });
  reelB = await pub(ig, "instagram", "B", 6 * 24, { caption: "Gym day" });
  await run(ig, "instagram", reelB, 2, { views: 2_000, likes: 50, comments: 5, shares: 4, saved: 2, total_interactions: 61 });

  // Trial Reels: three at ~4 days old with different views; trial3 is young (10 h).
  trial1 = await pub(ig, "instagram", "T1", 4 * 24, { trial: true });
  trial2 = await pub(ig, "instagram", "T2", 4 * 24, { trial: true });
  trial3 = await pub(ig, "instagram", "T3", 10, { trial: true });
  await run(ig, "instagram", trial1, 1, { views: 30_000, shares: 300, saved: 100 });
  await run(ig, "instagram", trial2, 1, { views: 10_000, shares: 20, saved: 5 });
  await run(ig, "instagram", trial3, 1, { views: 900 });

  // Experiment with two variants observed at similar ages.
  const mc = await one("INSERT INTO master_contents (working_title) VALUES ('Hook test') RETURNING id");
  const ex = await one("INSERT INTO trial_experiments (experiment_code, master_content_id, tested_variable) VALUES ('EXP-2026-0001', $1, 'hook') RETURNING id", [mc.id]);
  await db.query("INSERT INTO trial_variations (experiment_id, variation_code, publication_id) VALUES ($1,'V1',$2), ($1,'V2',$3)", [ex.id, trial1, trial2]);

  // TikTok video: no reach, saves or watch time from that API.
  ttVid = await pub(tt, "tiktok", "tt-v1", 3 * 24, { kind: "video" });
  await run(tt, "tiktok", ttVid, 3, { views: 4_000, likes: 300, comments: 12, shares: 9 });

  // Someone else's account must never appear.
  const rp = await pub(rival, "instagram", "R1", 24);
  await run(rival, "instagram", rp, 1, { views: 9_999_999 });

  // Instagram 30-day account totals: the import and the live API stored the same window; live wins, never summed.
  const ws = new Date(NOW.getTime() - 30 * 24 * H), we = new Date(NOW.getTime() - 12 * H);
  await obs(ig, "instagram", null, "account_views", 900_000, 10, { kind: "interval", start: ws, end: we, source: "buzzfy" });
  await obs(ig, "instagram", null, "account_views", 1_000_000, 8, { kind: "interval", start: ws, end: we });
  await obs(ig, "instagram", null, "account_views", 600_000, 8, { kind: "interval", start: ws, end: we, breakdown: { follower_type: "NON_FOLLOWER" } });
  await obs(ig, "instagram", null, "account_views", 400_000, 8, { kind: "interval", start: ws, end: we, breakdown: { follow_type: "FOLLOWER" } });

  // Daily follows/unfollows: two good days and one suspect day.
  for (const [d, f, u, q] of [[3, 120, 20, "ok"], [2, 100, 30, "ok"], [1, 5_000, 0, "suspect"]] as const) {
    const s = new Date(Math.floor(NOW.getTime() / (24 * H)) * 24 * H - d * 24 * H), e = new Date(s.getTime() + 24 * H);
    await obs(ig, "instagram", null, "account_follows_and_unfollows", f, 1, { kind: "interval", start: s, end: e, breakdown: { follow_type: "FOLLOWER" }, quality: q });
    await obs(ig, "instagram", null, "account_follows_and_unfollows", u, 1, { kind: "interval", start: s, end: e, breakdown: { follow_type: "NON_FOLLOWER" }, quality: q });
  }

  // Audience distributions.
  const as = new Date(NOW.getTime() - 90 * 24 * H);
  for (const [age, v] of [["18-24", 40], ["25-34", 35], ["35-44", 15]] as const) {
    await obs(ig, "instagram", null, "account_follower_demographics", v, 3, { kind: "distribution", start: as, end: at(3), breakdown: { age, measure: "share_pct", timeframe: "this_month" } });
  }
  for (const [h, v] of [["18:00", 13_000], ["06:00", 4_000], ["12:00", 9_000]] as const) {
    await obs(ig, "instagram", null, "account_online_followers", v, 3, { kind: "distribution", start: as, end: at(3), breakdown: { timezone: "America/New_York", hour_local: h } });
  }
  await db.query(`INSERT INTO app_settings (key, value) VALUES ('follower_goals', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [JSON.stringify({ combined: { target: 100_000, by: null }, instagram: { target: 50_000, by: "2027-12-31" } })]);
});
afterAll(async () => { await db?.end(); });

describe("MCP analytics", () => {
  it("overview: followers with change, posts in window, live account totals, no other accounts", async () => {
    const o = await platformOverview(db, { days: 30 }, NOW);
    expect(o.accounts.map((a) => a.handle)).toEqual(["hak1msaif", "hak1m"]);
    const a = o.accounts[0]!;
    expect(a.followers).toMatchObject({ current: 32_300, change_in_window: 2_300 });
    expect(a.posts_published_in_window).toMatchObject({ posts: 5, trial_reels: 3, original_posts: 2 });
    // Reel A uses its last valid views (the 2 h run), not the rejected 99,999.
    expect(a.posts_published_in_window.views).toBe(10_000 + 2_000 + 30_000 + 10_000 + 900);
    const views = a.account_totals!.filter((w) => w.metric === "account_views");
    expect(views.find((w) => !w.breakdown)).toMatchObject({ value: 1_000_000, source: "instagram_api" });
    expect(views.find((w) => w.breakdown?.follower_type === "FOLLOWER")).toMatchObject({ value: 400_000 });
    const t = o.accounts[1]!;
    expect(t.followers).toMatchObject({ current: 5_000, change_in_window: null });
    expect(t.account_gauges).toEqual([expect.objectContaining({ metric: "account_likes_count", value: 120_000 })]);
  });

  it("lists videos with same-run ratios, null for metrics a platform lacks, and sorting", async () => {
    const all = await listVideos(db, {});
    expect(all.total).toBe(6);
    expect(all.videos.some((v) => v.caption === "R1")).toBe(false);
    const a = all.videos.find((v) => v.id === reelA)!;
    expect(a).toMatchObject({ views: 10_000, reach: 8_000, engagement_rate_pct: 5.3, shares_per_1k: 5, saves_per_1k: 6, skip_rate_pct: 41.2 });
    const t = all.videos.find((v) => v.id === ttVid)!;
    expect(t).toMatchObject({ reach: null, saves: null, avg_watch_ms: null, views: 4_000 });
    const top = await listVideos(db, { sort: "views", limit: 2 });
    expect(top.videos[0]!.id).toBe(trial1);
    expect(top.videos[1]!.views).toBe(10_000);
    expect((await listVideos(db, { trial: true })).total).toBe(3);
    expect((await listVideos(db, { platform: "tiktok" })).videos.map((v) => v.id)).toEqual([ttVid]);
    expect((await listVideos(db, { search: "gym" })).videos.map((v) => v.id)).toEqual([reelB]);
    await expect(listVideos(db, { since: "not a date" })).rejects.toThrow(/since must be a date/);
  });

  it("one video: snapshot, history, peers and experiment; refuses other accounts' videos", async () => {
    const v = await videoPerformance(db, reelA);
    expect(v.snapshot).toMatchObject({ views: 10_000, engagements: 530, engagement_rate_pct: 5.3 });
    expect(v.views_history.points.map((p) => p.views)).toEqual([5_000, 10_000]);
    expect(v.latest_by_metric.find((m) => m.metric === "views")).toMatchObject({ value: 10_000 });
    expect(v.vs_similar_posts).toMatchObject({ peers: 1, median_views: 2_000, views_percentile: 100 }); // reel B, observed at a similar age
    const t1 = await videoPerformance(db, "T1");
    expect(t1.trial_experiments).toEqual([expect.objectContaining({ experiment: "EXP-2026-0001", variation: "V1" })]);
    expect(t1.vs_similar_posts).toMatchObject({ peers: 1, median_views: 10_000, views_percentile: 100 });
    await expect(videoPerformance(db, "R1")).rejects.toThrow(/No video/);
  });

  it("audience: grouped by dimension with the window; hours in order; follower split", async () => {
    const a = await audience(db, {});
    expect(a.accounts).toHaveLength(1);
    const d = a.accounts[0]!.distributions;
    expect(d.find((x) => x.dimension === "age")!.values.map((v) => v.key)).toEqual(["18-24", "25-34", "35-44"]);
    const hours = d.find((x) => x.dimension === "hour_local")!;
    expect(hours).toMatchObject({ timezone: "America/New_York" });
    expect(hours.values.map((v) => v.key)).toEqual(["06:00", "12:00", "18:00"]);
    expect(a.accounts[0]!.followers_vs_non_followers!.map((s) => [s.follower_type, s.value]).sort()).toEqual([["FOLLOWER", 400_000], ["NON_FOLLOWER", 600_000]]);
  });

  it("follower growth: suspect days left out of totals, goals, combined is not unique people", async () => {
    const g = await followerGrowth(db, { days: 30 }, NOW);
    const i = g.accounts.find((a) => a.platform === "instagram")!;
    expect(i.daily_follows).toMatchObject({ total_follows: 220, total_net: 170, days_with_data: 3 });
    expect(i.goal).toMatchObject({ target: 50_000, remaining: 17_700 });
    expect(i.goal!.needed_per_day).toBeGreaterThan(0);
    expect(i.daily_counts.map((d) => d.value)).toEqual([31_500, 32_300]);
    expect(g.combined).toMatchObject({ value: 37_300, goal: { target: 100_000, remaining: 62_700, needed_per_day: null } });
    expect(g.combined!.note).toMatch(/not unique people/);
  });

  it("trial results: index vs same-age median, best ranks only trials ≥48 h, experiment verdict", async () => {
    const r = await trialReelResults(db, { sort: "best" });
    expect(r.classification).toMatchObject({ trial_reels: 3 });
    expect(r.trials.map((t) => t.id)).toEqual([trial1, trial2]);
    expect(r.bucket_medians["2-7d"]).toBe(30_000); // two trials in the bucket: upper middle
    expect(r.trials[0]).toMatchObject({ index_vs_similar_age: 1, shares_per_1k: 10 });
    expect(r.experiments[0]).toMatchObject({ code: "EXP-2026-0001", suggested_winner: "V1" });
    expect((await trialReelResults(db, {})).trials[0]!.id).toBe(trial3);
  });
});
