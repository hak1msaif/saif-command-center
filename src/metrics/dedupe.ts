import { createHash } from "node:crypto";

export interface ObservationKeyInput {
  platform: string;
  socialAccountId: string;
  publicationId: string | null;
  metricName: string;
  breakdown?: Record<string, string>;
  source: string;
  /** For cumulative/gauge: the platform's source timestamp if given, else observed time truncated to the poll bucket. */
  bucketTime: Date;
  intervalStart?: Date | null;
  intervalEnd?: Date | null;
}

/** Stable JSON for breakdowns: keys sorted so {a,b} and {b,a} produce the same key. */
export function canonicalBreakdown(b: Record<string, string> = {}): string {
  return JSON.stringify(Object.fromEntries(Object.entries(b).sort(([x], [y]) => x.localeCompare(y))));
}

/**
 * Deterministic dedupe key. Two fetches of the same metric for the same bucket/interval from the same
 * source collapse to one row (INSERT ... ON CONFLICT (dedupe_key) DO NOTHING), so retries are safe.
 */
export function observationDedupeKey(i: ObservationKeyInput): string {
  const parts = [
    i.platform,
    i.socialAccountId,
    i.publicationId ?? "-",
    i.metricName,
    canonicalBreakdown(i.breakdown),
    i.source,
    i.bucketTime.toISOString(),
    i.intervalStart?.toISOString() ?? "-",
    i.intervalEnd?.toISOString() ?? "-",
  ];
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/** Truncate a timestamp to the start of its polling bucket (e.g. 60 s). */
export function bucketOf(t: Date, bucketSeconds: number): Date {
  const ms = bucketSeconds * 1000;
  return new Date(Math.floor(t.getTime() / ms) * ms);
}
