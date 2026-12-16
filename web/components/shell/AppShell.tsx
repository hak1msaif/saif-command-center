"use client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3, BookOpen, Bot, Calendar, ChevronDown, ChevronsLeft, ChevronsRight, Clapperboard, Columns3, DollarSign, FileText, FlaskConical, Gauge, Gavel, History, House,
  Layers, Library, LogOut, Menu, Plug, Radar, ScrollText, Search, Send, Settings, ShieldCheck, Sparkles, Sunrise, TrendingUp, Users, Video, Wand2, X,
} from "lucide-react";
import { PlatformIcon } from "../platform";
import { NAV } from "./nav";

const ICONS: Record<string, ReactNode> = {
  gauge: <Gauge />, sunrise: <Sunrise />, layers: <Layers />, users: <Users />, trending: <TrendingUp />, library: <Library />, flask: <FlaskConical />,
  calendar: <Calendar />, columns: <Columns3 />, sparkles: <Sparkles />, radar: <Radar />, clapper: <Clapperboard />, wand: <Wand2 />, send: <Send />, file: <FileText />,
  plug: <Plug />, video: <Video />, shield: <ShieldCheck />, settings: <Settings />, chart: <BarChart3 />, home: <House />, gavel: <Gavel />,
  scroll: <ScrollText />, book: <BookOpen />, bot: <Bot />, dollar: <DollarSign />, history: <History />,
  instagram: <PlatformIcon platform="instagram" colored={false} />, tiktok: <PlatformIcon platform="tiktok" colored={false} />, youtube: <PlatformIcon platform="youtube" colored={false} />,
};

const RANGES = [
  ["today", "Today"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], ["90d", "Last 90 days"], ["ytd", "Year to date"], ["lifetime", "Lifetime"], ["custom", "Custom range"],
] as const;

interface Props {
  children: ReactNode;
  user: { displayName: string; role: string };
  roleRank: number;
  initialCollapsed: boolean;
  lastSync: string | null;
  /** Worst collection-job health (success / skipped / partial / stale / failed); null before any job has run. */
  syncHealth: "success" | "skipped" | "partial" | "stale" | "failed" | null;
  ctx: { range: string; platform: string | null; compare: boolean; from?: string; to?: string };
  signOut: () => Promise<void>;
  dqOpen: number;
}

const RANK: Record<string, number> = { viewer: 0, admin: 3, owner: 4 };

