/**
 * Calculations over append-only cumulative snapshots.
 *
 * Rules enforced here:
 *  - Growth is only computed between two REAL observations. Nothing is inferred before the first one.
 *  - Rates over an interval are labelled as averages over that interval, never as exact per-minute activity.
 *  - A counter that goes down is flagged as a data-quality issue, not hidden.
 *  - Values at a given age are interpolated only between two real observations that bracket that age,
 *    and the result is marked as interpolated. No extrapolation.
 */

export interface Observation {
  observedAt: Date;
  value: number;
  /** id of the stored row, if any */
  id?: number | string;
}

export interface IntervalDelta {
  from: Date;
  to: Date;
  minutes: number;
  startValue: number;
  endValue: number;
  delta: number;
  /** Average rate over the interval. Not an exact per-minute count. */
  avgPerMinute: number;
  avgPerHour: number;
  basis: "average_over_interval";
  counterDecreased: boolean;
}

export interface QualityFlag {
  kind: "counter_decreased" | "duplicate_timestamp" | "gap";
  at: Date;
  detail: string;
}

const MS_PER_MIN = 60_000;

export function sortObservations(obs: Observation[]): Observation[] {
  return [...obs].sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
}

/**
 * Collapse observations that share a timestamp (keeps the last one by input order) and flag them.
 */
export function dedupeByTimestamp(obs: Observation[]): { series: Observation[]; flags: QualityFlag[] } {
  const flags: QualityFlag[] = [];
  const byTs = new Map<number, Observation>();
  for (const o of obs) {
    const t = o.observedAt.getTime();
    if (byTs.has(t)) {
      const prev = byTs.get(t)!;
      if (prev.value !== o.value) {
        flags.push({ kind: "duplicate_timestamp", at: o.observedAt, detail: `conflicting values ${prev.value} vs ${o.value}` });
      }
    }
    byTs.set(t, o);
  }
  return { series: sortObservations([...byTs.values()]), flags };
}

/** Deltas between successive real observations of a cumulative counter. */
export function intervalDeltas(obs: Observation[], opts: { gapMinutes?: number } = {}): { deltas: IntervalDelta[]; flags: QualityFlag[] } {
  const { series, flags } = dedupeByTimestamp(obs);
  const deltas: IntervalDelta[] = [];
  for (let i = 1; i < series.length; i++) {
    const a = series[i - 1]!;
    const b = series[i]!;
    const minutes = (b.observedAt.getTime() - a.observedAt.getTime()) / MS_PER_MIN;
    const delta = b.value - a.value;
    const counterDecreased = delta < 0;
    if (counterDecreased) {
      flags.push({ kind: "counter_decreased", at: b.observedAt, detail: `${a.value} → ${b.value}` });
    }
    if (opts.gapMinutes !== undefined && minutes > opts.gapMinutes) {
      flags.push({ kind: "gap", at: b.observedAt, detail: `${minutes.toFixed(1)} min since previous observation` });
    }
    deltas.push({
      from: a.observedAt,
      to: b.observedAt,
      minutes,
      startValue: a.value,
      endValue: b.value,
      delta,
      avgPerMinute: delta / minutes,
      avgPerHour: (delta / minutes) * 60,
      basis: "average_over_interval",
      counterDecreased,
    });
  }
  return { deltas, flags };
}

/**
 * Change in average rate between consecutive intervals, per hour², computed at interval midpoints.
 * Positive = growth is speeding up.
 */
export function acceleration(deltas: IntervalDelta[]): { at: Date; perHourPerHour: number }[] {
  const out: { at: Date; perHourPerHour: number }[] = [];
  for (let i = 1; i < deltas.length; i++) {
    const p = deltas[i - 1]!;
    const c = deltas[i]!;
    const midP = (p.from.getTime() + p.to.getTime()) / 2;
    const midC = (c.from.getTime() + c.to.getTime()) / 2;
    const hours = (midC - midP) / 3_600_000;
    if (hours <= 0) continue;
    out.push({ at: c.to, perHourPerHour: (c.avgPerHour - p.avgPerHour) / hours });
  }
  return out;
}

