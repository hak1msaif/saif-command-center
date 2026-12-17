/**
 * YouTube connector: Google OAuth 2.0 (web server flow + PKCE, offline access), Data API v3, Analytics API v2.
 *   Data API quota: 10,000 units/day per project, reset at midnight Pacific. channels.list, playlistItems.list
 *   and videos.list cost 1 unit each (videos.list takes up to 50 ids).
 *   Analytics reports have 48-72 h latency: recent days are stored as provisional.
 * Google projects in "Testing" publishing status issue refresh tokens that expire after 7 days.
 */
import { ApiError, DEFAULT_RETRY, fetchJson, type FetchLike, type RetryPolicy, sleep } from "./http.ts";
import { type TokenSet, makeState, rfc7636Challenge } from "./oauth.ts";

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
];
/** Asked for only when the owner turns on posting. */
export const GOOGLE_UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";
const DATA_API = "https://www.googleapis.com/youtube/v3";
const ANALYTICS_API = "https://youtubeanalytics.googleapis.com/v2/reports";
export const MAX_VIDEO_IDS = 50;
export const DAILY_QUOTA = 10_000;
export const ANALYTICS_DAILY_METRICS = [
  "views", "engagedViews", "estimatedMinutesWatched", "averageViewDuration", "averageViewPercentage",
  "likes", "comments", "shares", "subscribersGained", "subscribersLost",
];

export function classifyGoogleError(status: number, body: unknown): ApiError | null {
  const b = body as { error?: string | { code?: number; message?: string; errors?: Array<{ reason?: string }>; status?: string }; error_description?: string };
  if (typeof b?.error === "string") {
    const kind = b.error === "invalid_grant" || b.error === "invalid_client" || b.error === "unauthorized_client" ? "auth" : "other";
    return new ApiError(b.error_description ?? b.error, status, b.error, kind, body);
  }
  if (status >= 200 && status < 300 && !b?.error) return null;
  const e = typeof b?.error === "object" ? b.error : undefined;
  const reason = e?.errors?.[0]?.reason ?? e?.status;
  const msg = e?.message ?? `HTTP ${status}`;
  // Daily quota exhaustion is not worth retrying until the reset.
  if (reason === "quotaExceeded" || reason === "dailyLimitExceeded") return new ApiError(msg, status, reason, "other", body);
  if (status === 429 || reason === "rateLimitExceeded" || reason === "userRateLimitExceeded") return new ApiError(msg, status, reason, "rate_limit", body);
  if (status === 401) return new ApiError(msg, status, reason, "auth", body);
  if (status === 403) return new ApiError(msg, status, reason, "permission", body);
  if (status === 400) return new ApiError(msg, status, reason, "invalid_param", body);
  if (status >= 500) return new ApiError(msg, status, reason, "transient", body);
  return new ApiError(msg, status, reason, "other", body);
}

export interface GoogleAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl?: FetchLike;
}

export function googleAuthorizeUrl(cfg: Pick<GoogleAuthConfig, "clientId" | "redirectUri">, verifier: string, state = makeState(), publish = false): { url: string; state: string } {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("redirect_uri", cfg.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", [...GOOGLE_SCOPES, ...(publish ? [GOOGLE_UPLOAD_SCOPE] : [])].join(" "));
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent"); // always return a refresh token
  u.searchParams.set("include_granted_scopes", "true");
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", rfc7636Challenge(verifier));
  u.searchParams.set("code_challenge_method", "S256");
  return { url: u.toString(), state };
}

interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope: string;
  token_type: string;
}

async function googleToken(cfg: GoogleAuthConfig, form: Record<string, string>, now: Date): Promise<TokenSet> {
  const body = new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...form });
  const r = await fetchJson<GoogleTokenResponse>(
    cfg.fetchImpl ?? fetch, "https://oauth2.googleapis.com/token",
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body },
    classifyGoogleError,
  );
  return {
    accessToken: r.access_token,
    refreshToken: r.refresh_token,
    accessExpiresAt: new Date(now.getTime() + r.expires_in * 1000),
    refreshExpiresAt: r.refresh_token_expires_in ? new Date(now.getTime() + r.refresh_token_expires_in * 1000) : null,
    scopes: r.scope.split(" ").filter(Boolean),
  };
}

export function exchangeGoogleCode(cfg: GoogleAuthConfig, code: string, verifier: string, now = new Date()): Promise<TokenSet> {
  return googleToken(cfg, { code, grant_type: "authorization_code", redirect_uri: cfg.redirectUri, code_verifier: verifier }, now);
}

