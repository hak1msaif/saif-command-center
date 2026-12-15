export interface NavItem { href: string; label: string; icon: string; soon?: boolean; min?: "viewer" | "admin" | "owner" }
export interface NavGroup { label: string; items: NavItem[] }

export const NAV: NavGroup[] = [
  { label: "Workspace", items: [
    { href: "/", label: "Executive Overview", icon: "gauge" },
    { href: "/briefing", label: "Daily Briefing", icon: "sunrise" },
  ] },
  { label: "Analytics", items: [
    { href: "/analytics", label: "All Platforms", icon: "layers" },
    { href: "/analytics/instagram", label: "Instagram", icon: "instagram" },
    { href: "/analytics/tiktok", label: "TikTok", icon: "tiktok" },
    { href: "/analytics/youtube", label: "YouTube", icon: "youtube" },
    { href: "/audience", label: "Audience Insights", icon: "users" },
    { href: "/growth", label: "Growth Intelligence", icon: "trending" },
  ] },
  { label: "Content", items: [
    { href: "/content", label: "Content Library", icon: "library" },
    { href: "/trials", label: "Trial Reel Laboratory", icon: "flask" },
    { href: "/calendar", label: "Content Calendar", icon: "calendar" },
    { href: "/compare", label: "Compare Videos", icon: "columns" },
    { href: "/creative", label: "Creative Intelligence", icon: "sparkles", soon: true },
  ] },
  { label: "Operations", items: [
    { href: "/recording", label: "Recording Studio", icon: "video" },
    { href: "/production", label: "Production", icon: "clapper" },
    { href: "/studio", label: "SAIF Studio", icon: "wand", soon: true },
    { href: "/publishing", label: "Publishing", icon: "send", soon: true },
  ] },
  { label: "System", items: [
    { href: "/reports", label: "Reports", icon: "file", },
    { href: "/integrations", label: "Integrations", icon: "plug", min: "admin" },
    { href: "/data-quality", label: "Data Quality", icon: "shield" },
    { href: "/settings", label: "Settings", icon: "settings" },
  ] },
];
