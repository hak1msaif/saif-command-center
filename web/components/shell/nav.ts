export interface NavItem { href: string; label: string; icon: string; soon?: boolean; min?: "viewer" | "admin" | "owner" }
export interface NavGroup { label: string; items: NavItem[]; /** Folded until opened, unless it holds the current page. */ folded?: boolean }

/** The seven departments of SAIF Media OS. "Soon" items are shown disabled and never link anywhere. */
export const NAV: NavGroup[] = [
  { label: "Executive", items: [
    { href: "/founder", label: "Founder Dashboard", icon: "home" },
    { href: "/", label: "Executive Overview", icon: "gauge" },
    { href: "/briefing", label: "Daily Briefing", icon: "sunrise" },
    { href: "/decisions", label: "Decision Center", icon: "gavel" },
  ] },
  { label: "Intelligence", items: [
    { href: "/analytics", label: "All Platforms", icon: "layers" },
    { href: "/analytics/instagram", label: "Instagram", icon: "instagram" },
    { href: "/analytics/tiktok", label: "TikTok", icon: "tiktok" },
    { href: "/analytics/youtube", label: "YouTube", icon: "youtube" },
    { href: "/audience", label: "Audience Intelligence", icon: "users" },
    { href: "/growth", label: "Growth Intelligence", icon: "trending" },
    { href: "/competitors", label: "Competitors", icon: "radar" },
    { href: "/creative", label: "Creative Intelligence", icon: "sparkles", soon: true },
  ] },
  { label: "Creative", items: [
    { href: "/scripts", label: "Script Library", icon: "scroll" },
    { href: "/brand", label: "Brand Knowledge", icon: "book" },
    { href: "/agents", label: "AI War Room", icon: "bot" },
  ] },
  { label: "Production", items: [
    { href: "/production", label: "Production Command Center", icon: "clapper" },
    { href: "/recording", label: "Recording Studio", icon: "video" },
    { href: "/studio", label: "SAIF Studio", icon: "wand", soon: true },
  ] },
  { label: "Distribution", items: [
    { href: "/trials", label: "Trial Reel Laboratory", icon: "flask" },
    { href: "/calendar", label: "Content Calendar", icon: "calendar" },
    { href: "/content", label: "Published Content", icon: "library" },
    { href: "/compare", label: "Cross-Platform Comparisons", icon: "columns" },
    { href: "/publishing", label: "Publishing Queue", icon: "send", soon: true },
  ] },
  { label: "Commercial", folded: true, items: [
    { href: "/commercial", label: "Funnel and Revenue", icon: "dollar", soon: true },
  ] },
  { label: "System", items: [
    { href: "/integrations", label: "Integrations", icon: "plug", min: "admin" },
    { href: "/data-quality", label: "Data Quality", icon: "shield" },
    { href: "/reports", label: "Reports", icon: "file" },
    { href: "/audit", label: "Audit Log", icon: "history", min: "owner" },
    { href: "/settings", label: "Settings", icon: "settings" },
  ] },
];