export interface ValueAtAge {
  ageMinutes: number;
  value: number | null;
  method: "observed" | "interpolated" | "unavailable";
  reason?: string;
}

/**
 * Value of a cumulative counter at a given age after publication, for like-for-like comparisons.
 * Returns null when no pair of real observations brackets that age (never extrapolates; never assumes 0 at publish
 * unless an observation at publish time exists).
 */
export function valueAtAge(obs: Observation[], publishedAt: Date, ageMinutes: number, toleranceMinutes = 0): ValueAtAge {
  const { series } = dedupeByTimestamp(obs);
  const target = publishedAt.getTime() + ageMinutes * MS_PER_MIN;
  const tol = toleranceMinutes * MS_PER_MIN;
  let before: Observation | undefined;
  let after: Observation | undefined;
  for (const o of series) {
    const t = o.observedAt.getTime();
    if (Math.abs(t - target) <= tol) return { ageMinutes, value: o.value, method: "observed" };
    if (t < target) before = o;
    else if (!after) after = o;
  }
  if (!before || !after) {
    return {
      ageMinutes,
      value: null,
      method: "unavailable",
      reason: !before ? "no observation before this age (tracking started later)" : "no observation after this age yet",
    };
  }
  const span = after.observedAt.getTime() - before.observedAt.getTime();
  const frac = (target - before.observedAt.getTime()) / span;
  return { ageMinutes, value: before.value + frac * (after.value - before.value), method: "interpolated" };
}

/** Ratio per 1,000 of an explicit denominator. Returns null when the denominator is 0 or missing. */
export function per1000(numerator: number | null | undefined, denominator: number | null | undefined): number | null {
  if (numerator == null || denominator == null || denominator <= 0) return null;
  return (numerator / denominator) * 1000;
}

export interface EngagementRate {
  value: number | null;
  numerator: string;
  denominator: string;
}

/** Engagement rate with its definition carried alongside, so the UI always shows what was divided by what. */
export function engagementRate(
  parts: Record<string, number | null | undefined>,
  denominator: { name: "views" | "reach" | "followers"; value: number | null | undefined },
): EngagementRate {
  const names = Object.keys(parts).sort();
  const known = names.filter((k) => parts[k] != null);
  const value =
    denominator.value && denominator.value > 0 && known.length === names.length
      ? known.reduce((s, k) => s + (parts[k] as number), 0) / denominator.value
      : null;
  return { value, numerator: names.join(" + "), denominator: denominator.name };
}

/** Median of finite numbers, or null for an empty set. */
export function median(values: number[]): number | null {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

/**
 * Percentile rank (0–100) of `value` among `cohort` values measured at the same age.
 * Includes a sample-size warning: with fewer than `minSample` peers the result is flagged low-confidence.
 */
export function percentileRank(value: number, cohort: number[], minSample = 10): { percentile: number | null; n: number; lowConfidence: boolean } {
  const c = cohort.filter(Number.isFinite);
  if (!c.length) return { percentile: null, n: 0, lowConfidence: true };
  const below = c.filter((x) => x < value).length;
  const equal = c.filter((x) => x === value).length;
  return { percentile: ((below + 0.5 * equal) / c.length) * 100, n: c.length, lowConfidence: c.length < minSample };
}

/**
 * Wilson score interval for a proportion (e.g., shares/views), 95% by default.
 * Used to show uncertainty when comparing Trial Reel variations with small samples.
 */
export function wilsonInterval(successes: number, trials: number, z = 1.96): { low: number; high: number; point: number } | null {
  if (trials <= 0 || successes < 0 || successes > trials) return null;
  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const centre = (p + z2 / (2 * trials)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denom;
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half), point: p };
}
