/**
 * Metric availability registry: the single source of truth for which metrics the system may
 * request from each official API. Connectors must call `assertSupported` before requesting a field,
 * so an unsupported or invented metric fails loudly instead of being silently stored.
 *
 * Every entry cites the official doc it was verified against (verified 2026-12-15).
 * Re-verify on each Graph API / TikTok / YouTube version bump.
 */

export type Platform = "instagram" | "tiktok" | "youtube";
export type Provider =
  | "instagram_login"
  | "instagram_facebook_login"
  | "tiktok_display"
  | "tiktok_business"
  | "youtube_data"
  | "youtube_analytics";
export type MediaKind = "reel" | "story" | "carousel" | "image" | "video" | "short" | "long_form";
export type MetricKind = "cumulative" | "interval" | "gauge" | "ratio" | "distribution";

export interface MetricDefinition {
  platform: Platform;
  metricName: string; // canonical name in this system
  nativeName: string; // exact API field
  kind: MetricKind;
  unit: "count" | "seconds" | "milliseconds" | "minutes" | "percent" | "ratio";
  scope: "media" | "account";
  appliesTo: MediaKind[];
  provider: Provider;
  requiredScopes: string[];
  isEstimated?: boolean;
  inDevelopment?: boolean;
  latencyNote?: string;
  definition: string;
  sourceDocUrl: string;
  verifiedOn: string;
  /** "documented" = in official reference. "unverified" = only seen in third-party docs; must be confirmed in the developer portal before use. */
  evidence: "documented" | "unverified";
}

const VERIFIED = "2026-12-15";
const IG_MEDIA_DOC = "https://developers.facebook.com/docs/instagram-platform/reference/instagram-media/insights/";
const IG_USER_DOC = "https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights";
const IG_SCOPES = ["instagram_business_basic", "instagram_business_manage_insights"];
const IG_LATENCY = "Up to 48h delay; stored by Meta up to 2 years; empty set (not 0) when unavailable.";
const TT_QUERY_DOC = "https://developers.tiktok.com/doc/tiktok-api-v2-video-query/";
const TT_USER_DOC = "https://developers.tiktok.com/doc/tiktok-api-v2-get-user-info/";
const TT_BIZ_DOC = "https://business-api.tiktok.com/portal/docs/get-post-data-of-a-tiktok-account/v1.3";
const YT_DATA_DOC = "https://developers.google.com/youtube/v3/docs/videos";
const YT_ANALYTICS_DOC = "https://developers.google.com/youtube/analytics/metrics";
const YT_LATENCY = "YouTube Analytics data has 48-72h processing latency; treat recent days as provisional.";
const YT_SCOPES = ["https://www.googleapis.com/auth/yt-analytics.readonly", "https://www.googleapis.com/auth/youtube.readonly"];

function ig(
  metricName: string,
  appliesTo: MediaKind[],
  kind: MetricKind,
  definition: string,
  extra: Partial<MetricDefinition> = {},
): MetricDefinition {
  return {
    platform: "instagram",
    metricName,
    nativeName: metricName,
    kind,
    unit: "count",
    scope: "media",
    appliesTo,
    provider: "instagram_login",
    requiredScopes: IG_SCOPES,
    latencyNote: IG_LATENCY,
    definition,
    sourceDocUrl: IG_MEDIA_DOC,
    verifiedOn: VERIFIED,
    evidence: "documented",
    ...extra,
  };
}

const FEED: MediaKind[] = ["image", "video"]; // carousel albums: insights unavailable for children; parent uses FEED metrics
const FEED_CAROUSEL: MediaKind[] = ["image", "video", "carousel"];

