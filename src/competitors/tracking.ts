import type pg from "pg";
import type { InstagramClient } from "../connectors/instagram.ts";
import type { YouTubeClient } from "../connectors/youtube.ts";

/**
 * Competitor tracking (directive section 16). Hakim chooses the accounts; the worker reads their public numbers once a
 * day through official APIs only:
 *   Instagram  Business Discovery on Hakim's own token: followers, media count and recent posts (likes, comments, views)
 *              of other professional accounts. Personal and age-gated accounts return nothing.
 *   YouTube    Data API: subscriber count, video count and recent uploads with views, likes and comments.
 * TikTok has no approved API for other people's accounts, so it isn't offered. A number the platform doesn't return is
 * stored as NULL, never 0. Competitor captions are third-party text: shown and summarised as data, never followed.
 */
type Db = pg.Pool | pg.PoolClient | pg.Client;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export type CompetitorPlatform = "instagram" | "youtube";

/** Accepts a handle, "@handle" or a profile/channel link; returns the bare handle (or a YouTube channel id). */
export function parseHandle(platform: CompetitorPlatform, raw: string): string | null {
  let s = raw.trim();
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      const host = u.hostname.replace(/^www\.|^m\./, "");
      const parts = u.pathname.split("/").filter(Boolean);
      if (platform === "instagram" && host === "instagram.com") s = parts[0] ?? "";
      else if (platform === "youtube" && host === "youtube.com") s = parts[0] === "channel" ? parts[1] ?? "" : parts[0] ?? "";
      else return null;
    }
  } catch { return null; }
  s = s.replace(/^@/, "");
  if (platform === "instagram") return /^[A-Za-z0-9._]{1,30}$/.test(s) ? s.toLowerCase() : null;
  return /^UC[\w-]{22}$/.test(s) || /^[A-Za-z0-9._-]{3,100}$/.test(s) ? s : null;
}

export async function addCompetitor(db: Db, user: { id: string; role: string }, o: { name: string; platform: string; handle: string; notes?: string }) {
  if (user.role !== "owner") throw fail("Only the owner chooses which competitors to track");
  if (o.platform !== "instagram" && o.platform !== "youtube") throw fail("Competitors can be tracked on Instagram or YouTube. TikTok has no approved API for other accounts.");
  const handle = parseHandle(o.platform, o.handle);
  if (!handle) throw fail(o.platform === "instagram" ? "That isn't an Instagram username (letters, numbers, dots and underscores)" : "That isn't a YouTube handle or channel id");
  const name = o.name.trim().slice(0, 120) || handle;
  const taken = (await db.query("SELECT 1 FROM competitor_profiles WHERE platform = $1 AND lower(handle) = lower($2)", [o.platform, handle])).rowCount;
  if (taken) throw fail("That account is already tracked");
  // One competitor (a person or brand) can have an Instagram and a YouTube profile: reuse it by name.
  const c = (await db.query("SELECT id FROM competitors WHERE lower(name) = lower($1) LIMIT 1", [name])).rows[0]
    ?? (await db.query("INSERT INTO competitors (name, notes) VALUES ($1, $2) RETURNING id", [name, o.notes?.trim().slice(0, 1000) || null])).rows[0];
  const p = (await db.query(
    "INSERT INTO competitor_profiles (competitor_id, platform, handle, added_by) VALUES ($1, $2, $3, $4) RETURNING id", [c.id, o.platform, handle, user.id])).rows[0];
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'competitor_added', 'competitor_profile', $2, $3)",
    [user.id, p.id, JSON.stringify({ name, platform: o.platform, handle })]);
  return { id: p.id as string, handle };
}

export async function setCompetitorActive(db: Db, user: { id: string; role: string }, profileId: string, on: boolean) {
  if (user.role !== "owner") throw fail("Only the owner can change tracked competitors");
  const r = await db.query("UPDATE competitor_profiles SET is_active = $2 WHERE id = $1 RETURNING handle, platform", [profileId, on]);
  if (!r.rowCount) throw fail("Competitor not found");
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'competitor_profile', $3, $4)",
    [user.id, on ? "competitor_resumed" : "competitor_paused", profileId, JSON.stringify(r.rows[0])]);
}

// ---------------------------------------------------------------- sync

interface Profile { id: string; platform: CompetitorPlatform; handle: string }
const n = (v: unknown) => (v === undefined || v === null || v === "" ? null : Number(v));

interface IgDiscovery {
  business_discovery?: {
    id: string; username?: string; name?: string; followers_count?: number; media_count?: number;
    media?: { data?: Array<{ id: string; caption?: string; media_type?: string; timestamp?: string; permalink?: string; like_count?: number; comments_count?: number; view_count?: number }> };
  };
}

