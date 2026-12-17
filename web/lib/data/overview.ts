import "server-only";
import { isOriginalSql } from "../../../src/trials/classification";
import { db } from "../db";
import type { Ctx, Platform } from "../context";
import { latestValueSql, snapshotJoinSql } from "./metrics";
import { type Account, type FollowDay, PREFER_LIVE, accountIntervals, followDays, ownedAccounts } from "./accounts";

const DAY = 86_400_000;
const VALID = `o.quality <> 'rejected' AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)`;

export interface CohortStats {
  posts: number; trials: number; regular: number; unclassified: number; views: number | null; reach: number | null; interactions: number | null; shares: number | null; saves: number | null;
  medianViews: number | null; avgWatchMs: number | null; skipRate: number | null; engagementRate: number | null; follows: number | null; profileVisits: number | null;
  withViews: number;
}

/** Lifetime-to-date totals for posts PUBLISHED in [start, end). */
export async function cohort(start: Date | null, end: Date, platform: Platform | null): Promise<CohortStats> {
  const params: unknown[] = [end];
  let w = "a.is_owned AND p.published_at < $1";
  if (start) { params.push(start); w += ` AND p.published_at >= $${params.length}`; }
  if (platform) { params.push(platform); w += ` AND p.platform = $${params.length}::platform`; }
  const r = (await db().query(
    `WITH v AS (
       SELECT p.id, p.is_trial_reel, ${isOriginalSql("p")} AS original, (p.reel_class = 'unclassified') AS unclassified, ${latestValueSql("views")} AS views, ${latestValueSql("reach")} AS reach, ${latestValueSql("interactions")} AS inter,
              ${latestValueSql("likes")} AS likes, ${latestValueSql("comments")} AS comments, ${latestValueSql("shares")} AS shares, ${latestValueSql("saves")} AS saves,
              ${latestValueSql("avgWatchMs")} AS avgwatch, ${latestValueSql("skipRate")} AS skip, ${latestValueSql("follows")} AS follows, ${latestValueSql("profileVisits")} AS visits,
              s.views AS snap_views, s.eng AS snap_eng
       FROM publications p JOIN social_accounts a ON a.id = p.social_account_id ${snapshotJoinSql()} WHERE ${w})
     SELECT count(*)::int AS posts, count(*) FILTER (WHERE is_trial_reel)::int AS trials, count(*) FILTER (WHERE original)::int AS regular, count(*) FILTER (WHERE unclassified)::int AS unclassified,
            sum(views)::float8 AS views, sum(reach)::float8 AS reach,
            sum(coalesce(inter, likes + coalesce(comments,0) + coalesce(shares,0) + coalesce(saves,0)))::float8 AS interactions,
            sum(shares)::float8 AS shares, sum(saves)::float8 AS saves,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY views)::float8 AS "medianViews",
            avg(avgwatch)::float8 AS "avgWatchMs", avg(skip)::float8 AS "skipRate",
            CASE WHEN sum(snap_views) FILTER (WHERE snap_eng IS NOT NULL) > 0
                 THEN (sum(snap_eng) FILTER (WHERE snap_views IS NOT NULL) / sum(snap_views) FILTER (WHERE snap_eng IS NOT NULL) * 100)::float8 END AS "engagementRate",
            sum(follows)::float8 AS follows, sum(visits)::float8 AS "profileVisits", count(views)::int AS "withViews"
     FROM v`,
    params,
  )).rows[0];
  return r;
}

export interface PeriodValue { value: number | null; how: string; complete: boolean; start?: Date; end?: Date }

/**
 * Account-level interval metric for a period: sums complete daily windows when we have them all; otherwise uses a single
 * stored window whose bounds match the period within 36 hours (e.g. Instagram's 30-day totals). Never extrapolates.
 */
