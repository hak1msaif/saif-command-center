"use client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, useTransition } from "react";
import { ArrowDown, ArrowUp, Columns3, Download, ExternalLink, GitCompare, LayoutGrid, List, Rows3, Search, X } from "lucide-react";
import { Thumb } from "../../../components/thumb";
import { PlatformIcon } from "../../../components/platform";

export interface LibItem {
  id: string; platform: string; handle: string; mediaKind: string; isTrialReel: boolean; reelClass?: string | null; caption: string | null; title: string | null; permalink: string | null;
  publishedAt: string | null; thumbnailUrl: string | null; durationMs: number | null; pillar: string | null; masterCode: string | null;
  values: Partial<Record<string, number | null>>; engagementRate: number | null; viewsPerDay: number | null; ageHours: number | null;
  viewsQuality: string | null; viewsObservedAt: string | null; viewsSource: string | null; observations: number; thumbnailExpiresAt: null;
}

interface Props {
  items: LibItem[]; total: number; page: number; pages: number; view: "grid" | "table" | "list"; kind: string; sort: string; dir: string; q: string;
  pillar: string | null; minViews: number | null; pillars: Array<{ id: string; name: string; posts: number }>; sorts: Array<{ key: string; label: string }>;
  platform: string | null; platforms: string[]; prevHref: string | null; nextHref: string | null; exportHref: string; offset: number;
}

const COLS: Array<{ key: string; label: string; unit?: "ms" | "pct" | "rate"; def: boolean; sort?: string }> = [
  { key: "views", label: "Views", def: true, sort: "views" }, { key: "reach", label: "Reach", def: true, sort: "reach" },
  { key: "interactions", label: "Engagements", def: true, sort: "interactions" }, { key: "engagementRate", label: "Eng. rate", unit: "pct", def: true, sort: "engagementRate" },
  { key: "likes", label: "Likes", def: false, sort: "likes" }, { key: "comments", label: "Comments", def: false, sort: "comments" },
  { key: "shares", label: "Shares", def: true, sort: "shares" }, { key: "saves", label: "Saves", def: true, sort: "saves" },
  { key: "avgWatchMs", label: "Avg watch", unit: "ms", def: true, sort: "avgWatchMs" }, { key: "watchTotalMs", label: "Watch time", unit: "ms", def: false, sort: "watchTotalMs" },
  { key: "skipRate", label: "Skip rate", unit: "pct", def: false, sort: "skipRate" }, { key: "viewsPerDay", label: "Views/day", unit: "rate", def: false, sort: "viewsPerDay" },
  { key: "follows", label: "Follows", def: false }, { key: "profileVisits", label: "Profile visits", def: false },
];