/** Google usually omits refresh_token on refresh; callers keep the existing one when it's absent. */
export function refreshGoogleToken(cfg: GoogleAuthConfig, refreshToken: string, now = new Date()): Promise<TokenSet> {
  return googleToken(cfg, { grant_type: "refresh_token", refresh_token: refreshToken }, now);
}

/** ISO 8601 duration (PT1H2M3S, P1DT…) → milliseconds. */
export function parseIsoDuration(d: string): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(d);
  if (!m) return null;
  const [, days, h, min, s] = m;
  return Math.round(((Number(days ?? 0) * 24 + Number(h ?? 0)) * 3600 + Number(min ?? 0) * 60 + Number(s ?? 0)) * 1000);
}

export interface YtChannel {
  id: string;
  title: string;
  customUrl?: string;
  uploadsPlaylistId: string;
  subscriberCount?: number;
  hiddenSubscriberCount: boolean;
}

export interface YtVideo {
  id: string;
  title: string;
  description?: string;
  publishedAt: string;
  thumbnailUrl?: string;
  durationMs: number | null;
  privacyStatus?: string;
  liveBroadcastContent?: string;
  viewCount?: number;
  likeCount?: number;
  commentCount?: number;
}

export interface DailyRow { day: string; values: Record<string, number> }
export interface RetentionPoint { ratio: number; watch: number; relative: number }

const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));

export class YouTubeClient {
  /** Data API units spent by this client (analytics calls are counted separately) */
  dataUnits = 0;
  analyticsCalls = 0;
  private readonly fetchImpl: FetchLike;
  private readonly retry: RetryPolicy;
  private readonly sleeper: (ms: number) => Promise<void>;

  constructor(private accessToken: string, o: { fetchImpl?: FetchLike; retry?: RetryPolicy; sleeper?: (ms: number) => Promise<void> } = {}) {
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.retry = o.retry ?? DEFAULT_RETRY;
    this.sleeper = o.sleeper ?? sleep;
  }

  private get<T>(url: URL): Promise<T> {
    return fetchJson<T>(this.fetchImpl, url.toString(), { headers: { Authorization: `Bearer ${this.accessToken}` } }, classifyGoogleError, this.retry, undefined, this.sleeper);
  }