export async function accountPeriod(accountId: string, metric: string, breakdown: Record<string, string>, start: Date | null, end: Date): Promise<PeriodValue> {
  if (!start) return { value: null, how: "Lifetime account totals aren't provided by the platform APIs", complete: false };
  const rows = await accountIntervals(accountId, [metric]);
  const bd = JSON.stringify(breakdown);
  const mine = rows.filter((r) => JSON.stringify(r.breakdown) === bd);
  const days = mine.filter((r) => new Date(r.end).getTime() - new Date(r.start).getTime() === DAY && new Date(r.start) >= new Date(start.getTime() - DAY / 2) && new Date(r.end) <= new Date(end.getTime() + DAY / 2));
  const wantDays = Math.round((end.getTime() - start.getTime()) / DAY);
  if (days.length && days.length >= wantDays - 1) {
    return { value: days.reduce((s, r) => s + r.value, 0), how: `Sum of ${days.length} daily Instagram account totals`, complete: true };
  }
  const tol = 36 * 3_600_000;
  const match = mine.find((r) => Math.abs(new Date(r.start).getTime() - start.getTime()) <= tol && Math.abs(new Date(r.end).getTime() - end.getTime()) <= tol);
  if (match) return { value: match.value, how: `Instagram account total for ${new Date(match.start).toISOString().slice(0, 10)} → ${new Date(match.end).toISOString().slice(0, 10)}`, complete: true, start: match.start, end: match.end };
  if (days.length) return { value: days.reduce((s, r) => s + r.value, 0), how: `Only ${days.length} of ${wantDays} days observed (partial)`, complete: false };
  return { value: null, how: "No account-level observation covers this period", complete: false };
}

export interface FollowerKpi {
  combined: number | null; byPlatform: Array<{ platform: Platform; handle: string; value: number | null; observedAt: Date | null; source: string | null }>;
  netGrowth: number | null; netPrev: number | null; netHow: string; gained: number | null; gainedPrev: number | null; gainedHow: string;
  dailyNet: Array<[number, number | null]>; dailyFollows: Array<[number, number | null]>; startValue: number | null; startHow: string;
  igDays: FollowDay[]; accounts: Account[];
}

function sumDays(days: FollowDay[], start: Date | null, end: Date, field: "net" | "follows"): { v: number | null; n: number; missing: number; suspect: number } {
  const from = start ? start.toISOString().slice(0, 10) : "0000";
  const to = new Date(end.getTime() - 1).toISOString().slice(0, 10);
  const inRange = days.filter((d) => d.day >= from && d.day <= to);
  const good = inRange.filter((d) => !d.suspect && d[field] !== null);
  const wanted = start ? Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY)) : inRange.length;
  return { v: good.length ? good.reduce((s, d) => s + (d[field] as number), 0) : null, n: good.length, missing: Math.max(0, wanted - good.length), suspect: inRange.filter((d) => d.suspect).length };
}

