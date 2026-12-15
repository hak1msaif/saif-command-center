export const TZ = process.env.DISPLAY_TIMEZONE || "America/New_York";

export function fmtNum(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return new Intl.NumberFormat("en-US", { notation: n >= 100_000 ? "compact" : "standard", maximumFractionDigits: 1 }).format(n);
}

export function fmtDate(d: Date | string | null | undefined, withTime = false): string {
  if (!d) return "—";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, month: "short", day: "numeric", year: "numeric", ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(new Date(d));
}

export function ago(d: Date | string | null | undefined): string {
  if (!d) return "never";
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172_800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} days ago`;
}

export const PLATFORM_LABEL: Record<string, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };
export const SOURCE_LABEL: Record<string, string> = {
  instagram_api: "Instagram API", tiktok_display_api: "TikTok API", youtube_data_api: "YouTube Data API",
  youtube_analytics_api: "YouTube Analytics", buzzfy: "Buzzfy import", vidiq: "vidIQ import", native_export: "Native export",
  screenshot_manual: "Screenshot entry", manual_entry: "Manual entry",
};
