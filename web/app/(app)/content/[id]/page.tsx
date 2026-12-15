import Link from "next/link";
import { notFound } from "next/navigation";
import { ExternalLink, GitCompare } from "lucide-react";
import { peerStats, videoDetail } from "../../../../lib/data/video";
import { METRICS, METRIC_BY_KEY } from "../../../../lib/data/metrics";
import { PLATFORM_LABEL, SOURCE_LABEL, fmtAge, fmtDate, fmtDuration, fmtInt, fmtNum, fmtPct } from "../../../../lib/format";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, NotAvailable, Notice, PageHeader } from "../../../../components/ui";
import { PlatformIcon } from "../../../../components/platform";
import { History, type HistSeries } from "./History";
import { Preview } from "./Preview";

export const metadata = { title: "Video Intelligence" };

function embedUrl(platform: string, permalink: string | null, mediaId: string): string | null {
  if (platform === "youtube") return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(mediaId)}`;
  if (platform === "tiktok") return /^\d+$/.test(mediaId) ? `https://www.tiktok.com/embed/v2/${mediaId}` : null;
  if (platform === "instagram" && permalink) {
    const m = permalink.match(/^https:\/\/www\.instagram\.com\/(reel|p|tv)\/([A-Za-z0-9_-]+)/);
    return m ? `https://www.instagram.com/${m[1]}/${m[2]}/embed/` : null;
  }
  return null;
}