export async function followerKpis(ctx: Ctx): Promise<FollowerKpi> {
  const accounts = await ownedAccounts(ctx.platform);
  const ig = accounts.find((a) => a.platform === "instagram");
  const igDays = ig ? await followDays(ig.id) : [];
  const byPlatform = accounts.map((a) => ({ platform: a.platform, handle: a.handle, value: a.followers?.value ?? null, observedAt: a.followers?.observedAt ?? null, source: a.followers?.source ?? null }));
  const vals = byPlatform.filter((b) => b.value !== null);
  const combined = vals.length ? vals.reduce((s, b) => s + (b.value as number), 0) : null;

  const describe = (s: ReturnType<typeof sumDays>, what: string) =>
    s.v === null ? `No Instagram daily ${what} observed in this period` :
    `Instagram daily ${what}, ${s.n} day${s.n === 1 ? "" : "s"}${s.missing ? `; ${s.missing} day${s.missing === 1 ? "" : "s"} not reported` : ""}${s.suspect ? `; ${s.suspect} suspect day${s.suspect === 1 ? "" : "s"} excluded` : ""}`;
  const net = sumDays(igDays, ctx.start, ctx.end, "net");
  const netPrev = ctx.prevStart ? sumDays(igDays, ctx.prevStart, ctx.prevEnd!, "net") : null;
  const gained = sumDays(igDays, ctx.start, ctx.end, "follows");
  const gainedPrev = ctx.prevStart ? sumDays(igDays, ctx.prevStart, ctx.prevEnd!, "follows") : null;
  // A previous-period figure is only comparable when it is as complete as the current one.
  const comparable = (cur: ReturnType<typeof sumDays>, prev: ReturnType<typeof sumDays> | null) => (prev && prev.v !== null && prev.missing <= cur.missing ? prev.v : null);

  // Other platforms' net growth from their own follower gauges (latest minus last observation at/before period start).
  let otherNet = 0; let otherNetKnown = false;
  for (const a of accounts.filter((x) => x.platform !== "instagram")) {
    if (!ctx.start || a.followerHistory.length < 2) continue;
    const before = [...a.followerHistory].reverse().find((h) => new Date(h.observedAt) <= ctx.start!);
    if (before && a.followers) { otherNet += a.followers.value - before.value; otherNetKnown = true; }
  }

  const ms = (d: string) => Date.parse(`${d}T12:00:00Z`);
  const from = ctx.start ? ctx.start.toISOString().slice(0, 10) : "0000";
  const shown = igDays.filter((d) => d.day >= from);
  return {
    combined, byPlatform, accounts, igDays,
    netGrowth: net.v === null && !otherNetKnown ? null : (net.v ?? 0) + otherNet,
    netPrev: netPrev ? comparable(net, netPrev) : null,
    netHow: describe(net, "follows minus unfollows") + (otherNetKnown ? " + TikTok/YouTube follower count change" : ""),
    gained: gained.v, gainedPrev: gainedPrev ? comparable(gained, gainedPrev) : null, gainedHow: describe(gained, "follows"),
    dailyNet: shown.map((d) => [ms(d.day), d.suspect ? null : d.net]),
    dailyFollows: shown.map((d) => [ms(d.day), d.suspect ? null : d.follows]),
    startValue: null, startHow: "",
  };
}

/** Weekly publishing cadence with per-post median lifetime views (cohort by publish week). */
export async function weeklyPublishing(start: Date | null, end: Date, platform: Platform | null) {
  const params: unknown[] = [end];
  let w = "a.is_owned AND p.published_at < $1 AND p.published_at IS NOT NULL";
  if (start) { params.push(start); w += ` AND p.published_at >= $${params.length}`; }
  if (platform) { params.push(platform); w += ` AND p.platform = $${params.length}::platform`; }
  // Weeks start Monday 00:00 in the display time zone, so a Sunday-evening post isn't counted in the next week.
  params.push(process.env.DISPLAY_TIMEZONE || "America/New_York");
  const tz = `$${params.length}`;
  return (await db().query(
    `WITH v AS (SELECT p.published_at, p.is_trial_reel, ${isOriginalSql("p")} AS original, (p.reel_class = 'unclassified') AS unclassified, p.platform, ${latestValueSql("views")} AS views, ${latestValueSql("reach")} AS reach,
                  s.views AS snap_views, s.eng AS snap_eng
                FROM publications p JOIN social_accounts a ON a.id = p.social_account_id ${snapshotJoinSql()} WHERE ${w})
     SELECT extract(epoch FROM (date_trunc('week', published_at AT TIME ZONE ${tz}) AT TIME ZONE ${tz})) * 1000 AS wk,
            count(*) FILTER (WHERE original)::int AS regular, count(*) FILTER (WHERE is_trial_reel)::int AS trial, count(*) FILTER (WHERE unclassified)::int AS unclassified,
            sum(views)::float8 AS views, sum(reach)::float8 AS reach, percentile_cont(0.5) WITHIN GROUP (ORDER BY views)::float8 AS "medianViews",
            CASE WHEN sum(snap_views) FILTER (WHERE snap_eng IS NOT NULL) > 0 THEN (sum(snap_eng) FILTER (WHERE snap_views IS NOT NULL) / sum(snap_views) FILTER (WHERE snap_eng IS NOT NULL) * 100)::float8 END AS "engRate",
            count(views)::int AS n
     FROM v GROUP BY 1 ORDER BY 1`,
    params,
  )).rows.map((r) => ({ ...r, wk: Number(r.wk) })) as Array<{ wk: number; regular: number; trial: number; unclassified: number; views: number | null; reach: number | null; medianViews: number | null; engRate: number | null; n: number }>;
}