export const METRICS: MetricDefinition[] = [
  // ---------------- Instagram media insights (lifetime totals → stored as cumulative snapshots)
  ig("views", [...FEED_CAROUSEL, "reel", "story"], "cumulative", "Number of times the media was played or displayed.", { inDevelopment: true }),
  ig("reach", [...FEED_CAROUSEL, "reel", "story"], "cumulative", "Unique accounts that saw the media (estimated).", { isEstimated: true }),
  ig("likes", [...FEED_CAROUSEL, "reel"], "cumulative", "Likes on the media."),
  ig("comments", [...FEED_CAROUSEL, "reel"], "cumulative", "Comments on the media."),
  ig("shares", [...FEED_CAROUSEL, "reel", "story"], "cumulative", "Shares of the media."),
  ig("saved", [...FEED_CAROUSEL, "reel"], "cumulative", "Saves of the media."),
  ig("reposts", [...FEED_CAROUSEL, "reel", "story"], "cumulative", "Reposts of the media (added Dec 2025)."),
  ig("total_interactions", [...FEED_CAROUSEL, "reel", "story"], "cumulative", "Likes + saves + comments + shares, minus unlikes/unsaves/deleted comments.", { inDevelopment: true }),
  ig("follows", [...FEED_CAROUSEL, "story"], "cumulative", "Accounts that followed after viewing the media. Not available for Reels."),
  ig("profile_visits", [...FEED_CAROUSEL, "story"], "cumulative", "Profile visits from the media. Not available for Reels."),
  ig("profile_activity", [...FEED_CAROUSEL, "story"], "cumulative", "Actions on profile after engaging with the media (breakdown action_type)."),
  ig("ig_reels_avg_watch_time", ["reel"], "ratio", "Average time spent playing the Reel.", { unit: "milliseconds" }),
  ig("ig_reels_video_view_total_time", ["reel"], "cumulative", "Total time the Reel was played, including replays.", { unit: "milliseconds", inDevelopment: true }),
  ig("reels_skip_rate", ["reel"], "ratio", "Share of views where the viewer skipped within the first seconds (estimated).", { unit: "percent", isEstimated: true, inDevelopment: true }),
  ig("facebook_views", [...FEED, "reel", "story"], "cumulative", "Views on Facebook for crossposted media."),
  ig("crossposted_views", ["reel"], "cumulative", "Combined IG + FB views for Reels crossposted to Facebook; errors if not crossposted."),
  ig("replies", ["story"], "cumulative", "Story replies (returns 0 for EU/Japan users). Story metrics only for 24h."),
  ig("navigation", ["story"], "cumulative", "Story navigation actions (breakdown story_navigation_action_type)."),
  ig("link_clicks", ["story"], "cumulative", "Story link sticker taps."),

  // ---------------- Instagram account insights (day period → interval)
  ...(["reach", "views", "accounts_engaged", "total_interactions", "likes", "comments", "shares", "saves", "replies", "reposts", "profile_links_taps"] as const).map(
    (m): MetricDefinition => ({
      ...ig(`account_${m}`, [], "interval", `Account-level ${m} over the requested day window.`, { scope: "account", sourceDocUrl: IG_USER_DOC }),
      nativeName: m,
    }),
  ),
  {
    ...ig("account_follows_and_unfollows", [], "interval", "Follows and unfollows (breakdown follow_type). Requires ≥100 followers.", { scope: "account", sourceDocUrl: IG_USER_DOC }),
    nativeName: "follows_and_unfollows",
  },
  {
    ...ig("account_follower_demographics", [], "distribution", "Follower age/city/country/gender, top 45 values. Requires ≥100 followers.", { scope: "account", sourceDocUrl: IG_USER_DOC }),
    nativeName: "follower_demographics",
  },
  {
    ...ig("account_engaged_audience_demographics", [], "distribution", "Engaged audience demographics. Requires ≥100 engagements.", { scope: "account", sourceDocUrl: IG_USER_DOC }),
    nativeName: "engaged_audience_demographics",
  },
  {
    ...ig("account_online_followers", [], "distribution", "Followers online by hour (lifetime period, last 30 days only). Listed in the insights limitations, not the metrics table.", { scope: "account", sourceDocUrl: IG_USER_DOC }),
    nativeName: "online_followers",
    evidence: "unverified",
  },
  {
    ...ig("account_followers_count", [], "gauge", "followers_count field on the IG User node.", { scope: "account", sourceDocUrl: "https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/get-started" }),
    nativeName: "followers_count",
  },

  // ---------------- TikTok Display API (/v2/video/query/, max 20 ids per request)
  ...(["view_count", "like_count", "comment_count", "share_count"] as const).map(
    (f): MetricDefinition => ({
      platform: "tiktok",
      metricName: f.replace("_count", "s"),
      nativeName: f,
      kind: "cumulative",
      unit: "count",
      scope: "media",
      appliesTo: ["video"],
      provider: "tiktok_display",
      requiredScopes: ["video.list"],
      definition: `Public ${f.replace("_count", "")} counter returned by /v2/video/query/.`,
      sourceDocUrl: TT_QUERY_DOC,
      verifiedOn: VERIFIED,
      evidence: "documented",
    }),
  ),
  ...(["follower_count", "following_count", "likes_count", "video_count"] as const).map(
    (f): MetricDefinition => ({
      platform: "tiktok",
      metricName: `account_${f}`,
      nativeName: f,
      kind: "gauge",
      unit: "count",
      scope: "account",
      appliesTo: [],
      provider: "tiktok_display",
      requiredScopes: ["user.info.stats"],
      definition: `Account ${f} from /v2/user/info/.`,
      sourceDocUrl: TT_USER_DOC,
      verifiedOn: VERIFIED,
      evidence: "documented",
    }),
  ),
  // ---------------- TikTok API for Business (Accounts API) — requires Business Account + approved app.
  ...(
    [
      ["reach", "cumulative", "count"],
      ["average_time_watched", "ratio", "seconds"],
      ["total_time_watched", "cumulative", "seconds"],
      ["full_video_watched_rate", "ratio", "percent"],
      ["impression_sources", "distribution", "percent"],
    ] as const
  ).map(
    ([f, kind, unit]): MetricDefinition => ({
      platform: "tiktok",
      metricName: `biz_${f}`,
      nativeName: f,
      kind,
      unit,
      scope: "media",
      appliesTo: ["video"],
      provider: "tiktok_business",
      requiredScopes: ["(Accounts API scopes; confirm in TikTok for Business developer portal)"],
      definition: `Organic ${f} from the Accounts API post data endpoint.`,
      sourceDocUrl: TT_BIZ_DOC,
      verifiedOn: VERIFIED,
      evidence: "unverified",
    }),
  ),

  // ---------------- YouTube Data API v3 (videos.list part=statistics, max 50 ids per call, 1 unit)
  ...(["viewCount", "likeCount", "commentCount"] as const).map(
    (f): MetricDefinition => ({
      platform: "youtube",
      metricName: `data_${f}`,
      nativeName: f,
      kind: "cumulative",
      unit: "count",
      scope: "media",
      appliesTo: ["short", "long_form"],
      provider: "youtube_data",
      requiredScopes: ["https://www.googleapis.com/auth/youtube.readonly"],
      latencyNote: "Public counter; provisional. Do not mix with Analytics API finalized values.",
      definition: `videos.statistics.${f} (public, near-real-time counter).`,
      sourceDocUrl: YT_DATA_DOC,
      verifiedOn: VERIFIED,
      evidence: "documented",
    }),
  ),
  {
    platform: "youtube",
    metricName: "data_subscriberCount",
    nativeName: "subscriberCount",
    kind: "gauge",
    unit: "count",
    scope: "account",
    appliesTo: [],
    provider: "youtube_data",
    requiredScopes: ["https://www.googleapis.com/auth/youtube.readonly"],
    definition: "channels.statistics.subscriberCount (rounded to 3 significant figures publicly).",
    sourceDocUrl: "https://developers.google.com/youtube/v3/docs/channels",
    verifiedOn: VERIFIED,
    evidence: "documented",
  },
  // ---------------- YouTube Analytics API (targeted queries; day dimension → interval)
  ...(
    [
      ["views", "count", "interval", "Views. For Shorts since 2025-03-31 counts each start/replay; unified definition updated 2026."],
      ["engagedViews", "count", "interval", "Views past the first seconds (the pre-2025 Shorts view definition)."],
      ["estimatedMinutesWatched", "minutes", "interval", "Minutes watched, includes TV co-views."],
      ["averageViewDuration", "seconds", "ratio", "Average playback length in seconds."],
      ["averageViewPercentage", "percent", "ratio", "Average percentage of the video watched."],
      ["likes", "count", "interval", "Likes in the window."],
      ["comments", "count", "interval", "Comments in the window."],
      ["shares", "count", "interval", "Shares via Share button in the window."],
      ["subscribersGained", "count", "interval", "Subscribes attributed (video filter: watch page only)."],
      ["subscribersLost", "count", "interval", "Unsubscribes attributed (video filter: watch page only)."],
      ["audienceWatchRatio", "ratio", "distribution", "Retention curve value at elapsedVideoTimeRatio; can exceed 1."],
      ["relativeRetentionPerformance", "ratio", "distribution", "0–1 retention vs similar-length videos; 0.5 = median."],
      ["viewerPercentage", "percent", "distribution", "Demographic share (ageGroup, gender)."],
    ] as const
  ).map(
    ([f, unit, kind, def]): MetricDefinition => ({
      platform: "youtube",
      metricName: `yta_${f}`,
      nativeName: f,
      kind,
      unit,
      scope: "media",
      appliesTo: ["short", "long_form"],
      provider: "youtube_analytics",
      requiredScopes: YT_SCOPES,
      latencyNote: YT_LATENCY,
      definition: def,
      sourceDocUrl: YT_ANALYTICS_DOC,
      verifiedOn: VERIFIED,
      evidence: "documented",
    }),
  ),
];

