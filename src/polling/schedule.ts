/**
 * Adaptive polling engine: decides when each publication should next be observed, and checks that the
 * whole plan fits inside each platform's documented limits BEFORE high-frequency polling is enabled.
 */

export interface Tier {
  /** inclusive lower bound of age, minutes */
  fromMin: number;
  /** exclusive upper bound of age, minutes (Infinity for the last tier) */
  toMin: number;
  intervalMin: number;
}

/** Desired frequencies from the brief. Subject to budget scaling. */
export const DEFAULT_TIERS: Tier[] = [
  { fromMin: 0, toMin: 60, intervalMin: 1 },
  { fromMin: 60, toMin: 6 * 60, intervalMin: 5 },
  { fromMin: 6 * 60, toMin: 24 * 60, intervalMin: 15 },
  { fromMin: 24 * 60, toMin: 7 * 24 * 60, intervalMin: 60 },
  { fromMin: 7 * 24 * 60, toMin: 30 * 24 * 60, intervalMin: 6 * 60 },
  { fromMin: 30 * 24 * 60, toMin: Number.POSITIVE_INFINITY, intervalMin: 24 * 60 },
];

export interface PollContext {
  ageMin: number;
  /** percentile (0–100) of current growth velocity vs. peers at the same age; undefined if unknown */
  velocityPercentile?: number;
  /** consecutive failed polls for this item or its integration */
  consecutiveErrors?: number;
  /** multiplier ≥ 1 from the budget planner (1 = desired cadence) */
  budgetScale?: number;
  /** if the platform has been observed to refresh this counter no faster than N minutes, don't poll faster */
  observedUpdateIntervalMin?: number;
}

export function tierFor(ageMin: number, tiers: Tier[] = DEFAULT_TIERS): Tier {
  const t = tiers.find((x) => ageMin >= x.fromMin && ageMin < x.toMin);
  if (!t) throw new Error(`no tier for age ${ageMin}`);
  return t;
}

/** Next poll interval in minutes. */
export function nextIntervalMin(ctx: PollContext, tiers: Tier[] = DEFAULT_TIERS): number {
  const tier = tierFor(Math.max(0, ctx.ageMin), tiers);
  let interval = tier.intervalMin * Math.max(1, ctx.budgetScale ?? 1);
  // Fast-growing items get up to 2× more frequent polling (never below 1 min, never below the first tier).
  if (ctx.velocityPercentile !== undefined && ctx.velocityPercentile >= 90 && ctx.ageMin >= 60) {
    interval = interval / 2;
  }
  if (ctx.observedUpdateIntervalMin) interval = Math.max(interval, ctx.observedUpdateIntervalMin);
  // Exponential backoff on errors, capped at 6 h.
  const errs = ctx.consecutiveErrors ?? 0;
  if (errs > 0) interval = Math.min(interval * 2 ** errs, 360);
  return Math.max(1, interval);
}

// ---------------------------------------------------------------------------
// Request budget
// ---------------------------------------------------------------------------

export interface PlatformLoad {
  platform: "instagram" | "tiktok" | "youtube";
  newPostsPerDay: number;
  /** total publications older than 30 days still tracked daily */
  libraryOlderThan30d: number;
  /** items fetched per request (IG insights: 1, TikTok video/query: 20, YouTube videos.list: 50) */
  itemsPerRequest: number;
  /** quota units per request (YouTube videos.list = 1) */
  unitsPerRequest: number;
  /** extra requests per day for account-level metrics, discovery (pagination) and token refresh */
  overheadRequestsPerDay: number;
}

export interface PlatformLimit {
  /** requests or units allowed per window */
  limit: number;
  windowMin: number;
  /** fraction of the limit we allow ourselves to plan for (headroom for retries/publishing) */
  safety: number;
  note: string;
}

export interface BudgetResult {
  platform: string;
  pollsPerDay: number;
  requestsPerDay: number;
  unitsPerDay: number;
  peakRequestsPerMin: number;
  limitPerWindow: number;
  windowMin: number;
  plannedUsageInWindow: number;
  utilisation: number;
  fits: boolean;
  /** multiplier to apply to non-first-hour intervals so the plan fits; 1 if it already fits */
  requiredScale: number;
  note: string;
}

