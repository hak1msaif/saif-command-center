/**
 * TikTok connector: Login Kit (desktop PKCE) + Display API v2.
 *   GET  /v2/user/info/       user.info.basic|profile|stats
 *   POST /v2/video/list/      video.list, max_count ≤ 20, cursor pagination
 *   POST /v2/video/query/     video.list, ≤ 20 ids per call (also refreshes cover_image_url TTL)
 * Rate limit: 600 req/min per endpoint (HTTP 429, error.code "rate_limit_exceeded").
 * Display API is public counters only: no reach, watch time or retention (see docs/INTEGRATION_MATRIX.md).
 */
import { ApiError, DEFAULT_RETRY, fetchJson, type FetchLike, type RetryPolicy, sleep } from "./http.ts";
import { type TokenSet, makeState, tiktokCodeChallenge } from "./oauth.ts";

export const TIKTOK_SCOPES = ["user.info.basic", "user.info.profile", "user.info.stats", "video.list"];
/** Asked for only when the owner turns on posting (needs the Content Posting API product on the TikTok app). */
export const TIKTOK_PUBLISH_SCOPE = "video.publish";
const API = "https://open.tiktokapis.com";
export const VIDEO_FIELDS = [
  "id", "create_time", "cover_image_url", "share_url", "video_description", "duration", "title",
  "like_count", "comment_count", "share_count", "view_count",
];
export const USER_FIELDS = [
  "open_id", "union_id", "avatar_url", "display_name", "username", "bio_description", "profile_deep_link", "is_verified",
  "follower_count", "following_count", "likes_count", "video_count",
];
export const MAX_QUERY_IDS = 20;

export interface TikTokVideo {
  id: string;
  create_time: number; // unix seconds
  cover_image_url?: string;
  share_url?: string;
  video_description?: string;
  duration?: number; // seconds
  title?: string;
  like_count?: number;
  comment_count?: number;
  share_count?: number;
  view_count?: number;
}

export function classifyTikTokError(status: number, body: unknown): ApiError | null {
  const b = body as { error?: { code?: string; message?: string } | string; error_description?: string };
  // OAuth endpoint errors: { error: "invalid_grant", error_description }
  if (typeof b?.error === "string") {
    const kind = b.error === "invalid_grant" || b.error === "invalid_client" ? "auth" : "other";
    return new ApiError(b.error_description ?? b.error, status, b.error, kind, body);
  }
  const code = b?.error?.code;
  if (status >= 200 && status < 300 && (!code || code === "ok")) return null;
  const msg = b?.error?.message ?? `HTTP ${status}`;
  if (status === 429 || code === "rate_limit_exceeded") return new ApiError(msg, status, code, "rate_limit", body);
  if (status === 401 || code === "access_token_invalid" || code === "access_token_expired") return new ApiError(msg, status, code, "auth", body);
  if (code === "scope_not_authorized" || code === "scope_permission_missed" || status === 403) return new ApiError(msg, status, code, "permission", body);
  if (code === "invalid_params" || status === 400) return new ApiError(msg, status, code, "invalid_param", body);
  if (status >= 500 || code === "internal_error") return new ApiError(msg, status, code, "transient", body);
  return new ApiError(msg, status, code, "other", body);
}

export interface TikTokAuthConfig {
  clientKey: string;
  clientSecret: string;
  redirectUri: string; // must match the registered URI exactly (trailing slash included)
  fetchImpl?: FetchLike;
}

export function tiktokAuthorizeUrl(cfg: Pick<TikTokAuthConfig, "clientKey" | "redirectUri">, verifier: string, state = makeState(), publish = false): { url: string; state: string } {
  const u = new URL("https://www.tiktok.com/v2/auth/authorize/");
  u.searchParams.set("client_key", cfg.clientKey);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", [...TIKTOK_SCOPES, ...(publish ? [TIKTOK_PUBLISH_SCOPE] : [])].join(","));
  u.searchParams.set("redirect_uri", cfg.redirectUri);
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", tiktokCodeChallenge(verifier));
  u.searchParams.set("code_challenge_method", "S256");
  return { url: u.toString(), state };
}

interface TikTokTokenResponse {
  open_id: string;
  scope: string;
  access_token: string;
  expires_in: number;
  refresh_token: string;
  refresh_expires_in: number;
}

function toTokenSet(r: TikTokTokenResponse, now: Date): TokenSet {
  return {
    accessToken: r.access_token,
    refreshToken: r.refresh_token,
    accessExpiresAt: new Date(now.getTime() + r.expires_in * 1000),
    refreshExpiresAt: new Date(now.getTime() + r.refresh_expires_in * 1000),
    scopes: r.scope.split(",").map((s) => s.trim()).filter(Boolean),
    subject: r.open_id,
  };
}