/** Fields that look plausible but are NOT available. Requests for them must be refused. */
export const KNOWN_UNAVAILABLE: Record<string, string> = {
  "instagram:impressions": "Deprecated for media created after 2024-07-02 and for all versions from 2025-04-21.",
  "instagram:plays": "Deprecated v22.0+ (2025-04-21). Use views.",
  "instagram:video_views": "Deprecated v21.0+ (2025-01-08). Use views.",
  "instagram:retention_curve": "No official Reels retention curve endpoint. Use ig_reels_avg_watch_time / reels_skip_rate.",
  "instagram:trial_reel_non_follower_reach": "No documented trial-specific insight. Use reach + manual import from the app.",
  "tiktok:retention_curve": "Not in Display API; Accounts API exposes full_video_watched_rate only (unverified).",
  "tiktok:saves": "Not returned by /v2/video/query/.",
};

const index = new Map(METRICS.map((m) => [`${m.platform}:${m.provider}:${m.metricName}`, m]));

export class UnsupportedMetricError extends Error {}

export function getMetric(platform: Platform, provider: Provider, metricName: string): MetricDefinition | undefined {
  return index.get(`${platform}:${provider}:${metricName}`);
}

/** Throws unless the metric is documented for this platform/provider (and media kind, if given). */
export function assertSupported(
  platform: Platform,
  provider: Provider,
  metricName: string,
  mediaKind?: MediaKind,
  opts: { allowUnverified?: boolean } = {},
): MetricDefinition {
  const known = KNOWN_UNAVAILABLE[`${platform}:${metricName}`];
  if (known) throw new UnsupportedMetricError(`${platform}.${metricName} is unavailable: ${known}`);
  // Instagram Login vs Facebook Login share the same media/user insights metrics.
  const lookupProvider = provider === "instagram_facebook_login" ? "instagram_login" : provider;
  const def = getMetric(platform, lookupProvider, metricName);
  if (!def) throw new UnsupportedMetricError(`${platform}.${metricName} is not a documented metric for ${provider}`);
  if (def.evidence === "unverified" && !opts.allowUnverified) {
    throw new UnsupportedMetricError(`${platform}.${metricName} is not yet verified against the official portal`);
  }
  if (mediaKind && def.scope === "media" && def.appliesTo.length && !def.appliesTo.includes(mediaKind)) {
    throw new UnsupportedMetricError(`${platform}.${metricName} does not apply to ${mediaKind}`);
  }
  return def;
}

/** Media-level metrics to request for a given media kind (documented only). */
export function metricsFor(platform: Platform, provider: Provider, mediaKind: MediaKind): MetricDefinition[] {
  return METRICS.filter(
    (m) =>
      m.platform === platform &&
      m.provider === provider &&
      m.scope === "media" &&
      m.evidence === "documented" &&
      m.appliesTo.includes(mediaKind),
  );
}