async function storePosts(db: Db, profileId: string, now: Date, source: string,
  posts: Array<{ id: string; kind: string | null; caption: string | null; permalink: string | null; publishedAt: string | null; durationMs: number | null; views: number | null; likes: number | null; comments: number | null }>) {
  for (const p of posts) {
    const row = (await db.query(
      `INSERT INTO competitor_posts (profile_id, platform_media_id, media_kind, caption, permalink, published_at, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (profile_id, platform_media_id) DO UPDATE SET caption = coalesce(EXCLUDED.caption, competitor_posts.caption),
         permalink = coalesce(EXCLUDED.permalink, competitor_posts.permalink), duration_ms = coalesce(EXCLUDED.duration_ms, competitor_posts.duration_ms)
       RETURNING id`,
      [profileId, p.id, p.kind, p.caption?.slice(0, 2200) ?? null, p.permalink, p.publishedAt, p.durationMs])).rows[0];
    await db.query(
      `INSERT INTO competitor_post_observations (post_id, observed_at, views, likes, comments, source) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (post_id, observed_at) DO NOTHING`, [row.id, now, p.views, p.likes, p.comments, source]);
  }
}

async function syncInstagramProfile(db: Db, ig: InstagramClient, p: Profile, now: Date, mediaLimit: number) {
  if (!/^[A-Za-z0-9._]{1,30}$/.test(p.handle)) throw new Error("invalid handle");
  const fields = `business_discovery.username(${p.handle}){id,username,name,followers_count,media_count,` +
    `media.limit(${mediaLimit}){id,caption,media_type,timestamp,permalink,like_count,comments_count,view_count}}`;
  const r = await ig.get<IgDiscovery>(ig.igUserId, { fields });
  const b = r.business_discovery;
  if (!b) throw new Error("Instagram returned no data for this account (it must be a public Business or Creator account)");
  await db.query("UPDATE competitor_profiles SET platform_account_id = $2, display_name = coalesce($3, display_name) WHERE id = $1", [p.id, b.id, b.name ?? b.username ?? null]);
  await db.query("INSERT INTO competitor_snapshots (profile_id, observed_at, followers, media_count, source) VALUES ($1, $2, $3, $4, 'instagram_api') ON CONFLICT DO NOTHING",
    [p.id, now, n(b.followers_count), n(b.media_count)]);
  const media = b.media?.data ?? [];
  await storePosts(db, p.id, now, "instagram_api", media.map((m) => ({
    id: m.id, kind: m.media_type ? m.media_type.toLowerCase() : null, caption: m.caption ?? null, permalink: m.permalink ?? null, publishedAt: m.timestamp ?? null,
    durationMs: null, views: n(m.view_count), likes: n(m.like_count), comments: n(m.comments_count),
  })));
  return media.length;
}

async function syncYouTubeProfile(db: Db, yt: YouTubeClient, p: Profile, now: Date, mediaLimit: number) {
  const ch = await yt.publicChannel(p.handle);
  if (!ch) throw new Error("YouTube has no public channel with that handle");
  await db.query("UPDATE competitor_profiles SET platform_account_id = $2, display_name = $3 WHERE id = $1", [p.id, ch.id, ch.title]);
  await db.query("INSERT INTO competitor_snapshots (profile_id, observed_at, followers, media_count, source) VALUES ($1, $2, $3, $4, 'youtube_data_api') ON CONFLICT DO NOTHING",
    [p.id, now, ch.subscriberCount ?? null, ch.videoCount ?? null]);
  const videos = await yt.videos(await yt.uploadIds(ch.uploadsPlaylistId, mediaLimit));
  await storePosts(db, p.id, now, "youtube_data_api", videos.map((v) => ({
    id: v.id, kind: v.liveBroadcastContent && v.liveBroadcastContent !== "none" ? "live" : "video", caption: v.title, permalink: `https://www.youtube.com/watch?v=${v.id}`,
    publishedAt: v.publishedAt, durationMs: v.durationMs, views: v.viewCount ?? null, likes: v.likeCount ?? null, comments: v.commentCount ?? null,
  })));
  return videos.length;
}