/** Polls per item across one tier at a given interval multiplier. */
function pollsInTier(t: Tier, scale: number): number {
  if (!Number.isFinite(t.toMin)) return 0;
  return (t.toMin - t.fromMin) / (t.intervalMin * scale);
}

/**
 * Steady-state polls per day assuming posts are spread evenly across the day.
 * The first-hour tier is never scaled (it's what makes the live terminal useful); scale applies to later tiers.
 */
export function steadyStatePollsPerDay(load: PlatformLoad, scale = 1, tiers: Tier[] = DEFAULT_TIERS): number {
  let perItemLifetime = 0;
  for (const t of tiers) {
    if (!Number.isFinite(t.toMin)) continue;
    perItemLifetime += pollsInTier(t, t.fromMin === 0 ? 1 : scale);
  }
  const daily = tiers.find((t) => !Number.isFinite(t.toMin))!;
  const olderPollsPerDay = (load.libraryOlderThan30d * (24 * 60)) / (daily.intervalMin * scale);
  return load.newPostsPerDay * perItemLifetime + olderPollsPerDay;
}

/** Peak concurrent request rate: assume up to `burst` posts in the first hour at once. */
export function peakRequestsPerMin(load: PlatformLoad, burst: number): number {
  return Math.ceil(burst / load.itemsPerRequest);
}

export function planBudget(load: PlatformLoad, limit: PlatformLimit, burst = 4): BudgetResult {
  const evaluate = (scale: number) => {
    const polls = steadyStatePollsPerDay(load, scale);
    // Batching: polls of different items at the same moment share a request. Approximate with ceil(polls / itemsPerRequest).
    const requests = Math.ceil(polls / load.itemsPerRequest) + load.overheadRequestsPerDay;
    const units = requests * load.unitsPerRequest;
    const usageInWindow = (units * limit.windowMin) / (24 * 60);
    const peak = peakRequestsPerMin(load, burst) * load.unitsPerRequest;
    // For per-minute limits the binding constraint is peak per-minute load, not the daily average.
    const binding = limit.windowMin <= 1 ? Math.max(usageInWindow, peak) : limit.windowMin >= 24 * 60 ? units : usageInWindow;
    return { polls, requests, units, usageInWindow: binding, peak };
  };
  const cap = limit.limit * limit.safety;
  let scale = 1;
  let r = evaluate(scale);
  while (r.usageInWindow > cap && scale < 1024) {
    scale *= 1.25;
    r = evaluate(scale);
  }
  const base = evaluate(1);
  return {
    platform: load.platform,
    pollsPerDay: Math.round(base.polls),
    requestsPerDay: base.requests,
    unitsPerDay: base.units,
    peakRequestsPerMin: base.peak,
    limitPerWindow: limit.limit,
    windowMin: limit.windowMin,
    plannedUsageInWindow: Math.round(base.usageInWindow),
    utilisation: base.usageInWindow / limit.limit,
    fits: base.usageInWindow <= cap,
    requiredScale: r.usageInWindow <= cap ? Number(scale.toFixed(2)) : Number.POSITIVE_INFINITY,
    note: limit.note,
  };
}

/** Documented limits (verified 2026-12-15). */
export const LIMITS = {
  tiktokVideoQuery: {
    limit: 600,
    windowMin: 1,
    safety: 0.5,
    note: "/v2/video/query/: 600 req/min sliding window per endpoint; max 20 video ids per request.",
  },
  youtubeData: {
    limit: 10_000,
    windowMin: 24 * 60,
    safety: 0.6,
    note: "YouTube Data API default 10,000 units/day; videos.list = 1 unit, up to 50 ids per call. Increase via quota audit.",
  },
  /** Instagram BUC limit = 4800 × impressions per rolling 24h per app-user. Impressions is account-dependent. */
  instagram: (accountImpressions24h: number): PlatformLimit => ({
    limit: 4800 * Math.max(1, accountImpressions24h),
    windowMin: 24 * 60,
    safety: 0.3,
    note: "Instagram Platform BUC: calls/24h = 4800 × account impressions (rolling). Read X-Business-Use-Case-Usage on every response.",
  }),
} as const;
