import "server-only";
import { db } from "../db";
import type { Platform } from "../context";

export interface Obs { value: number; observedAt: Date; quality: string; source: string }

export const FOLLOWER_METRIC: Record<Platform, string> = {
  instagram: "account_followers_count", tiktok: "account_follower_count", youtube: "data_subscriberCount",
};

const VALID = `o.quality <> 'rejected' AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)`;
/** When the same window was stored by the live API and by an import, use the live API row (then the latest of that source). Never sum across sources. */
export const PREFER_LIVE = `(o.source = 'instagram_api') DESC`;
/** Meta names the follower split "follower_type" for views and "follow_type" for reach (the Buzzfy import used follow_type too).
 *  Outside follows/unfollows both mean the same split, so they are one key before de-duplicating; otherwise one day could count twice. */
const NORM_BD = `(CASE WHEN o.metric_name <> 'account_follows_and_unfollows' AND o.breakdown ? 'follow_type'
  THEN (o.breakdown - 'follow_type') || jsonb_build_object('follower_type', o.breakdown->'follow_type') ELSE o.breakdown END)`;

export interface Account {
  id: string; platform: Platform; handle: string; displayName: string | null; profileUrl: string | null; placeholder: boolean;
  followers: Obs | null; followerHistory: Obs[]; posts: number; trials: number; lastObservation: Date | null; lastPublished: Date | null;
}

export async function ownedAccounts(platform?: Platform | null): Promise<Account[]> {
  const params: unknown[] = [];
  let w = "a.is_owned AND a.is_active";
  if (platform) { params.push(platform); w += ` AND a.platform = $1::platform`; }
  const rows = (await db().query(
    `SELECT a.id, a.platform::text AS platform, a.handle, a.display_name AS "displayName", a.profile_url AS "profileUrl", a.id_is_placeholder AS placeholder,
       (SELECT count(*)::int FROM publications p WHERE p.social_account_id = a.id) AS posts,
       (SELECT count(*)::int FROM publications p WHERE p.social_account_id = a.id AND p.is_trial_reel) AS trials,
       (SELECT max(observed_at) FROM metric_observations o WHERE o.social_account_id = a.id) AS "lastObservation",
       (SELECT max(published_at) FROM publications p WHERE p.social_account_id = a.id) AS "lastPublished"
     FROM social_accounts a WHERE ${w} ORDER BY array_position(ARRAY['instagram','tiktok','youtube']::platform[], a.platform)`,
    params,
  )).rows;
  return Promise.all(rows.map(async (a) => {
    const hist = (await db().query(
      `SELECT o.value::float8 AS value, o.observed_at AS "observedAt", o.quality::text AS quality, o.source::text AS source
       FROM metric_observations o WHERE o.social_account_id = $1 AND o.publication_id IS NULL AND o.metric_name = $2 AND o.breakdown = '{}'::jsonb AND ${VALID}
       ORDER BY o.observed_at`,
      [a.id, FOLLOWER_METRIC[a.platform as Platform]],
    )).rows as Obs[];
    return { ...a, followers: hist.at(-1) ?? null, followerHistory: hist };
  }));
}

export interface FollowDay { day: string; follows: number | null; unfollows: number | null; net: number | null; suspect: boolean; source: string }

/** Instagram daily follows/unfollows (Instagram gives follows for 90 days and unfollows only for ~30). Suspect days are kept, flagged. */
export async function followDays(accountId: string): Promise<FollowDay[]> {
  const rows = (await db().query(
    `SELECT DISTINCT ON (o.interval_start, o.breakdown->>'follow_type') to_char(o.interval_start AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            o.breakdown->>'follow_type' AS t, o.value::float8 AS value, o.quality::text AS quality, o.source::text AS source
     FROM metric_observations o
     WHERE o.social_account_id = $1 AND o.publication_id IS NULL AND o.metric_name = 'account_follows_and_unfollows' AND ${VALID}
       AND o.interval_end - o.interval_start = interval '1 day'
     ORDER BY o.interval_start, o.breakdown->>'follow_type', ${PREFER_LIVE}, o.observed_at DESC`,
    [accountId],
  )).rows;
  const by = new Map<string, FollowDay>();
  for (const r of rows) {
    const d = by.get(r.day) ?? { day: r.day, follows: null, unfollows: null, net: null, suspect: false, source: r.source };
    if (r.t === "FOLLOWER") d.follows = r.value;
    else if (r.t === "NON_FOLLOWER") d.unfollows = r.value;
    if (r.quality === "suspect") d.suspect = true;
    by.set(r.day, d);
  }
  const out = [...by.values()].sort((a, b) => a.day.localeCompare(b.day));
  for (const d of out) d.net = d.follows !== null && d.unfollows !== null ? d.follows - d.unfollows : null;
  return out;
}