async function tokenRequest(cfg: TikTokAuthConfig, form: Record<string, string>, now: Date): Promise<TokenSet> {
  const body = new URLSearchParams({ client_key: cfg.clientKey, client_secret: cfg.clientSecret, ...form });
  const r = await fetchJson<TikTokTokenResponse>(
    cfg.fetchImpl ?? fetch, `${API}/v2/oauth/token/`,
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body },
    classifyTikTokError,
  );
  return toTokenSet(r, now);
}

export function exchangeTikTokCode(cfg: TikTokAuthConfig, code: string, verifier: string, now = new Date()): Promise<TokenSet> {
  return tokenRequest(cfg, { code: decodeURIComponent(code), grant_type: "authorization_code", redirect_uri: cfg.redirectUri, code_verifier: verifier }, now);
}

/** The returned refresh token may differ from the one sent: always persist the new one. */
export function refreshTikTokToken(cfg: TikTokAuthConfig, refreshToken: string, now = new Date()): Promise<TokenSet> {
  return tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: refreshToken }, now);
}

/** Pause between list pages; sandbox apps hit 429 well below the documented 600/min. */
export const PAGE_DELAY_MS = 1_500;
/** Longer backoff than the default: a 429 window can last most of a minute. */
export const TIKTOK_RETRY: RetryPolicy = { maxAttempts: 5, baseDelayMs: 2_000, maxDelayMs: 60_000 };

export class TikTokClient {
  calls = 0;
  private readonly fetchImpl: FetchLike;
  private readonly retry: RetryPolicy;
  private readonly sleeper: (ms: number) => Promise<void>;

  constructor(private accessToken: string, o: { fetchImpl?: FetchLike; retry?: RetryPolicy; sleeper?: (ms: number) => Promise<void> } = {}) {
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.retry = o.retry ?? TIKTOK_RETRY;
    this.sleeper = o.sleeper ?? sleep;
  }

  private async call<T>(method: "GET" | "POST", path: string, fields: string[], body?: unknown): Promise<T> {
    const u = new URL(`${API}${path}`);
    u.searchParams.set("fields", fields.join(","));
    this.calls++;
    const r = await fetchJson<{ data: T }>(
      this.fetchImpl, u.toString(),
      { method, headers: { Authorization: `Bearer ${this.accessToken}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined },
      classifyTikTokError, this.retry, undefined, this.sleeper,
    );
    return r.data;
  }

  async user(): Promise<Record<string, unknown> & { open_id: string }> {
    const d = await this.call<{ user: Record<string, unknown> & { open_id: string } }>("GET", "/v2/user/info/", USER_FIELDS);
    return d.user;
  }

  /** Newest-first video list; stops at `limit` or when `has_more` is false. */
  async listVideos(limit: number, o: { pageDelayMs?: number } = {}): Promise<TikTokVideo[]> {
    const r = await this.listVideosPaged(limit, o);
    if (r.error) throw r.error;
    return r.videos;
  }

  /**
   * Like listVideos, but paces pages and, when a later page is rate limited after retries,
   * keeps the pages already fetched and returns the error alongside them (a partial result).
   */
  async listVideosPaged(limit: number, o: { pageDelayMs?: number } = {}): Promise<{ videos: TikTokVideo[]; error?: ApiError }> {
    const pageDelayMs = o.pageDelayMs ?? PAGE_DELAY_MS;
    const out: TikTokVideo[] = [];
    let cursor: number | undefined;
    for (let page = 0; ; page++) {
      if (page > 0 && pageDelayMs > 0) await this.sleeper(pageDelayMs);
      let d: { videos: TikTokVideo[]; cursor: number; has_more: boolean };
      try {
        d = await this.call("POST", "/v2/video/list/", VIDEO_FIELDS, {
          max_count: Math.min(20, limit - out.length),
          ...(cursor !== undefined ? { cursor } : {}),
        });
      } catch (e) {
        if (page > 0 && e instanceof ApiError && e.kind === "rate_limit") return { videos: out.slice(0, limit), error: e };
        throw e;
      }
      out.push(...d.videos);
      if (!d.has_more || out.length >= limit || d.videos.length === 0) return { videos: out.slice(0, limit) };
      cursor = d.cursor;
    }
  }

  /** Fresh counters + cover URLs for known videos, batched 20 ids per request. */
  async queryVideos(ids: string[]): Promise<TikTokVideo[]> {
    const out: TikTokVideo[] = [];
    for (let i = 0; i < ids.length; i += MAX_QUERY_IDS) {
      if (i > 0 && PAGE_DELAY_MS > 0) await this.sleeper(PAGE_DELAY_MS);
      const batch = ids.slice(i, i + MAX_QUERY_IDS);
      const d = await this.call<{ videos: TikTokVideo[] }>("POST", "/v2/video/query/", VIDEO_FIELDS, { filters: { video_ids: batch } });
      out.push(...d.videos);
    }
    return out;
  }
}