  private data<T>(resource: string, params: Record<string, string>): Promise<T> {
    const u = new URL(`${DATA_API}/${resource}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    this.dataUnits += 1;
    return this.get<T>(u);
  }

  async myChannel(): Promise<YtChannel> {
    const r = await this.data<{ items?: Array<{ id: string; snippet: { title: string; customUrl?: string }; contentDetails: { relatedPlaylists: { uploads: string } }; statistics: { subscriberCount?: string; hiddenSubscriberCount: boolean } }> }>(
      "channels", { part: "snippet,contentDetails,statistics", mine: "true" },
    );
    const c = r.items?.[0];
    if (!c) throw new ApiError("No YouTube channel on this Google account", 200, "noChannel", "other");
    return {
      id: c.id, title: c.snippet.title, customUrl: c.snippet.customUrl, uploadsPlaylistId: c.contentDetails.relatedPlaylists.uploads,
      subscriberCount: c.statistics.hiddenSubscriberCount ? undefined : num(c.statistics.subscriberCount), hiddenSubscriberCount: c.statistics.hiddenSubscriberCount,
    };
  }

  /** A public channel by handle ("@name" or "name") or channel id ("UC…"). Null when it doesn't exist. */
  async publicChannel(handleOrId: string): Promise<(YtChannel & { videoCount?: number }) | null> {
    const key = handleOrId.replace(/^@/, "");
    const r = await this.data<{ items?: Array<{ id: string; snippet: { title: string; customUrl?: string }; contentDetails: { relatedPlaylists: { uploads: string } }; statistics: { subscriberCount?: string; hiddenSubscriberCount: boolean; videoCount?: string } }> }>(
      "channels", { part: "snippet,contentDetails,statistics", ...(/^UC[\w-]{22}$/.test(key) ? { id: key } : { forHandle: `@${key}` }) },
    );
    const c = r.items?.[0];
    if (!c) return null;
    return {
      id: c.id, title: c.snippet.title, customUrl: c.snippet.customUrl, uploadsPlaylistId: c.contentDetails.relatedPlaylists.uploads,
      subscriberCount: c.statistics.hiddenSubscriberCount ? undefined : num(c.statistics.subscriberCount), hiddenSubscriberCount: c.statistics.hiddenSubscriberCount,
      videoCount: num(c.statistics.videoCount),
    };
  }

  /** Newest-first video ids from the uploads playlist. */
  async uploadIds(playlistId: string, limit: number): Promise<string[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const r = await this.data<{ items: Array<{ contentDetails: { videoId: string } }>; nextPageToken?: string }>("playlistItems", {
        part: "contentDetails", playlistId, maxResults: String(Math.min(50, limit - ids.length)), ...(pageToken ? { pageToken } : {}),
      });
      ids.push(...r.items.map((i) => i.contentDetails.videoId));
      pageToken = r.nextPageToken;
    } while (pageToken && ids.length < limit);
    return ids.slice(0, limit);
  }

  async videos(ids: string[]): Promise<YtVideo[]> {
    const out: YtVideo[] = [];
    for (let i = 0; i < ids.length; i += MAX_VIDEO_IDS) {
      const r = await this.data<{ items: Array<{
        id: string;
        snippet: { title: string; description?: string; publishedAt: string; liveBroadcastContent?: string; thumbnails?: Record<string, { url: string }> };
        contentDetails?: { duration?: string };
        status?: { privacyStatus?: string };
        statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
      }> }>("videos", { part: "snippet,contentDetails,statistics,status", id: ids.slice(i, i + MAX_VIDEO_IDS).join(","), maxResults: "50" });
      for (const v of r.items) {
        const th = v.snippet.thumbnails;
        out.push({
          id: v.id, title: v.snippet.title, description: v.snippet.description, publishedAt: v.snippet.publishedAt,
          thumbnailUrl: (th?.maxres ?? th?.high ?? th?.medium ?? th?.default)?.url,
          durationMs: v.contentDetails?.duration ? parseIsoDuration(v.contentDetails.duration) : null,
          privacyStatus: v.status?.privacyStatus, liveBroadcastContent: v.snippet.liveBroadcastContent,
          // Fields are omitted when the owner hides them (e.g. likes); never default to 0.
          viewCount: num(v.statistics?.viewCount), likeCount: num(v.statistics?.likeCount), commentCount: num(v.statistics?.commentCount),
        });
      }
    }
    return out;
  }

  /**
   * Audience retention curve for one video over a date range (dimensions=elapsedVideoTimeRatio; the report only accepts a
   * single video). Up to 100 points at 0.01 … 1.00 of the video's length. audienceWatchRatio = share of views still
   * watching at that point (can exceed 1 with rewatches); relativeRetentionPerformance = 0–1 vs videos of similar length
   * (0.5 = median). An empty array means YouTube has too few views for that range.
   */
  async retention(videoId: string, startDate: string, endDate: string): Promise<RetentionPoint[]> {
    const u = new URL(ANALYTICS_API);
    u.searchParams.set("ids", "channel==MINE");
    u.searchParams.set("startDate", startDate);
    u.searchParams.set("endDate", endDate);
    u.searchParams.set("metrics", "audienceWatchRatio,relativeRetentionPerformance");
    u.searchParams.set("dimensions", "elapsedVideoTimeRatio");
    u.searchParams.set("filters", `video==${videoId}`);
    u.searchParams.set("sort", "elapsedVideoTimeRatio");
    this.analyticsCalls++;
    const r = await this.get<{ columnHeaders: Array<{ name: string }>; rows?: Array<Array<string | number>> }>(u);
    const names = r.columnHeaders.map((h) => h.name);
    const at = (n: string) => names.indexOf(n);
    return (r.rows ?? []).map((row) => ({
      ratio: Number(row[at("elapsedVideoTimeRatio")]),
      watch: Number(row[at("audienceWatchRatio")]),
      relative: at("relativeRetentionPerformance") >= 0 ? Number(row[at("relativeRetentionPerformance")]) : NaN,
    })).filter((p) => Number.isFinite(p.ratio) && Number.isFinite(p.watch));
  }

  /** Daily per-video report (dimensions=day, filters=video==id). Dates are YYYY-MM-DD, inclusive. */
  async videoDaily(videoId: string, startDate: string, endDate: string, metrics = ANALYTICS_DAILY_METRICS): Promise<DailyRow[]> {
    const u = new URL(ANALYTICS_API);
    u.searchParams.set("ids", "channel==MINE");
    u.searchParams.set("startDate", startDate);
    u.searchParams.set("endDate", endDate);
    u.searchParams.set("metrics", metrics.join(","));
    u.searchParams.set("dimensions", "day");
    u.searchParams.set("filters", `video==${videoId}`);
    u.searchParams.set("sort", "day");
    this.analyticsCalls++;
    const r = await this.get<{ columnHeaders: Array<{ name: string }>; rows?: Array<Array<string | number>> }>(u);
    const names = r.columnHeaders.map((h) => h.name);
    return (r.rows ?? []).map((row) => {
      const values: Record<string, number> = {};
      names.forEach((n, i) => { if (n !== "day") values[n] = Number(row[i]); });
      return { day: String(row[names.indexOf("day")]), values };
    });
  }
}