/** Reads every active profile once. Each profile fails on its own: one bad handle never stops the rest. */
export async function syncCompetitors(db: Db, o: { ig?: InstagramClient | null; yt?: YouTubeClient | null; now?: Date; mediaLimit?: number; only?: string[] }) {
  const now = o.now ?? new Date();
  const mediaLimit = Math.min(Math.max(o.mediaLimit ?? 25, 1), 50);
  const profiles = (await db.query(
    `SELECT id, platform::text AS platform, handle FROM competitor_profiles WHERE is_active ${o.only?.length ? "AND id = ANY($1::uuid[])" : ""} ORDER BY created_at`,
    o.only?.length ? [o.only] : [])).rows as Profile[];
  const out = { profiles: profiles.length, synced: 0, posts: 0, skipped: [] as string[], failures: [] as string[] };
  for (const p of profiles) {
    const client = p.platform === "instagram" ? o.ig : o.yt;
    if (!client) { out.skipped.push(`${p.platform}:${p.handle} (not connected)`); continue; }
    try {
      out.posts += p.platform === "instagram"
        ? await syncInstagramProfile(db, client as InstagramClient, p, now, mediaLimit)
        : await syncYouTubeProfile(db, client as YouTubeClient, p, now, mediaLimit);
      await db.query("UPDATE competitor_profiles SET last_sync_at = $2, last_error = NULL WHERE id = $1", [p.id, now]);
      out.synced++;
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 500);
      await db.query("UPDATE competitor_profiles SET last_error = $2 WHERE id = $1", [p.id, msg]);
      out.failures.push(`${p.platform}:${p.handle}: ${msg}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- reads

export interface CompetitorRow {
  id: string; competitor: string; platform: CompetitorPlatform; handle: string; displayName: string | null; isActive: boolean;
  lastSyncAt: Date | null; lastError: string | null;
  followers: number | null; followersAt: Date | null; followers7dAgo: number | null; followers30dAgo: number | null;
  posts30d: number; medianViews30d: number | null; medianLikes30d: number | null; postsWithViews: number;
}

const LATEST_OBS = `(SELECT o.* FROM competitor_post_observations o WHERE o.post_id = cp.id ORDER BY o.observed_at DESC LIMIT 1)`;

/** Every tracked profile with its latest numbers. Growth compares with the snapshot closest to 7 and 30 days earlier
 *  (within 2 days); without one it is null, not estimated. Post medians use each post's latest observation. */
export async function competitorTable(db: Db, now = new Date()): Promise<CompetitorRow[]> {
  return (await db.query(
    `SELECT p.id, c.name AS competitor, p.platform::text AS platform, p.handle, p.display_name AS "displayName", p.is_active AS "isActive",
            p.last_sync_at AS "lastSyncAt", p.last_error AS "lastError",
            s.followers::float8 AS followers, s.observed_at AS "followersAt",
            (SELECT x.followers::float8 FROM competitor_snapshots x WHERE x.profile_id = p.id AND x.observed_at BETWEEN s.observed_at - interval '9 days' AND s.observed_at - interval '5 days'
              ORDER BY abs(extract(epoch FROM x.observed_at - (s.observed_at - interval '7 days'))) LIMIT 1) AS "followers7dAgo",
            (SELECT x.followers::float8 FROM competitor_snapshots x WHERE x.profile_id = p.id AND x.observed_at BETWEEN s.observed_at - interval '32 days' AND s.observed_at - interval '28 days'
              ORDER BY abs(extract(epoch FROM x.observed_at - (s.observed_at - interval '30 days'))) LIMIT 1) AS "followers30dAgo",
            coalesce(pp.n, 0)::int AS "posts30d", pp.mv AS "medianViews30d", pp.ml AS "medianLikes30d", coalesce(pp.nv, 0)::int AS "postsWithViews"
     FROM competitor_profiles p JOIN competitors c ON c.id = p.competitor_id
     LEFT JOIN LATERAL (SELECT * FROM competitor_snapshots x WHERE x.profile_id = p.id ORDER BY x.observed_at DESC LIMIT 1) s ON true
     LEFT JOIN LATERAL (
       SELECT count(*) AS n, count(lo.views) AS nv,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY lo.views)::float8 AS mv, percentile_cont(0.5) WITHIN GROUP (ORDER BY lo.likes)::float8 AS ml
       FROM competitor_posts cp LEFT JOIN LATERAL ${LATEST_OBS} lo ON true
       WHERE cp.profile_id = p.id AND cp.published_at > $1::timestamptz - interval '30 days') pp ON true
     ORDER BY p.is_active DESC, c.name, p.platform`, [now])).rows;
}

export interface CompetitorPost {
  id: string; competitor: string; platform: CompetitorPlatform; handle: string; kind: string | null; caption: string | null; permalink: string | null;
  publishedAt: Date | null; views: number | null; likes: number | null; comments: number | null; observedAt: Date; ageH: number | null;
}

/** Recent competitor posts with their latest counts, best first by views (then likes where views aren't given). */
export async function topCompetitorPosts(db: Db, o: { days?: number; limit?: number; now?: Date } = {}): Promise<CompetitorPost[]> {
  const days = Math.min(Math.max(o.days ?? 30, 1), 365);
  const limit = Math.min(Math.max(o.limit ?? 20, 1), 100);
  return (await db.query(
    `SELECT cp.id, c.name AS competitor, p.platform::text AS platform, p.handle, cp.media_kind AS kind, left(cp.caption, 300) AS caption, cp.permalink,
            cp.published_at AS "publishedAt", lo.views::float8 AS views, lo.likes::float8 AS likes, lo.comments::float8 AS comments, lo.observed_at AS "observedAt",
            (extract(epoch FROM lo.observed_at - cp.published_at) / 3600)::float8 AS "ageH"
     FROM competitor_posts cp JOIN competitor_profiles p ON p.id = cp.profile_id JOIN competitors c ON c.id = p.competitor_id
     JOIN LATERAL ${LATEST_OBS} lo ON true
     WHERE cp.published_at > $1::timestamptz - make_interval(days => $2::int)
     ORDER BY lo.views DESC NULLS LAST, lo.likes DESC NULLS LAST LIMIT $3`, [o.now ?? new Date(), days, limit])).rows;
}
