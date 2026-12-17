export interface NavItem { href: string; label: string; icon: string; soon?: boolean; min?: "viewer" | "admin" | "owner" }
/** One destination: its own landing page plus the pages inside it. Pages show only while you are in the destination. */
export interface NavGroup { label: string; href: string; icon: string; items: NavItem[]; /** Sits at the bottom of the sidebar, apart from the seven. */ bottom?: boolean; min?: NavItem["min"] }

/**
 * The seven destinations of SAIF Media OS (final directive): Home, Production, Analytics, Trial Lab, Calendar,
 * War Room, Knowledge. Settings holds integrations, data quality, reports and the audit log. Every existing page keeps
 * its URL; only where it sits changed. "Soon" items are shown disabled and never link anywhere.
 */
export const NAV: NavGroup[] = [
  { label: "Home", href: "/founder", icon: "home", items: [
    { href: "/founder", label: "Today", icon: "home" },
    { href: "/decisions", label: "Decision Center", icon: "gavel" },
    { href: "/", label: "Executive Overview", icon: "gauge" },
    { href: "/briefing", label: "Daily Briefing", icon: "sunrise" },
    { href: "/alerts", label: "Alerts", icon: "bell", min: "admin" },
  ] },
  { label: "Production", href: "/production", icon: "clapper", items: [
    { href: "/production", label: "Production board", icon: "clapper" },
    { href: "/scripts", label: "Scripts", icon: "scroll" },
    { href: "/recording", label: "Recording Studio", icon: "video" },
    { href: "/publishing", label: "Publishing Queue", icon: "send" },
    { href: "/studio", label: "SAIF Studio", icon: "wand", soon: true },
  ] },
  { label: "Analytics", href: "/analytics", icon: "chart", items: [
    { href: "/analytics", label: "All platforms", icon: "layers" },
    { href: "/analytics/instagram", label: "Instagram", icon: "instagram" },
    { href: "/analytics/tiktok", label: "TikTok", icon: "tiktok" },
    { href: "/analytics/youtube", label: "YouTube", icon: "youtube" },
    { href: "/content", label: "Published content", icon: "library" },
    { href: "/compare", label: "Compare", icon: "columns" },
    { href: "/audience", label: "Audience", icon: "users" },
    { href: "/growth", label: "Growth", icon: "trending" },
    { href: "/competitors", label: "Competitors", icon: "radar" },
    { href: "/creative", label: "Creative Intelligence", icon: "sparkles", soon: true },
  ] },
  { label: "Trial Lab", href: "/trials", icon: "flask", items: [
    { href: "/trials", label: "Experiments", icon: "flask" },
    { href: "/trials/classify", label: "Classify Reels", icon: "layers" },
  ] },
  { label: "Calendar", href: "/calendar", icon: "calendar", items: [] },
  { label: "War Room", href: "/agents", icon: "bot", items: [] },
  { label: "Knowledge", href: "/brand", icon: "book", items: [] },
  { label: "Settings", href: "/settings", icon: "settings", bottom: true, items: [
    { href: "/settings", label: "Settings", icon: "settings" },
    { href: "/integrations", label: "Integrations", icon: "plug", min: "admin" },
    { href: "/data-quality", label: "Data Quality", icon: "shield" },
    { href: "/reports", label: "Reports", icon: "file" },
    { href: "/costs", label: "Costs", icon: "dollar", min: "admin" },
    { href: "/audit", label: "Audit Log", icon: "history", min: "owner" },
  ] },
];

/** Every page the sidebar can reach (destinations and the pages inside them), for search and active matching. */
export const NAV_PAGES: NavItem[] = NAV.flatMap((g) => [{ href: g.href, label: g.label, icon: g.icon, min: g.min }, ...g.items])
  .filter((i, n, all) => all.findIndex((x) => x.href === i.href) === n);

/** Phone bottom bar: the four places used most on the go, plus More (opens the full menu). */
export const MOBILE_TABS: Array<{ href: string; label: string; icon: string }> = [
  { href: "/founder", label: "Home", icon: "home" },
  { href: "/production", label: "Production", icon: "clapper" },
  { href: "/recording", label: "Record", icon: "video" },
  { href: "/trials", label: "Trial Lab", icon: "flask" },
];