function agoText(iso: string | null): string {
  if (!iso) return "never";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172_800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

export function AppShell({ children, user, roleRank, initialCollapsed, lastSync, ctx, signOut, dqOpen, syncHealth }: Props) {
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  const pathname = usePathname();
  useEffect(() => setMobileOpen(false), [pathname]);
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    document.cookie = `saif_nav=${next ? "c" : "e"}; path=/; max-age=31536000; samesite=lax`;
  };
  const active = (href: string) => (href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`));
  // Longest-prefix match so /analytics/instagram doesn't also light up /analytics.
  const activeHref = useMemo(() => {
    const all = NAV.flatMap((g) => g.items).filter((i) => !i.soon && active(i.href));
    return all.sort((a, b) => b.href.length - a.href.length)[0]?.href;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Department folding (progressive disclosure). Remembered per browser; the department holding the current page always shows.
  const [folded, setFolded] = useState<Set<string>>(() => new Set(NAV.filter((g) => g.folded).map((g) => g.label)));
  useEffect(() => {
    try {
      const saved = localStorage.getItem("saif_nav_folded");
      if (saved) setFolded(new Set(JSON.parse(saved) as string[]));
    } catch { /* keep defaults */ }
  }, []);
  const toggleGroup = (label: string) => setFolded((prev) => {
    const next = new Set(prev);
    if (next.has(label)) next.delete(label); else next.add(label);
    try { localStorage.setItem("saif_nav_folded", JSON.stringify([...next])); } catch { /* private mode */ }
    return next;
  });

  const nav = (isMobile: boolean) => (
    <nav aria-label="Main" className="flex-1 space-y-2 overflow-y-auto overflow-x-hidden px-2 py-2.5 scroll-area">
      {NAV.map((g) => {
        const wide = !collapsed || isMobile;
        const holdsActive = g.items.some((i) => i.href === activeHref);
        const open = !wide || holdsActive || !folded.has(g.label);
        return (
        <div key={g.label}>
          {wide ? (
            <button type="button" onClick={() => toggleGroup(g.label)} aria-expanded={open} disabled={holdsActive}
              className="flex w-full items-center justify-between rounded px-2 pb-1 text-2xs font-semibold uppercase tracking-wider text-faint hover:text-muted disabled:cursor-default disabled:hover:text-faint">
              {g.label}
              {!holdsActive && <ChevronDown aria-hidden className={`size-3 transition-transform ${open ? "" : "-rotate-90"}`} />}
            </button>
          ) : <div className="mx-2 mb-1 border-t border-line" aria-hidden />}
          {open && <ul className="space-y-0.5">
            {g.items.filter((i) => !i.min || roleRank >= RANK[i.min]).map((i) => {
              const isActive = i.href === activeHref;
              const iconEl = <span className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-4">{ICONS[i.icon]}</span>;
              const showLabel = !collapsed || isMobile;
              if (i.soon) {
                return (
                  <li key={i.href}>
                    <span aria-disabled="true" title={`${i.label}: in development, not available yet`}
                      className="flex cursor-not-allowed items-center gap-2.5 rounded-md px-2 py-[5px] text-[13px] text-faint/70">
                      {iconEl}
                      {showLabel && <><span className="truncate">{i.label}</span><span className="ml-auto rounded bg-white/5 px-1 text-[10px] uppercase tracking-wide">Soon</span></>}
                    </span>
                  </li>
                );
              }
              return (
                <li key={i.href}>
                  <Link href={i.href} title={showLabel ? undefined : i.label} aria-current={isActive ? "page" : undefined}
                    className={`group relative flex items-center gap-2.5 rounded-md px-2 py-[5px] text-[13px] transition-colors ${isActive ? "bg-white/[0.06] font-medium text-ink" : "text-muted hover:bg-white/[0.04] hover:text-ink"}`}>
                    {isActive && <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-accent" aria-hidden />}
                    {iconEl}
                    {showLabel && <span className="truncate">{i.label}</span>}
                    {showLabel && i.href === "/data-quality" && dqOpen > 0 && <span className="num ml-auto rounded bg-warn/15 px-1.5 text-[10px] font-semibold text-warn">{dqOpen}</span>}
                  </Link>
                </li>
              );
            })}
          </ul>}
        </div>
        );
      })}
    </nav>
  );

  const brand = (isMobile: boolean) => (
    <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-line px-3">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent text-sm font-bold text-white">S</div>
      {(!collapsed || isMobile) && (
        <div className="min-w-0 leading-tight">
          <p className="truncate text-sm font-semibold">SAIF Media OS</p>
          <p className="truncate text-2xs text-faint">Command Center</p>
        </div>
      )}
    </div>
  );

  const footer = (isMobile: boolean) => {
    const wide = !collapsed || isMobile;
    return (
      <div className={`flex shrink-0 items-center gap-1 border-t border-line p-2 ${wide ? "" : "flex-col"}`}>
        {wide && (
          <div className="min-w-0 flex-1 px-1.5">
            <p className="truncate text-xs font-medium">{user.displayName}</p>
            <p className="text-2xs capitalize text-faint">{user.role}</p>
          </div>
        )}
        <form action={signOut}>
          <button title="Sign out" aria-label="Sign out" className="flex items-center rounded-md p-1.5 text-muted hover:bg-white/[0.04] hover:text-ink"><LogOut className="size-4" /></button>
        </form>
        {!isMobile && (
          <button onClick={toggle} title={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="flex items-center rounded-md p-1.5 text-muted hover:bg-white/[0.04] hover:text-ink">
            {collapsed ? <ChevronsRight className="size-4" /> : <ChevronsLeft className="size-4" />}
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="flex min-h-screen">
      <aside className={`sticky top-0 hidden h-screen shrink-0 flex-col border-r border-line bg-sidebar transition-[width] duration-150 lg:flex ${collapsed ? "w-[68px]" : "w-[232px]"}`}>
        {brand(false)}{nav(false)}{footer(false)}
      </aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
          <div className="absolute inset-0 bg-black/60" onClick={() => setMobileOpen(false)} />
          <aside className="absolute inset-y-0 left-0 flex w-[260px] max-w-[85vw] flex-col border-r border-line bg-sidebar">
            <button onClick={() => setMobileOpen(false)} aria-label="Close navigation" className="absolute right-2 top-3 rounded-md p-1.5 text-muted hover:text-ink"><X className="size-5" /></button>
            {brand(true)}{nav(true)}{footer(true)}
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar onMenu={() => setMobileOpen(true)} lastSync={lastSync} ctx={ctx} health={syncHealth} />
        <main id="main" className="min-w-0 flex-1 px-4 py-5 sm:px-6 lg:px-8">
          <div className="mx-auto w-full max-w-[1600px]">{children}</div>
        </main>
      </div>
    </div>
  );
}

function TopBar({ onMenu, lastSync, ctx: saved, health }: { onMenu: () => void; lastSync: string | null; ctx: Props["ctx"]; health: Props["syncHealth"] }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  // URL parameters win over the saved (cookie) context, mirroring lib/context.ts on the server.
  const ctx = useMemo(() => ({
    range: sp.get("range") ?? saved.range, platform: sp.get("platform") ?? saved.platform,
    compare: sp.get("compare") ? sp.get("compare") !== "0" : saved.compare, from: sp.get("from") ?? saved.from, to: sp.get("to") ?? saved.to,
  }), [sp, saved]);
  const [range, setRange] = useState(ctx.range);
  const [from, setFrom] = useState(ctx.from ?? "");
  const [to, setTo] = useState(ctx.to ?? "");
  useEffect(() => { setRange(ctx.range); setFrom(ctx.from ?? ""); setTo(ctx.to ?? ""); }, [ctx.range, ctx.from, ctx.to]);

  const apply = useCallback((patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams(sp.toString());
    const next = { range: ctx.range, platform: ctx.platform ?? undefined, compare: ctx.compare ? undefined : "0", from: ctx.from, to: ctx.to, ...patch };
    for (const k of ["range", "platform", "compare", "from", "to"] as const) {
      const v = next[k];
      if (v) p.set(k, v); else p.delete(k);
    }
    if (next.range !== "custom") { p.delete("from"); p.delete("to"); }
    p.delete("page");
    const saved = { range: next.range, platform: next.platform, compare: next.compare, from: next.range === "custom" ? next.from : undefined, to: next.range === "custom" ? next.to : undefined };
    document.cookie = `saif_ctx=${encodeURIComponent(JSON.stringify(saved))}; path=/; max-age=31536000; samesite=lax`;
    router.push(`${pathname}?${p.toString()}`, { scroll: false });
  }, [sp, ctx, pathname, router]);

  const selectCls = "h-8 rounded-lg border border-line bg-card px-2 text-xs text-ink outline-none hover:border-line-2 focus-visible:border-accent";
  const syncAge = lastSync ? (Date.now() - new Date(lastSync).getTime()) / 3_600_000 : null;

  return (
    <header className="sticky top-0 z-40 border-b border-line bg-bg/85 backdrop-blur supports-[backdrop-filter]:bg-bg/70">
      <div className="mx-auto flex h-14 w-full max-w-[1664px] items-center gap-2 px-4 sm:px-6 lg:px-8">
        <button onClick={onMenu} className="rounded-md p-1.5 text-muted hover:text-ink lg:hidden" aria-label="Open navigation"><Menu className="size-5" /></button>
        <GlobalSearch />
        <div className="ml-auto flex items-center gap-2">
          <label className="sr-only" htmlFor="g-platform">Platform</label>
          <select id="g-platform" className={`${selectCls} hidden sm:block`} value={ctx.platform ?? ""} onChange={(e) => apply({ platform: e.target.value || undefined })}>
            <option value="">All platforms</option><option value="instagram">Instagram</option><option value="tiktok">TikTok</option><option value="youtube">YouTube</option>
          </select>
          <label className="sr-only" htmlFor="g-range">Date range</label>
          <select id="g-range" className={selectCls} value={range} onChange={(e) => { setRange(e.target.value); if (e.target.value !== "custom") apply({ range: e.target.value }); }}>
            {RANGES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          {range === "custom" && (
            <form className="hidden items-center gap-1 md:flex" onSubmit={(e) => { e.preventDefault(); if (from && to) apply({ range: "custom", from, to }); }}>
              <input type="date" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} className={selectCls} required />
              <span className="text-faint">–</span>
              <input type="date" aria-label="To" value={to} min={from} onChange={(e) => setTo(e.target.value)} className={selectCls} required />
              <button className="h-8 rounded-lg bg-accent px-2.5 text-xs font-medium text-white hover:bg-accent-hover">Apply</button>
            </form>
          )}
          <label className="hidden h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-card px-2 text-xs text-muted xl:flex" title="Compare against the previous period of the same length">
            <input type="checkbox" checked={ctx.compare} onChange={(e) => apply({ compare: e.target.checked ? undefined : "0" })} className="accent-[#dc2626]" />
            vs previous
          </label>
          <Link href="/integrations" className="hidden items-center gap-1.5 whitespace-nowrap rounded-md px-1 text-2xs text-muted hover:text-ink md:flex"
            title={`${lastSync ? `Last successful data collection: ${new Date(lastSync).toLocaleString()}` : "No successful sync yet"}${health && health !== "success" ? ` · at least one collection job is ${health}` : ""}`}>
            <span className={`size-1.5 rounded-full ${health === "failed" ? "bg-bad" : health === "partial" || health === "stale" ? "bg-warn" : syncAge === null ? "bg-faint" : syncAge < 3 ? "bg-good" : "bg-warn"}`} aria-hidden />
            Synced {agoText(lastSync)}{health === "failed" ? " · a job failed" : health === "partial" ? " · partial" : health === "stale" ? " · stale" : ""}
          </Link>
        </div>
      </div>
      {range === "custom" && (
        <form className="flex items-center gap-1 border-t border-line px-4 py-2 md:hidden" onSubmit={(e) => { e.preventDefault(); if (from && to) apply({ range: "custom", from, to }); }}>
          <input type="date" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} className={`${selectCls} min-w-0 flex-1`} required />
          <span className="text-faint">–</span>
          <input type="date" aria-label="To" value={to} min={from} onChange={(e) => setTo(e.target.value)} className={`${selectCls} min-w-0 flex-1`} required />
          <button className="h-8 rounded-lg bg-accent px-2.5 text-xs font-medium text-white">Apply</button>
        </form>
      )}
    </header>
  );
}

interface Hit { kind: "page" | "post"; href: string; label: string; sub?: string; platform?: string; thumb?: string | null }

function GlobalSearch() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLSelectElement))) {
        e.preventDefault(); input.current?.focus();
      }
    };
    const onClick = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("keydown", onKey); window.addEventListener("mousedown", onClick);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("mousedown", onClick); };
  }, []);
  useEffect(() => {
    const term = q.trim();
    if (!term) { setHits([]); return; }
    const ctl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const r = await fetch(`/api/search?q=${encodeURIComponent(term)}`, { signal: ctl.signal });
        if (r.ok) { setHits((await r.json()).hits); setSel(0); setOpen(true); }
      } catch { /* aborted */ }
    }, 200);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [q]);
  const go = (h?: Hit) => {
    setOpen(false);
    if (h) router.push(h.href);
    else if (q.trim()) router.push(`/content?q=${encodeURIComponent(q.trim())}`);
  };
  return (
    <div ref={box} className="relative min-w-0 max-w-md flex-1">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
      <input ref={input} type="search" value={q} placeholder="Search posts, captions, pages…" aria-label="Global search" role="combobox" aria-expanded={open} aria-controls="search-results"
        onChange={(e) => setQ(e.target.value)} onFocus={() => hits.length && setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(s + 1, hits.length)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
          else if (e.key === "Enter") { e.preventDefault(); go(sel < hits.length ? hits[sel] : undefined); }
          else if (e.key === "Escape") setOpen(false);
        }}
        className="h-8 w-full rounded-lg border border-line bg-card pl-8 pr-10 text-xs text-ink placeholder:text-faint outline-none hover:border-line-2 focus:border-accent" />
      <kbd className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-line px-1 text-[10px] text-faint sm:block">⌘K</kbd>
      {open && q.trim() && (
        <div id="search-results" role="listbox" className="absolute left-0 right-0 top-full z-50 mt-1 max-h-[70vh] overflow-y-auto rounded-xl border border-line-2 bg-sidebar p-1 shadow-2xl scroll-area">
          {hits.map((h, i) => (
            <button key={h.href} role="option" aria-selected={i === sel} onMouseEnter={() => setSel(i)} onClick={() => go(h)}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left ${i === sel ? "bg-white/[0.06]" : ""}`}>
              {h.kind === "post" ? <PlatformIcon platform={h.platform ?? ""} className="size-3.5" /> : <Layers className="size-3.5 text-faint" />}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs text-ink">{h.label}</span>
                {h.sub && <span className="block truncate text-2xs text-faint">{h.sub}</span>}
              </span>
            </button>
          ))}
          <button role="option" aria-selected={sel === hits.length} onMouseEnter={() => setSel(hits.length)} onClick={() => go()}
            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-muted ${sel === hits.length ? "bg-white/[0.06]" : ""}`}>
            <Search className="size-3.5" /> Search all content for “{q.trim()}”
          </button>
        </div>
      )}
    </div>
  );
}