const num = (n: number | null | undefined) => n === null || n === undefined ? null : new Intl.NumberFormat("en-US", { notation: Math.abs(n) >= 100_000 ? "compact" : "standard", maximumFractionDigits: Math.abs(n) >= 100_000 ? 1 : 0 }).format(n);
const dur = (ms: number) => { const s = ms / 1000; return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`; };
const date = (d: string | null) => d ? new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—";
const age = (h: number | null) => h === null ? "" : h < 48 ? `${Math.round(h)} h` : h < 24 * 60 ? `${Math.round(h / 24)} d` : h < 24 * 730 ? `${Math.round(h / 24 / 30.4)} mo` : `${(h / 24 / 365).toFixed(1)} y`;
const caption = (i: LibItem) => (i.title || i.caption || "(no caption)").replace(/\s+/g, " ").trim();

function cell(i: LibItem, c: (typeof COLS)[number]) {
  const v = c.key === "engagementRate" ? i.engagementRate : c.key === "viewsPerDay" ? i.viewsPerDay : i.values[c.key];
  if (v === null || v === undefined) return <span className="text-faint" title="Not provided for this post type/platform, or not observed yet">—</span>;
  if (c.unit === "ms") return dur(v);
  if (c.unit === "pct") return `${v.toFixed(1)}%`;
  return num(v);
}

export function LibraryClient(p: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [pending, start] = useTransition();
  const [q, setQ] = useState(p.q);
  const [sel, setSel] = useState<string[]>([]);
  const [cols, setCols] = useState<string[]>(() => COLS.filter((c) => c.def).map((c) => c.key));
  const [colMenu, setColMenu] = useState(false);
  useEffect(() => {
    try { const s = JSON.parse(localStorage.getItem("saif_lib_cols") ?? "null"); if (Array.isArray(s)) setCols(s); } catch { /* ignore */ }
  }, []);
  const saveCols = (c: string[]) => { setCols(c); localStorage.setItem("saif_lib_cols", JSON.stringify(c)); };

  const push = (patch: Record<string, string | null | undefined>) => {
    const n = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) { if (v) n.set(k, v); else n.delete(k); }
    if (!("page" in patch)) n.delete("page");
    start(() => router.push(`${pathname}?${n.toString()}`, { scroll: false }));
  };
  useEffect(() => {
    if (q === p.q) return;
    const t = setTimeout(() => push({ q: q.trim() || null }), 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 4 ? s : [...s, id]));
  const visibleCols = useMemo(() => COLS.filter((c) => cols.includes(c.key)), [cols]);
  const sortBy = (key: string) => push({ sort: key === "published" ? null : key, dir: p.sort === key && p.dir === "desc" ? "asc" : null });
  const ctl = "h-8 rounded-lg border border-line bg-card px-2 text-xs text-ink outline-none hover:border-line-2 focus-visible:border-accent";
  const exportUrl = sel.length ? `${p.exportHref}${p.exportHref.includes("?") ? "&" : "?"}ids=${sel.join(",")}` : p.exportHref;

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-card p-2">
        <div className="relative min-w-[180px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" aria-hidden />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search captions, titles, IDs…" aria-label="Search content" type="search"
            className={`${ctl} w-full pl-8`} />
        </div>
        <select aria-label="Platform" className={ctl} value={p.platform ?? ""} onChange={(e) => push({ platform: e.target.value || null })}>
          <option value="">All platforms</option>
          {p.platforms.map((x) => <option key={x} value={x}>{x === "tiktok" ? "TikTok" : x === "youtube" ? "YouTube" : "Instagram"}</option>)}
        </select>
        <select aria-label="Type" className={ctl} value={p.kind} onChange={(e) => push({ kind: e.target.value === "all" ? null : e.target.value })}>
          <option value="all">All posts</option><option value="regular">Originals only</option><option value="trial">Trial Reels only</option><option value="unclassified">Unclassified Reels</option>
        </select>
        <select aria-label="Content pillar" className={ctl} value={p.pillar ?? ""} onChange={(e) => push({ pillar: e.target.value || null })} disabled={!p.pillars.length}
          title={p.pillars.length ? "Filter by content pillar" : "No content pillars defined yet"}>
          <option value="">{p.pillars.length ? "All pillars" : "No pillars yet"}</option>
          {p.pillars.map((x) => <option key={x.id} value={x.id}>{x.name} ({x.posts})</option>)}
        </select>
        <select aria-label="Minimum views" className={ctl} value={p.minViews ?? ""} onChange={(e) => push({ min: e.target.value || null })}>
          <option value="">Any views</option><option value="1000">1K+ views</option><option value="10000">10K+ views</option><option value="100000">100K+ views</option><option value="1000000">1M+ views</option>
        </select>
        <div className="flex items-center gap-1">
          <select aria-label="Sort by" className={ctl} value={p.sort} onChange={(e) => push({ sort: e.target.value === "published" ? null : e.target.value })}>
            {p.sorts.map((s) => <option key={s.key} value={s.key}>Sort: {s.label}</option>)}
          </select>
          <button className={`${ctl} px-2`} onClick={() => push({ dir: p.dir === "desc" ? "asc" : null })} aria-label={p.dir === "desc" ? "Descending; switch to ascending" : "Ascending; switch to descending"} title="Sort direction">
            {p.dir === "desc" ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />}
          </button>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <div role="group" aria-label="View mode" className="flex rounded-lg border border-line bg-sidebar p-0.5">
            {([["grid", LayoutGrid, "Thumbnail gallery"], ["table", Rows3, "Analytics table"], ["list", List, "Compact list"]] as const).map(([k, Icon, label]) => (
              <button key={k} onClick={() => push({ view: k === "grid" ? null : k })} aria-pressed={p.view === k} title={label} aria-label={label}
                className={`rounded-md p-1.5 ${p.view === k ? "bg-card-2 text-ink ring-1 ring-line-2" : "text-muted hover:text-ink"}`}><Icon className="size-3.5" /></button>
            ))}
          </div>
          {p.view === "table" && (
            <div className="relative">
              <button className={`${ctl} flex items-center gap-1`} onClick={() => setColMenu((o) => !o)} aria-expanded={colMenu}><Columns3 className="size-3.5" /> Columns</button>
              {colMenu && (
                <div className="absolute right-0 top-full z-30 mt-1 w-48 rounded-lg border border-line-2 bg-sidebar p-1.5 shadow-xl">
                  {COLS.map((c) => (
                    <label key={c.key} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs hover:bg-white/5">
                      <input type="checkbox" className="accent-[#dc2626]" checked={cols.includes(c.key)} onChange={() => saveCols(cols.includes(c.key) ? cols.filter((x) => x !== c.key) : [...cols, c.key])} />
                      {c.label}
                    </label>
                  ))}
                  <button className="mt-1 w-full rounded px-2 py-1 text-left text-2xs text-muted hover:text-ink" onClick={() => saveCols(COLS.filter((c) => c.def).map((c) => c.key))}>Reset to default</button>
                </div>
              )}
            </div>
          )}
          <a href={exportUrl} className={`${ctl} flex items-center gap-1`} title={sel.length ? `Export ${sel.length} selected as CSV` : "Export all matching rows as CSV"}><Download className="size-3.5" /> CSV</a>
        </div>
      </div>

      {/* Selection bar */}
      {sel.length > 0 && (
        <div className="sticky top-16 z-20 flex flex-wrap items-center gap-2 rounded-xl border border-accent/40 bg-sidebar/95 px-3 py-2 text-xs backdrop-blur">
          <span className="font-medium">{sel.length} selected</span><span className="text-faint">(up to 4)</span>
          <Link href={`/compare?ids=${sel.join(",")}`} aria-disabled={sel.length < 2}
            className={`ml-auto inline-flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium ${sel.length < 2 ? "pointer-events-none bg-white/5 text-faint" : "bg-accent text-white hover:bg-accent-hover"}`}>
            <GitCompare className="size-3.5" /> Compare {sel.length >= 2 ? sel.length : ""}
          </Link>
          <button onClick={() => setSel([])} className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-muted hover:text-ink"><X className="size-3.5" /> Clear</button>
        </div>
      )}

      <div className={pending ? "opacity-60 transition-opacity" : "transition-opacity"} aria-busy={pending}>
        {p.items.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-6 py-16 text-center">
            <p className="text-sm font-medium">No publications match these filters</p>
            <p className="mt-1 text-xs text-muted">Try a wider date range from the top bar, or clear the search.</p>
          </div>
        ) : p.view === "grid" ? (
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 2xl:grid-cols-7">
            {p.items.map((i) => {
              const on = sel.includes(i.id);
              return (
                <li key={i.id} className={`group relative min-w-0 overflow-hidden rounded-xl border bg-card ${on ? "border-accent ring-1 ring-accent" : "border-line hover:border-line-2"}`}>
                  <Link href={`/content/${i.id}`} className="block" aria-label={caption(i).slice(0, 80)}>
                    <Thumb id={i.id} src={i.thumbnailUrl} platform={i.platform} className="rounded-none ring-0" ratio="4/5" />
                  </Link>
                  <label className={`absolute left-2 top-2 flex size-6 cursor-pointer items-center justify-center rounded-md bg-black/60 backdrop-blur ${on ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}`} title="Select to compare">
                    <input type="checkbox" checked={on} onChange={() => toggle(i.id)} className="accent-[#dc2626]" aria-label="Select for comparison" />
                  </label>
                  <div className="pointer-events-none absolute right-2 top-2 flex gap-1">
                    {i.isTrialReel && <span className="rounded bg-accent px-1.5 text-[10px] font-semibold uppercase text-white">{i.reelClass === "graduated_trial" ? "Graduated" : "Trial"}</span>}
                    {i.reelClass === "unclassified" && <span className="rounded bg-black/70 px-1.5 text-[10px] font-semibold uppercase text-white/70" title="Not classified as original or Trial Reel yet">Unclassified</span>}
                    {i.durationMs ? <span className="rounded bg-black/70 px-1 text-[10px] text-white">{dur(i.durationMs)}</span> : null}
                  </div>
                  <div className="p-2.5">
                    <div className="flex items-center gap-1.5 text-2xs text-faint">
                      <PlatformIcon platform={i.platform} className="size-3" /><span className="truncate">{date(i.publishedAt)}</span>
                      {i.permalink && <a href={i.permalink} target="_blank" rel="noopener noreferrer nofollow" className="ml-auto text-faint hover:text-ink" aria-label="Open original" title="Open original"><ExternalLink className="size-3" /></a>}
                    </div>
                    <Link href={`/content/${i.id}`} className="mt-1 line-clamp-2 min-h-8 text-xs leading-4 hover:underline">{caption(i)}</Link>
                    <dl className="mt-2 grid grid-cols-3 gap-1 text-2xs">
                      <div className="min-w-0"><dt className="text-faint">Views</dt><dd className="num truncate font-semibold text-ink">{num(i.values.views) ?? "—"}</dd></div>
                      <div className="min-w-0"><dt className="text-faint">Reach</dt><dd className="num truncate font-semibold text-ink">{num(i.values.reach) ?? "—"}</dd></div>
                      <div className="min-w-0"><dt className="text-faint">Eng.</dt><dd className="num truncate font-semibold text-ink">{i.engagementRate === null ? "—" : `${i.engagementRate.toFixed(1)}%`}</dd></div>
                    </dl>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : p.view === "table" ? (
          <div className="max-h-[calc(100vh-220px)] overflow-auto rounded-xl border border-line scroll-area">
            <table className="data-table min-w-[900px]">
              <thead>
                <tr>
                  <th className="w-8"><span className="sr-only">Select</span></th>
                  <th><SortHead k="published" label="Published" p={p} onSort={sortBy} /></th>
                  <th className="min-w-[260px]">Post</th>
                  {visibleCols.map((c) => <th key={c.key} className="r">{c.sort ? <SortHead k={c.sort} label={c.label} p={p} onSort={sortBy} right /> : c.label}</th>)}
                  <th><span className="sr-only">Link</span></th>
                </tr>
              </thead>
              <tbody>
                {p.items.map((i) => (
                  <tr key={i.id} className={sel.includes(i.id) ? "[&>td]:bg-accent/5" : ""}>
                    <td><input type="checkbox" className="accent-[#dc2626]" checked={sel.includes(i.id)} onChange={() => toggle(i.id)} aria-label="Select for comparison" /></td>
                    <td className="whitespace-nowrap text-muted"><span className="num">{date(i.publishedAt)}</span><span className="block text-2xs text-faint">{age(i.ageHours)} old</span></td>
                    <td>
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Link href={`/content/${i.id}`} className="w-8 shrink-0"><Thumb id={i.id} src={i.thumbnailUrl} platform={i.platform} /></Link>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-2xs text-faint">
                            <PlatformIcon platform={i.platform} className="size-3" /> {i.mediaKind}
                            {i.isTrialReel && <span className="rounded bg-accent/20 px-1 text-[10px] font-semibold uppercase text-red-300">Trial</span>}
                            {i.viewsQuality === "provisional" && <span className="text-warn" title="Under 48 h old; numbers still settling">provisional</span>}
                          </div>
                          <Link href={`/content/${i.id}`} className="line-clamp-1 max-w-[420px] text-xs hover:underline">{caption(i)}</Link>
                        </div>
                      </div>
                    </td>
                    {visibleCols.map((c) => <td key={c.key} className="r">{cell(i, c)}</td>)}
                    <td>{i.permalink && <a href={i.permalink} target="_blank" rel="noopener noreferrer nofollow" className="text-faint hover:text-ink" aria-label="Open original"><ExternalLink className="size-3.5" /></a>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">
            {p.items.map((i) => (
              <li key={i.id} className="flex min-w-0 items-center gap-3 px-3 py-2 hover:bg-white/[0.02]">
                <input type="checkbox" className="accent-[#dc2626]" checked={sel.includes(i.id)} onChange={() => toggle(i.id)} aria-label="Select for comparison" />
                <PlatformIcon platform={i.platform} className="size-3.5" />
                <span className="num hidden w-24 shrink-0 text-2xs text-faint sm:block">{date(i.publishedAt)}</span>
                <Link href={`/content/${i.id}`} className="min-w-0 flex-1 truncate text-xs hover:underline">{caption(i)}</Link>
                {i.isTrialReel && <span className="hidden rounded bg-accent/20 px-1 text-[10px] font-semibold uppercase text-red-300 sm:inline">Trial</span>}
                <span className="num w-16 shrink-0 text-right text-xs font-semibold">{num(i.values.views) ?? "—"}</span>
                <span className="num hidden w-16 shrink-0 text-right text-xs text-muted md:block">{num(i.values.reach) ?? "—"}</span>
                <span className="num hidden w-14 shrink-0 text-right text-xs text-muted md:block">{i.engagementRate === null ? "—" : `${i.engagementRate.toFixed(1)}%`}</span>
                {i.permalink ? <a href={i.permalink} target="_blank" rel="noopener noreferrer nofollow" className="text-faint hover:text-ink" aria-label="Open original"><ExternalLink className="size-3.5" /></a> : <span className="w-3.5" />}
              </li>
            ))}
          </ul>
        )}
      </div>

      <nav className="flex items-center justify-between text-xs text-muted" aria-label="Pagination">
        <span className="num">{p.total ? `${(p.offset + 1).toLocaleString()}–${(p.offset + p.items.length).toLocaleString()} of ${p.total.toLocaleString()}` : "0 results"}</span>
        <span className="flex items-center gap-2">
          {p.prevHref ? <Link href={p.prevHref} scroll={false} className="rounded-lg border border-line px-2.5 py-1 hover:text-ink">← Previous</Link> : <span className="rounded-lg border border-line px-2.5 py-1 opacity-40">← Previous</span>}
          <span className="num">Page {p.page} of {p.pages}</span>
          {p.nextHref ? <Link href={p.nextHref} scroll={false} className="rounded-lg border border-line px-2.5 py-1 hover:text-ink">Next →</Link> : <span className="rounded-lg border border-line px-2.5 py-1 opacity-40">Next →</span>}
        </span>
      </nav>
    </div>
  );
}

function SortHead({ k, label, p, onSort, right }: { k: string; label: string; p: Props; onSort: (k: string) => void; right?: boolean }) {
  const active = p.sort === k;
  return (
    <button onClick={() => onSort(k)} className={`inline-flex items-center gap-1 ${right ? "flex-row-reverse" : ""} ${active ? "text-ink" : "hover:text-ink"}`} aria-sort={active ? (p.dir === "asc" ? "ascending" : "descending") : undefined}>
      {label}{active && (p.dir === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
    </button>
  );
}
