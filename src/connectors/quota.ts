/** API quota ledger: records units used per provider window so the poller can check budgets before calling. */
import type pg from "pg";

export type QuotaWindow = "minute" | "hour" | "day";

/** Start of the window containing `at`. YouTube's daily quota resets at midnight Pacific; callers pass that boundary via `windowStart`. */
export function windowStartOf(at: Date, kind: QuotaWindow): Date {
  const ms = { minute: 60_000, hour: 3_600_000, day: 86_400_000 }[kind];
  return new Date(Math.floor(at.getTime() / ms) * ms);
}

/** Midnight America/Los_Angeles on the day containing `at` (YouTube Data API quota reset). */
export function pacificMidnight(at: Date): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const sinceMidnightMs = ((get("hour") * 60 + get("minute")) * 60 + get("second")) * 1000 + at.getUTCMilliseconds();
  return new Date(at.getTime() - sinceMidnightMs);
}

export async function recordQuotaUse(
  db: pg.ClientBase, provider: string, kind: QuotaWindow, at: Date, units: number, limit: number, windowStart = windowStartOf(at, kind),
): Promise<number> {
  if (units <= 0) return 0;
  const r = await db.query(
    `INSERT INTO api_quota_ledger (provider, window_start, window_kind, units_used, units_limit) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (provider, window_kind, window_start) DO UPDATE SET units_used = api_quota_ledger.units_used + EXCLUDED.units_used,
       units_limit = EXCLUDED.units_limit
     RETURNING units_used`,
    [provider, windowStart, kind, units, limit],
  );
  return r.rows[0].units_used;
}

export async function quotaRemaining(db: pg.ClientBase, provider: string, kind: QuotaWindow, windowStart: Date, limit: number): Promise<number> {
  const r = await db.query("SELECT units_used FROM api_quota_ledger WHERE provider=$1 AND window_kind=$2 AND window_start=$3", [provider, kind, windowStart]);
  return limit - (r.rows[0]?.units_used ?? 0);
}
