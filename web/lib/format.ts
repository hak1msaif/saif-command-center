export const TZ = process.env.DISPLAY_TIMEZONE || "America/New_York";

/** Full number with separators below 10k, compact above (12.4K, 1.2M). Never rounds a small value to look bigger. */
export function fmtNum(n: number | null | undefined, o: { compact?: boolean; digits?: number } = {}): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  const compact = o.compact ?? Math.abs(n) >= 10_000;
  return new Intl.NumberFormat("en-US", { notation: compact ? "compact" : "standard", maximumFractionDigits: o.digits ?? (compact ? 1 : Math.abs(n) < 10 ? 2 : 0) }).format(n);
}

export function fmtInt(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}

export function fmtPct(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return `${n.toFixed(digits)}%`;
}

/** Signed change: "+12.4%". */
export function fmtSignedPct(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return `${n > 0 ? "+" : n < 0 ? "−" : "±"}${Math.abs(n).toFixed(digits)}%`;
}

export function fmtSigned(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return `${n > 0 ? "+" : n < 0 ? "−" : "±"}${fmtNum(Math.abs(n))}`;
}

export function fmtDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const m = Math.floor(seconds / 60), s = Math.round(seconds % 60);
  if (m < 60) return `${m}:${String(s).padStart(2, "0")}`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtDate(d: Date | string | null | undefined, withTime = false): string {
  if (!d) return "—";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, month: "short", day: "numeric", year: "numeric", ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(new Date(d));
}

export function fmtShortDate(d: Date | string | null | undefined): string {
  if (!d) return "—";
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" }).format(new Date(d));
}

/** YYYY-MM-DD in the display time zone. */
export function ymdLocal(d: Date | string): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d));
  return p;
}

export function ago(d: Date | string | null | undefined): string {
  if (!d) return "never";
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 0) return "just now";
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172_800) return `${Math.round(s / 3600)} h ago`;
  if (s < 86_400 * 60) return `${Math.round(s / 86_400)} days ago`;
  return `${Math.round(s / (86_400 * 30.4))} months ago`;
}

/** Age of a post: "5 h", "3 d", "4 mo". */
export function fmtAge(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return "—";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48) return `${Math.round(hours)} h`;
  const d = hours / 24;
  if (d < 60) return `${Math.round(d)} d`;
  if (d < 730) return `${Math.round(d / 30.4)} mo`;
  return `${(d / 365).toFixed(1)} y`;
}

export const PLATFORM_LABEL: Record<string, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };
export const SOURCE_LABEL: Record<string, string> = {
  instagram_api: "Instagram API", tiktok_display_api: "TikTok Display API", tiktok_business_api: "TikTok Business API",
  youtube_data_api: "YouTube Data API", youtube_analytics_api: "YouTube Analytics API", buzzfy: "Buzzfy import (Instagram API data)",
  vidiq: "vidIQ import", native_export: "Native export", screenshot_manual: "Screenshot entry", manual_entry: "Manual entry", muse: "Muse",
};
