import Link from "next/link";
import { ExternalLink, Plus, X } from "lucide-react";
import { db } from "../../../lib/db";
import { contentLibrary, type ContentItem } from "../../../lib/data/content";
import { METRIC_BY_KEY, type MetricKey } from "../../../lib/data/metrics";
import { PLATFORM_LABEL, fmtAge, fmtDate, fmtDuration, fmtInt, fmtNum, fmtPct } from "../../../lib/format";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, Notice, PageHeader } from "../../../components/ui";
import { Thumb } from "../../../components/thumb";
import { PlatformIcon } from "../../../components/platform";
import { Chart, PALETTE } from "../../../components/charts/Chart";

export const metadata = { title: "Compare Videos" };
type SP = Promise<Record<string, string | string[] | undefined>>;

const KEYS: MetricKey[] = ["views", "reach", "interactions", "shares", "saves", "avgWatchMs", "skipRate", "follows"];

interface Obs { pid: string; metric: string; value: number; ageH: number }

export default async function ComparePage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const raw = Array.isArray(sp.ids) ? sp.ids.join(",") : sp.ids ?? "";
  const ids = [...new Set(raw.split(",").filter((x) => /^[0-9a-f-]{36}$/.test(x)))].slice(0, 4);
  const { items: found } = ids.length ? await contentLibrary({ ids, limit: 4 }) : { items: [] as ContentItem[] };
  const items = ids.map((id) => found.find((f) => f.id === id)).filter((x): x is ContentItem => !!x);
  const q = typeof sp.q === "string" ? sp.q.slice(0, 80) : "";
  const pick = items.length < 4 ? await contentLibrary({ q, sort: q ? "views" : "published", limit: 12, kind: "all" }) : null;
  const withIds = (next: string[]) => `/compare?ids=${next.join(",")}`;

  // All lifetime observations of the selected posts, keyed by hours since publish.
  const obs: Obs[] = items.length
    ? (await db().query(
      `SELECT o.publication_id AS pid, o.metric_name AS metric, o.value::float8 AS value, (extract(epoch FROM o.observed_at - p.published_at) / 3600)::float8 AS "ageH"
       FROM metric_observations o JOIN publications p ON p.id = o.publication_id
       WHERE o.publication_id = ANY($1::uuid[]) AND o.interval_start IS NULL AND o.breakdown = '{}'::jsonb AND o.quality <> 'rejected'
         AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)
       ORDER BY o.observed_at`, [items.map((i) => i.id)],
    )).rows : [];
  const metricName = (i: ContentItem, k: MetricKey) => METRIC_BY_KEY[k].byPlatform[i.platform as "instagram"];
  const series = (i: ContentItem, k: MetricKey) => obs.filter((o) => o.pid === i.id && o.metric === metricName(i, k));
  // Equal-age point: the youngest post's latest observed age. For every post, take its last observation at or before that age.
  const latestAge = (i: ContentItem) => Math.max(0, ...series(i, "views").map((o) => o.ageH));
  const commonAge = items.length >= 2 ? Math.min(...items.map(latestAge)) : null;
  const atAge = (i: ContentItem, k: MetricKey): { v: number; age: number } | null => {
    if (commonAge === null) return null;
    const s = series(i, k).filter((o) => o.ageH <= commonAge * 1.05 + 0.5);
    const last = s.at(-1);
    return last ? { v: last.value, age: last.ageH } : null;
  };
  const leaderAtAge = commonAge !== null ? items.map((i) => ({ i, v: atAge(i, "views") })).filter((x) => x.v && Math.abs(x.v.age - commonAge) <= Math.max(2, commonAge * 0.15)) : [];
  const fairCount = leaderAtAge.length;

  return (
    <div className="space-y-4">
      <PageHeader title="Compare Videos" subtitle="Select two to four posts. Comparisons use values at equal time since publication wherever observations allow." />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {items.map((i, n) => (
          <Card key={i.id} className="relative">
            <Link href={withIds(ids.filter((x) => x !== i.id))} className="absolute right-2 top-2 z-10 rounded-md bg-black/60 p-1 text-muted hover:text-ink" aria-label="Remove from comparison"><X className="size-3.5" /></Link>
            <div className="flex gap-3">
              <Link href={`/content/${i.id}`} className="w-16 shrink-0"><Thumb src={i.thumbnailUrl} platform={i.platform} /></Link>
              <div className="min-w-0">
                <span className="mb-1 inline-block size-2.5 rounded-full" style={{ background: PALETTE[n] }} aria-hidden />
                <p className="flex items-center gap-1 text-2xs text-faint"><PlatformIcon platform={i.platform} className="size-3" /> {fmtDate(i.publishedAt)}</p>
                <p className="mt-1 line-clamp-3 text-xs">{(i.title || i.caption || "(no caption)").replace(/\s+/g, " ")}</p>
                <div className="mt-1 flex flex-wrap gap-1">{i.isTrialReel && <Badge tone="accent">Trial</Badge>}<Badge>{fmtAge(i.ageHours)} old</Badge></div>
              </div>
            </div>
          </Card>
        ))}
        {items.length < 4 && (
          <Card className="flex flex-col items-center justify-center border-dashed text-center">
            <Plus className="size-5 text-faint" />
            <p className="mt-1 text-xs text-muted">{items.length < 2 ? `Add ${2 - items.length} more to compare` : "Add another (max 4)"}</p>
          </Card>
        )}
      </div>

      {items.length >= 2 && (
        <>
          {commonAge !== null && (
            <Notice tone={fairCount === items.length ? "info" : "warn"}>
              Equal-age point: <b className="num">{fmtAge(commonAge)}</b> after publishing (the youngest post&apos;s latest observation).{" "}
              {fairCount === items.length
                ? "Every selected post has an observation near that age, so the “At equal age” columns are directly comparable."
                : `${items.length - fairCount} post(s) have no observation near that age (older posts were first observed later), so they show “no observation at this age” instead of their lifetime totals. Lifetime values are listed separately and are not a fair head-to-head.`}
            </Notice>
          )}
          <Card pad={false}>
            <div className="overflow-x-auto scroll-area">
              <table className="data-table min-w-[720px]">
                <thead>
                  <tr><th className="w-48">Metric</th>{items.map((i, n) => <th key={i.id} className="r"><span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ background: PALETTE[n] }} />Post {n + 1}</span></th>)}</tr>
                </thead>
                <tbody>
                  <tr><td className="text-muted">Opening hook (caption first line)</td>{items.map((i) => <td key={i.id} className="max-w-[220px] text-right text-xs"><span className="line-clamp-2">{(i.title || i.caption || "—").split("\n")[0]}</span></td>)}</tr>
                  <tr><td className="text-muted">Platform</td>{items.map((i) => <td key={i.id} className="r">{PLATFORM_LABEL[i.platform]}{i.isTrialReel ? " · Trial" : ""}</td>)}</tr>
                  <tr><td className="text-muted">Duration</td>{items.map((i) => <td key={i.id} className="r">{i.durationMs ? fmtDuration(i.durationMs / 1000) : <span className="text-faint" title="Not provided by the import/API for this post">—</span>}</td>)}</tr>
                  <tr><td className="text-muted">Publication age</td>{items.map((i) => <td key={i.id} className="r">{fmtAge(i.ageHours)}</td>)}</tr>
                  {commonAge !== null && (["views", "reach", "shares", "saves"] as MetricKey[]).map((k) => {
                    const vals = items.map((i) => atAge(i, k));
                    const fair = vals.map((x) => (x && Math.abs(x.age - commonAge) <= Math.max(2, commonAge * 0.15) ? x.v : null));
                    const best = Math.max(...fair.filter((x): x is number => x !== null));
                    return (
                      <tr key={`age-${k}`}>
                        <td className="text-muted">{METRIC_BY_KEY[k].label} <span className="text-faint">at {fmtAge(commonAge)}</span></td>
                        {items.map((i, n) => (
                          <td key={i.id} className={`r ${fair[n] !== null && fair[n] === best && fair.filter((x) => x !== null).length > 1 ? "font-semibold text-good" : ""}`}>
                            {!METRIC_BY_KEY[k].byPlatform[i.platform as "instagram"] ? <span className="text-faint">n/a</span> : fair[n] !== null ? fmtInt(fair[n]) : <span className="text-2xs text-faint">no observation at this age</span>}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                  {KEYS.map((k) => (
                    <tr key={k}>
                      <td className="text-muted">{METRIC_BY_KEY[k].label} <span className="text-faint">lifetime</span></td>
                      {items.map((i) => {
                        const v = i.values[k];
                        const has = !!METRIC_BY_KEY[k].byPlatform[i.platform as "instagram"];
                        return <td key={i.id} className="r">{!has ? <span className="text-faint">n/a</span> : v === null || v === undefined ? "—" : k === "avgWatchMs" ? fmtDuration(v / 1000) : k === "skipRate" ? fmtPct(v) : fmtNum(v)}</td>;
                      })}
                    </tr>
                  ))}
                  <tr><td className="text-muted">Engagement rate</td>{items.map((i) => <td key={i.id} className="r">{fmtPct(i.engagementRate)}</td>)}</tr>
                  <tr><td className="text-muted">Shares per 1K views</td>{items.map((i) => <td key={i.id} className="r">{i.values.shares && i.values.views ? ((i.values.shares / i.values.views) * 1000).toFixed(2) : "—"}</td>)}</tr>
                  <tr><td className="text-muted">Saves per 1K views</td>{items.map((i) => <td key={i.id} className="r">{i.values.saves && i.values.views ? ((i.values.saves / i.values.views) * 1000).toFixed(2) : "—"}</td>)}</tr>
                  <tr><td className="text-muted">Original</td>{items.map((i) => <td key={i.id} className="r">{i.permalink ? <a href={i.permalink} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 text-muted hover:text-ink">Open <ExternalLink className="size-3" /></a> : "—"}</td>)}</tr>
                </tbody>
              </table>
            </div>
          </Card>
          <Card>
            <CardHeader title="Performance timelines" subtitle="Views by hours since publish, from each post's stored observations. Older posts imported once show a single late point." />
            <Chart x="value" xSuffix=" h" label="Views by hours since publish" legend height={300}
              series={items.map((i, n) => ({ name: `Post ${n + 1}`, color: PALETTE[n], symbols: true, data: series(i, "views").map((o) => [Number(o.ageH.toFixed(2)), o.value] as [number, number]) }))} />
          </Card>
        </>
      )}

      {pick && (
        <Card>
          <CardHeader title="Add a post" action={
            <form className="flex gap-1" action="/compare">
              <input type="hidden" name="ids" value={ids.join(",")} />
              <input name="q" defaultValue={q} placeholder="Search captions…" aria-label="Search posts to add" className="h-8 w-48 rounded-lg border border-line bg-card px-2 text-xs outline-none focus:border-accent" />
              <button className="h-8 rounded-lg border border-line px-2.5 text-xs">Search</button>
            </form>
          } />
          {pick.items.length ? (
            <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2 xl:grid-cols-3">
              {pick.items.filter((i) => !ids.includes(i.id)).map((i) => (
                <li key={i.id}>
                  <Link href={withIds([...ids, i.id])} className="flex items-center gap-2.5 rounded-lg p-1.5 hover:bg-white/[0.03]">
                    <div className="w-8 shrink-0"><Thumb src={i.thumbnailUrl} platform={i.platform} /></div>
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-1 text-2xs text-faint"><PlatformIcon platform={i.platform} className="size-3" />{fmtDate(i.publishedAt)}{i.isTrialReel ? " · Trial" : ""}</p>
                      <p className="truncate text-xs">{(i.title || i.caption || "(no caption)").replace(/\s+/g, " ")}</p>
                    </div>
                    <span className="num text-xs text-muted">{fmtNum(i.values.views)}</span>
                    <Plus className="size-3.5 text-faint" />
                  </Link>
                </li>
              ))}
            </ul>
          ) : <EmptyState compact title="No posts match" />}
          <p className="mt-3 text-2xs text-faint">Tip: select several posts in the <ButtonLink href="/content" variant="ghost" className="!px-1 !py-0">Content Library</ButtonLink> and press Compare.</p>
        </Card>
      )}
    </div>
  );
}