export default async function VideoPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const d = await videoDetail(id);
  if (!d) notFound();
  const v = d.item;
  const peers = await peerStats(v);
  const views = v.values.views ?? null;
  const per1k = (x: number | null | undefined) => (x !== null && x !== undefined && views ? (x / views) * 1000 : null);
  const ageH = v.publishedAt ? (Date.now() - new Date(v.publishedAt).getTime()) / 3_600_000 : null;
  const pub = v.publishedAt ? new Date(v.publishedAt).getTime() : null;

  // Lifetime (cumulative/ratio) series by canonical metric, from real observations only.
  const lifetime = d.observations.filter((o) => !o.intervalStart && Object.keys(o.breakdown ?? {}).length === 0);
  const hist: HistSeries[] = METRICS.map((m) => {
    const name = m.byPlatform[v.platform];
    return { key: m.key, label: m.label, unit: m.unit, points: name ? lifetime.filter((o) => o.metric === name).map((o) => [new Date(o.observedAt).getTime(), o.value, o.quality] as [number, number, string]) : [] };
  });
  // Daily interval metrics (YouTube Analytics) as their own series.
  const daily = d.observations.filter((o) => o.intervalStart);
  const dailyMetrics = [...new Set(daily.map((o) => o.metric))];
  for (const dm of dailyMetrics) {
    const byDay = new Map<number, [number, number, string]>();
    for (const o of daily.filter((x) => x.metric === dm)) byDay.set(new Date(o.intervalStart!).getTime(), [new Date(o.intervalStart!).getTime(), o.value, o.quality]);
    hist.push({ key: dm, label: `${dm.replace(/^yta_/, "").replace(/([A-Z])/g, " $1").toLowerCase()} (daily)`, unit: dm.includes("Percentage") ? "pct" : "count", points: [...byDay.values()].sort((a, b) => a[0] - b[0]) });
  }
  // Growth velocity between consecutive views observations.
  const vname = METRIC_BY_KEY.views.byPlatform[v.platform];
  const vObs = lifetime.filter((o) => o.metric === vname);
  const velocity = vObs.slice(1).map((o, i) => {
    const prev = vObs[i];
    const h = (new Date(o.observedAt).getTime() - new Date(prev.observedAt).getTime()) / 3_600_000;
    return { at: o.observedAt, from: prev.value, to: o.value, hours: h, perHour: h > 0 ? (o.value - prev.value) / h : null, source: o.source, ageH: pub ? (new Date(o.observedAt).getTime() - pub) / 3_600_000 : null };
  }).reverse();
  const tags = [...new Set((d.fullCaption ?? "").match(/#[\p{L}\p{N}_]+/gu) ?? [])].slice(0, 30);
  const caption = d.fullCaption || v.title || "";
  const vs = (mine: number | null, peer: number | null | undefined, invert = false) => {
    if (mine === null || peer === null || peer === undefined || peer === 0) return null;
    const pct = ((mine - peer) / peer) * 100;
    const good = invert ? pct < 0 : pct > 0;
    return <span className={`num text-2xs ${Math.abs(pct) < 5 ? "text-muted" : good ? "text-good" : "text-bad"}`}>{pct > 0 ? "+" : "−"}{Math.abs(pct).toFixed(0)}% vs peers</span>;
  };

  return (
    <div className="space-y-4">
      <PageHeader crumbs={[{ href: "/content", label: "Content Library" }]}
        title={<span className="flex items-center gap-2"><PlatformIcon platform={v.platform} className="size-5" /> Video intelligence</span>}
        subtitle={`${PLATFORM_LABEL[v.platform]} ${v.mediaKind} · published ${fmtDate(v.publishedAt, true)} · ${fmtAge(ageH)} ago`}
        actions={<>
          <ButtonLink href={`/compare?ids=${v.id}`}><GitCompare className="size-3.5" /> Compare with…</ButtonLink>
          {v.permalink && <ButtonLink href={v.permalink} external variant="primary"><ExternalLink className="size-3.5" /> Open on {PLATFORM_LABEL[v.platform]}</ButtonLink>}
        </>} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-4 xl:col-span-3">
          <Card>
            <div className="mx-auto max-w-[280px]"><Preview embedUrl={embedUrl(v.platform, v.permalink, d.platformMediaId)} thumb={v.thumbnailUrl} platform={v.platform} /></div>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {v.isTrialReel && <Badge tone="accent">Trial Reel</Badge>}
              {v.gridVisible === false && <Badge title="Hidden from the profile grid (as reported by Instagram)">Not on grid</Badge>}
              {v.viewsQuality === "provisional" && <Badge tone="warn">Provisional</Badge>}
              {v.durationMs ? <Badge>{fmtDuration(v.durationMs / 1000)}</Badge> : null}
              {v.masterCode && <Badge tone="info">{v.masterCode}</Badge>}
              {v.pillar && <Badge tone="info">{v.pillar}</Badge>}
            </div>
            <dl className="mt-3 space-y-1.5 text-xs">
              <div className="flex justify-between gap-2"><dt className="text-muted">Published</dt><dd className="num text-right">{fmtDate(v.publishedAt, true)}</dd></div>
              <div className="flex justify-between gap-2"><dt className="text-muted">Age</dt><dd className="num">{fmtAge(ageH)}</dd></div>
              <div className="flex justify-between gap-2"><dt className="text-muted">Account</dt><dd>@{v.handle.replace(/^@/, "")}</dd></div>
              <div className="flex justify-between gap-2"><dt className="text-muted">Platform ID</dt><dd className="truncate font-mono text-2xs text-faint">{d.platformMediaId}</dd></div>
              <div className="flex justify-between gap-2"><dt className="text-muted">Observations</dt><dd className="num">{fmtInt(d.observations.length)}</dd></div>
              <div className="flex justify-between gap-2"><dt className="text-muted">Latest data</dt><dd className="text-right">{v.viewsObservedAt ? `${fmtDate(v.viewsObservedAt, true)}` : "—"}<span className="block text-2xs text-faint">{v.viewsSource ? SOURCE_LABEL[v.viewsSource] : ""}</span></dd></div>
            </dl>
          </Card>
          <Card>
            <CardHeader title="Caption" />
            <p className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-muted scroll-area">{caption || "(no caption)"}</p>
            {tags.length > 0 && <div className="mt-3 flex flex-wrap gap-1">{tags.map((t) => <Link key={t} href={`/content?range=lifetime&q=${encodeURIComponent(t)}`} className="rounded bg-white/5 px-1.5 py-0.5 text-2xs text-muted hover:text-ink">{t}</Link>)}</div>}
          </Card>
        </div>

        <div className="min-w-0 space-y-4 lg:col-span-8 xl:col-span-9">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
            {(["views", "reach", "interactions", "shares", "saves", "avgWatchMs"] as const).map((k) => {
              const m = METRIC_BY_KEY[k];
              const val = v.values[k];
              const has = !!m.byPlatform[v.platform];
              return (
                <div key={k} className="min-w-0 rounded-xl border border-line bg-card p-3">
                  <p className="truncate text-xs text-muted" title={m.help}>{m.label}</p>
                  <p className="num mt-1 truncate text-xl font-semibold">
                    {!has && k !== "interactions" ? <NotAvailable why={`${PLATFORM_LABEL[v.platform]} doesn't provide ${m.label.toLowerCase()}`} />
                      : val === null || val === undefined ? <span className="text-faint" title="Not observed for this post">—</span>
                      : k === "avgWatchMs" ? fmtDuration(val / 1000) : fmtNum(val)}
                  </p>
                  {k === "views" && peers && peers.n > 4 && <p className="num text-2xs text-faint">{peers.viewsPercentile?.toFixed(0)}th percentile of peers</p>}
                  {k === "interactions" && v.engagementRate !== null && <p className="num text-2xs text-faint">{fmtPct(v.engagementRate)} of views</p>}
                  {k === "avgWatchMs" && val && v.durationMs ? <p className="num text-2xs text-faint">{fmtPct((val / v.durationMs) * 100, 0)} of length</p> : null}
                </div>
              );
            })}
          </div>

          <Card>
            <CardHeader title="Metric history" subtitle="Every stored observation for this post. Values are as reported at each sync, not interpolated." />
            <History series={hist} publishedAt={pub} />
          </Card>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Card>
              <CardHeader title="Efficiency" subtitle="Per 1,000 views, compared with peers at a similar age" info="Peers: same platform and same Trial/regular type, whose latest view count was observed at a post age within ±30% of this post's. Comparing at similar ages avoids favouring older posts." />
              <table className="data-table">
                <thead><tr><th>Metric</th><th className="r">This post</th><th className="r">Peer median</th><th className="r"><span className="sr-only">Difference</span></th></tr></thead>
                <tbody>
                  {[
                    { l: "Shares per 1K views", mine: per1k(v.values.shares), peer: peers?.medianSharesPer1k, f: (x: number) => x.toFixed(2) },
                    { l: "Saves per 1K views", mine: per1k(v.values.saves), peer: peers?.medianSavesPer1k, f: (x: number) => x.toFixed(2) },
                    { l: "Follows per 1K views", mine: per1k(v.values.follows), peer: null, f: (x: number) => x.toFixed(2), na: v.platform === "instagram" && v.mediaKind === "reel" ? "Instagram doesn't report follows per Reel" : undefined },
                    { l: "Engagement rate", mine: v.engagementRate, peer: peers?.medianEngRate, f: (x: number) => `${x.toFixed(1)}%` },
                    { l: "Avg watch time", mine: v.values.avgWatchMs ?? null, peer: peers?.medianAvgWatchMs, f: (x: number) => fmtDuration(x / 1000) },
                    { l: "Views", mine: views, peer: peers?.medianViews, f: (x: number) => fmtNum(x) },
                  ].map((r) => (
                    <tr key={r.l}>
                      <td className="text-muted">{r.l}</td>
                      <td className="r">{r.na ? <NotAvailable why={r.na} /> : r.mine === null || r.mine === undefined ? "—" : r.f(r.mine)}</td>
                      <td className="r text-muted">{r.peer === null || r.peer === undefined ? "—" : r.f(r.peer)}</td>
                      <td className="r">{vs(r.mine ?? null, r.peer)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-2xs text-faint">{peers ? `${fmtInt(peers.n)} peers observed at ${fmtAge(peers.ageFrom)}–${fmtAge(peers.ageTo)} old.` : "No peer comparison: this post has no views observation yet."}</p>
            </Card>
            <Card>
              <CardHeader title="Growth velocity" subtitle="Views gained between consecutive observations" />
              {velocity.length === 0 ? (
                <EmptyState compact title="Only one observation so far">Velocity needs two or more view observations. The hourly Instagram sync tracks the 50 newest posts; older posts are refreshed daily.</EmptyState>
              ) : (
                <div className="max-h-72 overflow-auto scroll-area">
                  <table className="data-table">
                    <thead><tr><th>Observed</th><th className="r">Post age</th><th className="r">Views</th><th className="r">Gain</th><th className="r">Per hour</th></tr></thead>
                    <tbody>
                      {velocity.slice(0, 50).map((r) => (
                        <tr key={String(r.at)}>
                          <td className="whitespace-nowrap text-muted">{fmtDate(r.at, true)}</td>
                          <td className="r text-muted">{fmtAge(r.ageH)}</td>
                          <td className="r">{fmtInt(r.to)}</td>
                          <td className={`r ${r.to - r.from < 0 ? "text-warn" : ""}`} title={r.to - r.from < 0 ? "Counter decreased: flagged for data quality review" : undefined}>{r.to - r.from >= 0 ? "+" : ""}{fmtInt(r.to - r.from)}</td>
                          <td className="r">{r.perHour === null ? "—" : fmtNum(r.perHour)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card>
              <CardHeader title="Related on other platforms" />
              {d.related.length ? (
                <ul className="space-y-2">{d.related.map((r) => (
                  <li key={r.id} className="flex items-center gap-2 text-xs"><PlatformIcon platform={r.platform} className="size-3.5" /><Link href={`/content/${r.id}`} className="truncate hover:underline">{r.title || r.caption || "(no caption)"}</Link></li>
                ))}</ul>
              ) : <EmptyState compact title="Not linked yet">Posts are linked when they share a master content record (SAIF-xxxxxx). Historical imports start unlinked; nothing is matched by guesswork.</EmptyState>}
            </Card>
            <Card>
              <CardHeader title="Associated Trial Reels" />
              {d.variations.length ? (
                <ul className="space-y-1.5 text-xs">{d.variations.map((x) => (
                  <li key={`${x.experiment}-${x.code}`} className="flex items-center justify-between gap-2">
                    <span>{x.experiment} · {x.code} <span className="text-faint">({x.variable})</span></span><Badge>{x.status}</Badge>
                  </li>
                ))}</ul>
              ) : <EmptyState compact title="No experiment linked">{v.isTrialReel ? "This historical Trial Reel stays ungrouped until its original is identified." : "Group Trial Reel variants with their original in the Trial Reel Laboratory."}</EmptyState>}
            </Card>
            <Card>
              <CardHeader title="Creative notes and tags" />
              {d.concept || d.hooks.length ? (
                <div className="space-y-2 text-xs text-muted">
                  {d.concept && <p>{d.concept}</p>}
                  {d.hooks.map((h) => <p key={h.label}><span className="font-medium text-ink">Hook {h.label}:</span> {h.spoken ?? h.onScreen}</p>)}
                </div>
              ) : <EmptyState compact title="No creative notes">Notes, hooks and pillars come from the linked master content record. Hashtags from the caption are shown on the left.</EmptyState>}
            </Card>
          </div>
          {v.platform === "instagram" && v.mediaKind === "reel" && <Notice tone="neutral">Instagram doesn&apos;t provide a retention curve, follows or profile visits per Reel. Average watch time and skip rate are the available retention indicators.</Notice>}
        </div>
      </div>
    </div>
  );
}
