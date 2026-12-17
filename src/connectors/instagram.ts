/**
 * Instagram connector (official Instagram Platform APIs).
 *
 * Works with both token types Meta issues:
 *  - Facebook/unified-login tokens ("EAA…")  → graph.facebook.com, IG user id addressed directly,
 *    lifetime checked with /debug_token (app token), appsecret_proof sent on every call.
 *  - Instagram-login tokens ("IG…")          → graph.instagram.com, refreshed with /refresh_access_token
 *    (60-day long-lived tokens; refresh when ≥24 h old).
 *
 * Only metrics in the registry are requested. Rate-limit usage from X-Business-Use-Case-Usage is tracked.
 */
import { createHmac } from "node:crypto";
import { metricsFor, type MediaKind } from "../platforms/registry.ts";
import { ApiError, DEFAULT_RETRY, fetchJson, type FetchLike, type RetryPolicy, sleep } from "./http.ts";

export const GRAPH_VERSION = "v26.0"; // released 2026-07-29 (developers.facebook.com/docs/graph-api/changelog/versions)

export type TokenFlavor = "facebook" | "instagram";

export function tokenFlavor(token: string): TokenFlavor {
  return token.startsWith("IG") ? "instagram" : "facebook";
}

export interface IgClientOptions {
  token: string;
  igUserId: string;
  appId?: string;
  appSecret?: string;
  version?: string;
  fetchImpl?: FetchLike;
  retry?: RetryPolicy;
  sleeper?: (ms: number) => Promise<void>;
}

export interface UsageSnapshot {
  maxPercent: number; // highest of call_count / total_cputime / total_time across BUC entries
  estimatedTimeToRegainAccessMin: number;
  raw?: unknown;
}

export interface IgMedia {
  id: string;
  media_type: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM";
  media_product_type?: "FEED" | "REELS" | "STORY" | "AD";
  caption?: string;
  permalink?: string;
  thumbnail_url?: string;
  media_url?: string;
  timestamp: string;
  like_count?: number;
  comments_count?: number;
  /** Reels only: whether the Reel also appears in the Feed. Not a Trial Reel flag. */
  is_shared_to_feed?: boolean;
}

export interface IgInsightValue {
  name: string;
  period?: string;
  values?: { value: number | Record<string, number>; end_time?: string }[];
  total_value?: { value: number; breakdowns?: unknown[] };
}

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80002]);
const AUTH_CODES = new Set([190, 102]);
const PERMISSION_CODES = new Set([10, 200, 3]);

export function classifyGraphError(status: number, body: unknown): ApiError | null {
  const e = (body as { error?: { message?: string; code?: number; error_subcode?: number; is_transient?: boolean } })?.error;
  if (status >= 200 && status < 300 && !e) return null;
  const code = e?.code;
  const msg = e?.message ?? `HTTP ${status}`;
  if (code !== undefined && AUTH_CODES.has(code)) return new ApiError(msg, status, code, "auth", body);
  if (status === 429 || (code !== undefined && RATE_LIMIT_CODES.has(code))) return new ApiError(msg, status, code, "rate_limit", body);
  if (code !== undefined && PERMISSION_CODES.has(code)) return new ApiError(msg, status, code, "permission", body);
  if (code === 100) return new ApiError(msg, status, code, "invalid_param", body);
  if (status >= 500 || e?.is_transient || code === 1 || code === 2) return new ApiError(msg, status, code, "transient", body);
  return new ApiError(msg, status, code, "other", body);
}

export function parseBucUsage(header: string | null): UsageSnapshot | null {
  if (!header) return null;
  try {
    const parsed = JSON.parse(header) as Record<string, { call_count?: number; total_cputime?: number; total_time?: number; estimated_time_to_regain_access?: number }[]>;
    let max = 0;
    let regain = 0;
    for (const entries of Object.values(parsed)) {
      for (const e of entries) {
        max = Math.max(max, e.call_count ?? 0, e.total_cputime ?? 0, e.total_time ?? 0);
        regain = Math.max(regain, e.estimated_time_to_regain_access ?? 0);
      }
    }
    return { maxPercent: max, estimatedTimeToRegainAccessMin: regain, raw: parsed };
  } catch {
    return null;
  }
}

/** Instagram media → our media kind (Reels report media_type VIDEO; media_product_type tells them apart). */
export function mediaKindOf(m: Pick<IgMedia, "media_type" | "media_product_type">): MediaKind {
  if (m.media_product_type === "REELS") return "reel";
  if (m.media_product_type === "STORY") return "story";
  if (m.media_type === "CAROUSEL_ALBUM") return "carousel";
  return m.media_type === "VIDEO" ? "video" : "image";
}