export interface IntervalTotal { metric: string; breakdown: Record<string, string>; value: number; start: Date; end: Date; source: string; quality: string; observedAt: Date }

/** Latest observation for each account-level interval metric + breakdown + window. */
export async function accountIntervals(accountId: string, metrics?: string[]): Promise<IntervalTotal[]> {
  const params: unknown[] = [accountId];
  let extra = "";
  if (metrics?.length) { params.push(metrics); extra = ` AND o.metric_name = ANY($2)`; }
  return (await db().query(
    `SELECT DISTINCT ON (o.metric_name, ${NORM_BD}, o.interval_start, o.interval_end) o.metric_name AS metric, ${NORM_BD} AS breakdown, o.value::float8 AS value,
            o.interval_start AS start, o.interval_end AS "end", o.source::text AS source, o.quality::text AS quality, o.observed_at AS "observedAt"
     FROM metric_observations o
     WHERE o.social_account_id = $1 AND o.publication_id IS NULL AND o.kind = 'interval' AND o.metric_name <> 'account_follows_and_unfollows' AND ${VALID}${extra}
     ORDER BY o.metric_name, ${NORM_BD}, o.interval_start, o.interval_end, ${PREFER_LIVE}, o.observed_at DESC`,
    params,
  )).rows;
}

export interface DistRow { metric: string; breakdown: Record<string, string>; value: number; start: Date | null; end: Date | null; observedAt: Date; source: string }

export async function distributions(accountId: string): Promise<DistRow[]> {
  return (await db().query(
    `SELECT DISTINCT ON (o.metric_name, o.breakdown) o.metric_name AS metric, o.breakdown, o.value::float8 AS value,
            o.interval_start AS start, o.interval_end AS "end", o.observed_at AS "observedAt", o.source::text AS source
     FROM metric_observations o
     WHERE o.social_account_id = $1 AND o.publication_id IS NULL AND o.kind = 'distribution' AND ${VALID}
     ORDER BY o.metric_name, o.breakdown, o.observed_at DESC`,
    [accountId],
  )).rows;
}

/** Interval metric summed per day for a publication set (e.g. YouTube Analytics daily rows). */
export async function publicationDaily(o: { platform: Platform; metrics: string[]; start?: Date | null }): Promise<Array<{ day: string; metric: string; value: number; provisional: boolean }>> {
  const params: unknown[] = [o.platform, o.metrics];
  let w = "";
  if (o.start) { params.push(o.start); w = ` AND o.interval_start >= $3`; }
  return (await db().query(
    `WITH latest AS (
       SELECT DISTINCT ON (o.publication_id, o.metric_name, o.interval_start) o.publication_id, o.metric_name, o.interval_start, o.value::float8 AS value, o.quality
       FROM metric_observations o
       WHERE o.platform = $1::platform AND o.publication_id IS NOT NULL AND o.kind = 'interval' AND o.metric_name = ANY($2) AND ${VALID}${w}
       ORDER BY o.publication_id, o.metric_name, o.interval_start, o.observed_at DESC)
     SELECT to_char(interval_start AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, metric_name AS metric, sum(value)::float8 AS value, bool_or(quality = 'provisional') AS provisional
     FROM latest GROUP BY 1, 2 ORDER BY 1`,
    params,
  )).rows;
}