/** Instagram account-level daily totals (one row per UTC day per metric) as collected by the live sync. */
export async function accountDaily(accountId: string, metrics: string[], start: Date | null) {
  const params: unknown[] = [accountId, metrics];
  let w = "";
  if (start) { params.push(start); w = " AND o.interval_start >= $3"; }
  return (await db().query(
    `SELECT DISTINCT ON (o.metric_name, o.interval_start) o.metric_name AS metric, extract(epoch FROM o.interval_start) * 1000 AS t, o.value::float8 AS value, o.quality::text AS quality
     FROM metric_observations o
     WHERE o.social_account_id = $1 AND o.publication_id IS NULL AND o.metric_name = ANY($2) AND o.breakdown = '{}'::jsonb
       AND o.interval_end - o.interval_start = interval '1 day' AND ${VALID}${w}
     ORDER BY o.metric_name, o.interval_start, ${PREFER_LIVE}, o.observed_at DESC`,
    params,
  )).rows.map((r) => ({ ...r, t: Number(r.t) })) as Array<{ metric: string; t: number; value: number; quality: string }>;
}

export interface Mover { id: string; platform: Platform; caption: string | null; title: string | null; thumbnailUrl: string | null; permalink: string | null; publishedAt: Date; isTrialReel: boolean;
  views: number; prevViews: number; hours: number; perHour: number; observedAt: Date }

/** Fastest-growing posts: view gain per hour between each post's two most recent observations (last 72 h). */
export async function fastestGrowing(platform: Platform | null, limit = 6): Promise<Mover[]> {
  const params: unknown[] = [limit];
  let w = "";
  if (platform) { params.push(platform); w = ` AND p.platform = $2::platform`; }
  return (await db().query(
    `WITH recent AS (
       SELECT o.publication_id, o.value::float8 AS value, o.observed_at, row_number() OVER (PARTITION BY o.publication_id ORDER BY o.observed_at DESC, o.id DESC) AS rn
       FROM metric_observations o
       WHERE o.publication_id IS NOT NULL AND o.metric_name IN ('views','data_viewCount') AND o.interval_start IS NULL AND o.breakdown = '{}'::jsonb
         AND o.observed_at > now() - interval '72 hours' AND ${VALID})
     SELECT p.id, p.platform::text AS platform, left(p.caption, 200) AS caption, p.title, p.thumbnail_url AS "thumbnailUrl", p.permalink, p.published_at AS "publishedAt",
            p.is_trial_reel AS "isTrialReel", a.value AS views, b.value AS "prevViews",
            (extract(epoch FROM a.observed_at - b.observed_at) / 3600)::float8 AS hours, ((a.value - b.value) / nullif(extract(epoch FROM a.observed_at - b.observed_at) / 3600, 0))::float8 AS "perHour",
            a.observed_at AS "observedAt"
     FROM recent a JOIN recent b ON b.publication_id = a.publication_id AND b.rn = 2 JOIN publications p ON p.id = a.publication_id
     WHERE a.rn = 1 AND a.observed_at > b.observed_at ${w}
     ORDER BY "perHour" DESC NULLS LAST LIMIT $1`,
    params,
  )).rows;
}