/** Metrics we skip by default: they error unless the media was crossposted to Facebook. */
const OPT_IN_METRICS = new Set(["crossposted_views", "facebook_views"]);

export class InstagramClient {
  readonly flavor: TokenFlavor;
  readonly base: string;
  usage: UsageSnapshot | null = null;
  calls = 0;
  private token: string;
  private readonly fetchImpl: FetchLike;
  private readonly retry: RetryPolicy;
  private readonly sleeper: (ms: number) => Promise<void>;

  constructor(private readonly o: IgClientOptions) {
    this.token = o.token;
    this.flavor = tokenFlavor(o.token);
    const v = o.version ?? GRAPH_VERSION;
    this.base = this.flavor === "instagram" ? `https://graph.instagram.com/${v}` : `https://graph.facebook.com/${v}`;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.retry = o.retry ?? DEFAULT_RETRY;
    this.sleeper = o.sleeper ?? sleep;
  }

  get igUserId() {
    return this.o.igUserId;
  }

  private authParams(): Record<string, string> {
    const p: Record<string, string> = { access_token: this.token };
    if (this.flavor === "facebook" && this.o.appSecret) {
      p.appsecret_proof = createHmac("sha256", this.o.appSecret).update(this.token).digest("hex");
    }
    return p;
  }

  async get<T>(pathOrUrl: string, params: Record<string, string> = {}): Promise<T> {
    const url = pathOrUrl.startsWith("https://") ? new URL(pathOrUrl) : new URL(`${this.base}/${pathOrUrl.replace(/^\//, "")}`);
    for (const [k, v] of Object.entries({ ...params, ...this.authParams() })) url.searchParams.set(k, v);
    this.calls++;
    return fetchJson<T>(this.fetchImpl, url.toString(), { method: "GET" }, classifyGraphError, this.retry, (res) => {
      const u = parseBucUsage(res.headers.get("x-business-use-case-usage"));
      if (u) this.usage = u;
    }, this.sleeper);
  }

  // ------------------------------------------------------------------ token lifetime
  /**
   * Returns when the token expires (null = never / unknown) and whether it is valid.
   * Facebook tokens: /debug_token with an app access token. Instagram tokens: no introspection endpoint, so a
   * refresh is attempted (allowed once the token is ≥24 h old) which returns the new lifetime.
   */
  async checkToken(now = new Date(), opts: { allowRefresh?: boolean } = {}): Promise<{ valid: boolean; expiresAt: Date | null; neverExpires: boolean; scopes: string[]; refreshed: boolean; note?: string }> {
    if (this.flavor === "facebook") {
      if (!this.o.appId || !this.o.appSecret) {
        await this.get(`${this.o.igUserId}`, { fields: "id" });
        return { valid: true, expiresAt: null, neverExpires: false, scopes: [], refreshed: false, note: "META_APP_ID/META_APP_SECRET missing: lifetime unknown" };
      }
      const url = new URL(`https://graph.facebook.com/${this.o.version ?? GRAPH_VERSION}/debug_token`);
      url.searchParams.set("input_token", this.token);
      url.searchParams.set("access_token", `${this.o.appId}|${this.o.appSecret}`);
      this.calls++;
      const r = await fetchJson<{ data: { is_valid: boolean; expires_at?: number; scopes?: string[]; type?: string } }>(
        this.fetchImpl, url.toString(), { method: "GET" }, classifyGraphError, this.retry, undefined, this.sleeper,
      );
      const exp = r.data.expires_at ?? 0;
      return {
        valid: r.data.is_valid,
        expiresAt: exp > 0 ? new Date(exp * 1000) : null,
        neverExpires: exp === 0,
        scopes: r.data.scopes ?? [],
        refreshed: false,
        note: r.data.type ? `token type ${r.data.type}` : undefined,
      };
    }
    if (opts.allowRefresh === false) {
      await this.get("me", { fields: "user_id,username" });
      return { valid: true, expiresAt: null, neverExpires: false, scopes: [], refreshed: false, note: "Instagram-login token: lifetime unknown without a refresh" };
    }
    try {
      const r = await this.get<{ access_token: string; expires_in: number }>("https://graph.instagram.com/refresh_access_token", { grant_type: "ig_refresh_token" });
      this.token = r.access_token;
      return { valid: true, expiresAt: new Date(now.getTime() + r.expires_in * 1000), neverExpires: false, scopes: [], refreshed: true };
    } catch (e) {
      if (e instanceof ApiError && e.kind === "auth") return { valid: false, expiresAt: null, neverExpires: false, scopes: [], refreshed: false, note: e.message };
      throw e;
    }
  }

