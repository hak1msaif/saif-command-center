import "server-only";
import { cookies } from "next/headers";
import { TZ, fmtShortDate } from "./format";

export type Platform = "instagram" | "tiktok" | "youtube";
export const PLATFORMS: Platform[] = ["instagram", "tiktok", "youtube"];
export type RangeKey = "today" | "7d" | "30d" | "90d" | "ytd" | "lifetime" | "custom";
export const RANGE_LABEL: Record<RangeKey, string> = {
  today: "Today", "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days", ytd: "Year to date", lifetime: "Lifetime", custom: "Custom",
};
export const CTX_COOKIE = "saif_ctx";

export interface Ctx {
  range: RangeKey;
  platform: Platform | null;
  compare: boolean;
  /** inclusive start, exclusive end */
  start: Date | null;
  end: Date;
  prevStart: Date | null;
  prevEnd: Date | null;
  label: string;
  from?: string;
  to?: string;
}

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Midnight in the display time zone for the calendar day containing `d`. */
function startOfLocalDay(d: Date): Date {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
    .formatToParts(d).reduce<Record<string, string>>((a, p) => ({ ...a, [p.type]: p.value }), {});
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offset = asUtc - d.getTime();
  return new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day) - offset);
}

function parseDay(s: string | undefined): Date | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : startOfLocalDay(d);
}

/** Global date/platform context: URL params win, then the persisted cookie, then defaults (30 days, all platforms). */
export async function getCtx(spIn: SP | Promise<SP>, now = new Date()): Promise<Ctx> {
  const sp = await spIn;
  let saved: { range?: string; platform?: string; compare?: string; from?: string; to?: string } = {};
  try { saved = JSON.parse((await cookies()).get(CTX_COOKIE)?.value ?? "{}"); } catch { saved = {}; }
  const pick = (k: "range" | "platform" | "compare" | "from" | "to") => one(sp[k]) ?? saved[k];
  const rangeRaw = pick("range");
  let range: RangeKey = (Object.keys(RANGE_LABEL) as RangeKey[]).includes(rangeRaw as RangeKey) ? (rangeRaw as RangeKey) : "30d";
  const platRaw = pick("platform");
  const platform = PLATFORMS.includes(platRaw as Platform) ? (platRaw as Platform) : null;
  const compare = pick("compare") !== "0";
  const today0 = startOfLocalDay(now);
  const DAY = 86_400_000;
  let start: Date | null = null;
  let end = now;
  const from = pick("from"), to = pick("to");
  switch (range) {
    case "today": start = today0; break;
    case "7d": start = new Date(today0.getTime() - 6 * DAY); break;
    case "30d": start = new Date(today0.getTime() - 29 * DAY); break;
    case "90d": start = new Date(today0.getTime() - 89 * DAY); break;
    case "ytd": {
      const y = new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric" }).format(now);
      start = parseDay(`${y}-01-01`);
      break;
    }
    case "lifetime": start = null; break;
    case "custom": {
      const f = parseDay(from), t = parseDay(to);
      if (f && t && f <= t) { start = f; end = new Date(Math.min(now.getTime(), t.getTime() + DAY)); }
      else range = "30d", start = new Date(today0.getTime() - 29 * DAY);
      break;
    }
  }
  const len = start ? end.getTime() - start.getTime() : 0;
  const prevStart = start ? new Date(start.getTime() - len) : null;
  const prevEnd = start;
  const label = range === "custom" && start ? `${fmtShortDate(start)} – ${fmtShortDate(new Date(end.getTime() - 1))}` : RANGE_LABEL[range];
  return { range, platform, compare, start, end, prevStart, prevEnd, label, from: range === "custom" ? from : undefined, to: range === "custom" ? to : undefined };
}

/** Query string carrying the global context (for links that should keep it). */
export function ctxQuery(c: Ctx, extra: Record<string, string | undefined> = {}): string {
  const p = new URLSearchParams();
  const merged: Record<string, string | undefined> = {
    range: c.range, platform: c.platform ?? undefined, compare: c.compare ? undefined : "0", from: c.from, to: c.to, ...extra,
  };
  for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
}