  /** The current token (changes after a successful Instagram-token refresh). Never log this. */
  currentToken(): string {
    return this.token;
  }

  // ------------------------------------------------------------------ reads
  async account(): Promise<{ id: string; username: string; followers_count?: number; follows_count?: number; media_count?: number }> {
    return this.get(`${this.o.igUserId}`, { fields: "id,username,followers_count,follows_count,media_count" });
  }

  /** Pages through /media newest-first until `limit` items or `since` is passed. */
  async listMedia(opts: { limit: number; since?: Date; pageSize?: number }): Promise<IgMedia[]> {
    const out: IgMedia[] = [];
    let next: string | undefined;
    let params: Record<string, string> = {
      fields: "id,media_type,media_product_type,caption,permalink,thumbnail_url,media_url,timestamp,like_count,comments_count,is_shared_to_feed",
      limit: String(opts.pageSize ?? 50),
    };
    let page = await this.get<{ data: IgMedia[]; paging?: { next?: string; cursors?: { after?: string } } }>(`${this.o.igUserId}/media`, params);
    for (;;) {
      for (const m of page.data) {
        if (opts.since && new Date(m.timestamp) < opts.since) return out;
        out.push(m);
        if (out.length >= opts.limit) return out;
      }
      next = page.paging?.next;
      const after = page.paging?.cursors?.after;
      if (!next || !after || page.data.length === 0) return out;
      params = { ...params, after };
      page = await this.get(`${this.o.igUserId}/media`, params);
    }
  }

  /**
   * Media insights for the documented metrics of this media kind. If the bundle is rejected as an invalid
   * parameter (a metric not available for this particular item), metrics are retried one by one and the
   * rejected ones are reported, so one bad metric never loses the rest.
   */
  async mediaInsights(mediaId: string, kind: MediaKind): Promise<{ values: Record<string, number>; rejected: string[] }> {
    const metrics = metricsFor("instagram", "instagram_login", kind)
      .map((m) => m.nativeName)
      .filter((m) => !OPT_IN_METRICS.has(m));
    if (!metrics.length) return { values: {}, rejected: [] };
    const toValues = (data: IgInsightValue[]) => {
      const v: Record<string, number> = {};
      for (const d of data) {
        const raw = d.total_value?.value ?? d.values?.[0]?.value;
        if (typeof raw === "number") v[d.name] = raw;
      }
      return v;
    };
    try {
      const r = await this.get<{ data: IgInsightValue[] }>(`${mediaId}/insights`, { metric: metrics.join(",") });
      return { values: toValues(r.data), rejected: [] };
    } catch (e) {
      if (!(e instanceof ApiError) || e.kind !== "invalid_param") throw e;
    }
    const values: Record<string, number> = {};
    const rejected: string[] = [];
    for (const m of metrics) {
      try {
        const r = await this.get<{ data: IgInsightValue[] }>(`${mediaId}/insights`, { metric: m });
        Object.assign(values, toValues(r.data));
      } catch (e) {
        if (e instanceof ApiError && (e.kind === "invalid_param" || e.kind === "permission")) rejected.push(m);
        else throw e;
      }
    }
    return { values, rejected };
  }

  /** Account totals over [since, until) using metric_type=total_value. */
  async accountTotals(metrics: string[], since: Date, until: Date): Promise<Record<string, number>> {
    const r = await this.get<{ data: IgInsightValue[] }>(`${this.o.igUserId}/insights`, {
      metric: metrics.join(","),
      period: "day",
      metric_type: "total_value",
      since: String(Math.floor(since.getTime() / 1000)),
      until: String(Math.floor(until.getTime() / 1000)),
    });
    const out: Record<string, number> = {};
    for (const d of r.data) if (typeof d.total_value?.value === "number") out[d.name] = d.total_value.value;
    return out;
  }

  /** One metric split by a breakdown (e.g. views by follower_type, follows_and_unfollows by follow_type). */
  async accountBreakdown(metric: string, breakdown: string, since: Date, until: Date): Promise<Record<string, number>> {
    const r = await this.get<{ data: Array<{ name: string; total_value?: { breakdowns?: Array<{ results?: Array<{ dimension_values: string[]; value: number }> }> } }> }>(
      `${this.o.igUserId}/insights`,
      { metric, period: "day", metric_type: "total_value", breakdown, since: String(Math.floor(since.getTime() / 1000)), until: String(Math.floor(until.getTime() / 1000)) },
    );
    const out: Record<string, number> = {};
    for (const d of r.data) for (const b of d.total_value?.breakdowns ?? []) for (const res of b.results ?? []) {
      if (typeof res.value === "number" && res.dimension_values[0]) out[res.dimension_values[0]] = res.value;
    }
    return out;
  }
}
