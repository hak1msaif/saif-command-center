import { notFound } from "next/navigation";
import { ExternalLink } from "lucide-react";
import { db } from "../../../../lib/db";
import { type Platform, PLATFORMS, ctxQuery, getCtx } from "../../../../lib/context";
import { ownedAccounts, accountIntervals, publicationDaily } from "../../../../lib/data/accounts";
import { cohort, weeklyPublishing, accountPeriod } from "../../../../lib/data/overview";
import { contentLibrary } from "../../../../lib/data/content";
import { METRICS } from "../../../../lib/data/metrics";
import { accountConnections, CONN_LABEL, CONN_TONE } from "../../../../lib/data/integrations";
import { PLATFORM_LABEL, ago, fmtDate, fmtDuration, fmtInt, fmtNum, fmtPct } from "../../../../lib/format";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, PageHeader } from "../../../../components/ui";
import { KpiCard } from "../../../../components/kpi";
import { SwitchableChart } from "../../../../components/charts/SwitchableChart";
import { VideoTile } from "../../../../components/video";
import { PlatformIcon } from "../../../../components/platform";
import { Sparkline } from "../../../../components/charts/Sparkline";
import { youtubeRetention } from "../../../../lib/data/retention";

type SP = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ params }: { params: Promise<{ platform: string }> }) {
  const { platform } = await params;
  return { title: PLATFORM_LABEL[platform] ?? "Platform" };
}

async function gauge(accountId: string, metric: string) {
  return (await db().query(
    `SELECT o.value::float8 AS value, o.observed_at AS "observedAt" FROM metric_observations o
     WHERE o.social_account_id = $1 AND o.publication_id IS NULL AND o.metric_name = $2 AND o.breakdown = '{}'::jsonb AND o.quality <> 'rejected'
     ORDER BY o.observed_at DESC LIMIT 1`, [accountId, metric],
  )).rows[0] as { value: number; observedAt: Date } | undefined;
}

/** Metrics each platform API cannot provide at all (shown as unavailable, never as zero). */
const NOT_PROVIDED: Record<Platform, Array<[string, string]>> = {
  instagram: [["Retention curve", "Instagram has no Reels retention curve endpoint; average watch time and skip rate are the indicators."], ["Follows / profile visits per Reel", "Only reported for feed and carousel posts."], ["Account totals older than 30 days", "Instagram caps account-level history at 30 days (follower history 90)."]],
  tiktok: [["Reach", "Not in the TikTok Display API."], ["Watch time / retention", "Requires the TikTok Business (Accounts) API, which needs a Business account."], ["Saves", "Not in the Display API."], ["Follower demographics", "Business API only."]],
  youtube: [["Traffic sources", "Available in YouTube Analytics but not collected by the current connector yet."], ["Thumbnail impressions & CTR", "Not collected by the current connector."], ["Shares (lifetime)", "The Data API has no share count; daily shares come from Analytics for recent videos only."]],
};

export default async function PlatformPage({ params, searchParams }: { params: Promise<{ platform: string }>; searchParams: SP }) {
  const { platform: raw } = await params;
  if (!PLATFORMS.includes(raw as Platform)) notFound();
  const platform = raw as Platform;
  const ctx = await getCtx(searchParams);
  const [accounts, conns] = await Promise.all([ownedAccounts(platform), accountConnections()]);
  const acct = accounts[0];
  const conn = conns.find((c) => c.platform === platform);
  const label = PLATFORM_LABEL[platform];
  if (!acct) {
    return (
      <div>
        <PageHeader title={<span className="flex items-center gap-2"><PlatformIcon platform={platform} className="size-5" />{label}</span>} />
        <EmptyState title={`${label} isn't connected`} action={<ButtonLink href="/integrations" variant="primary">Go to Integrations</ButtonLink>}>
          Connect the account to see followers, videos and performance here.
        </EmptyState>
      </div>
    );
  }
  const [cur, prev, weekly, top, recent] = await Promise.all([
    cohort(ctx.start, ctx.end, platform),
    ctx.prevStart ? cohort(ctx.prevStart, ctx.prevEnd!, platform) : Promise.resolve(null),
    weeklyPublishing(ctx.start ?? null, ctx.end, platform),
    contentLibrary({ platform, start: ctx.start, end: ctx.end, sort: "views", limit: 8 }),
    contentLibrary({ platform, sort: "published", limit: 8 }),
  ]);
  const cmp = ctx.compare && !!ctx.prevStart;
  const q = ctxQuery(ctx);
  const header = (
    <PageHeader
      title={<span className="flex items-center gap-2"><PlatformIcon platform={platform} className="size-5" />{label}</span>}
      subtitle={<span className="flex flex-wrap items-center gap-2">@{acct.handle.replace(/^@/, "")} · {ctx.label}
        {conn && <Badge tone={CONN_TONE[conn.state]} dot>{CONN_LABEL[conn.state]}</Badge>}
        <span className="text-faint">Last data {ago(acct.lastObservation)}</span></span>}
      actions={<>
        <ButtonLink href={`/content${ctxQuery({ ...ctx, platform })}`}>Content</ButtonLink>
        {acct.profileUrl && <ButtonLink href={acct.profileUrl} external><ExternalLink className="size-3.5" /> Profile</ButtonLink>}
      </>} />
  );
  const awaiting = conn?.state === "awaiting_first_sync" && !acct.posts;
  if (awaiting) {
    return <div>{header}<EmptyState title="Authorized, awaiting first sync">The worker syncs a new sign-in within minutes. Followers, videos and metrics appear here after the first successful sync. Status is on the Integrations page.</EmptyState></div>;
  }

  // Platform-specific extras.
  let extra: React.ReactNode = null;
  let charts: Array<{ key: string; label: string; note?: string; chart: Parameters<typeof SwitchableChart>[0]["options"][number]["chart"] }> = [
    { key: "wv", label: "Views by publish week", note: "Each post's latest lifetime views, grouped by publish week. Recent weeks are still accumulating.", chart: { label: "Views by publish week", series: [{ name: "Views", type: "bar", data: weekly.map((w) => [w.wk, w.views]) }], zoom: weekly.length > 26 } },
    { key: "wp", label: "Posts per week", chart: { label: "Posts per week", legend: true, series: [{ name: "Original", type: "bar", stack: "p", data: weekly.map((w) => [w.wk, w.regular]), color: "#60a5fa" }, ...(platform === "instagram" ? [{ name: "Trial Reels", type: "bar" as const, stack: "p", data: weekly.map((w) => [w.wk, w.trial] as [number, number]), color: "#dc2626" }, { name: "Unclassified Reels", type: "bar" as const, stack: "p", data: weekly.map((w) => [w.wk, w.unclassified] as [number, number]), color: "#6b7280" }] : [])], zoom: weekly.length > 26 } },
    { key: "we", label: "Engagement rate", chart: { label: "Engagement rate by publish week", unit: "pct", series: [{ name: "Engagement rate", data: weekly.map((w) => [w.wk, w.engRate]), symbols: true, color: "#f59e0b" }], zoom: weekly.length > 26 } },
  ];

  if (platform === "instagram") {
    const intervals = await accountIntervals(acct.id);
    const latestWindow = (metric: string, bd: Record<string, string> = {}) => intervals.filter((i) => i.metric === metric && JSON.stringify(i.breakdown) === JSON.stringify(bd)).sort((a, b) => +new Date(b.end) - +new Date(a.end) || (+new Date(b.end) - +new Date(b.start)) - (+new Date(a.end) - +new Date(a.start)))[0];
    const v30 = latestWindow("account_views");
    const views = await accountPeriod(acct.id, "account_views", {}, ctx.start, ctx.end);
    const reach = await accountPeriod(acct.id, "account_reach", {}, ctx.start, ctx.end);
    const split = (metric: string, key: string) => ["FOLLOWER", "NON_FOLLOWER"].map((t) => latestWindow(metric, { [key]: t })?.value ?? null);
    const [vf, vnf] = split("account_views", "follower_type");
    const [rf, rnf] = split("account_reach", "follower_type");
    const formats = ["REELS", "STORY", "CAROUSEL_CONTAINER"].map((f) => ({ f, views: latestWindow("account_views", { media_product_type: f })?.value ?? null, reach: latestWindow("account_reach", { media_product_type: f })?.value ?? null }));
    extra = (
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader title="Views and reach by audience" subtitle={v30 ? `Instagram account totals ${fmtDate(v30.start)} → ${fmtDate(v30.end)}` : "No account totals stored"} />
          <table className="data-table">
            <thead><tr><th>Audience</th><th className="r">Views</th><th className="r">Reach</th></tr></thead>
            <tbody>
              <tr><td>Followers</td><td className="r">{fmtNum(vf)}</td><td className="r">{fmtNum(rf)}</td></tr>
              <tr><td>Non-followers</td><td className="r">{fmtNum(vnf)}</td><td className="r">{fmtNum(rnf)}</td></tr>
              <tr><td className="font-medium">Total</td><td className="r font-medium">{fmtNum(v30?.value)}</td><td className="r font-medium">{fmtNum(latestWindow("account_reach")?.value)}</td></tr>
            </tbody>
          </table>
          <p className="mt-2 text-2xs text-faint">Reach is unique accounts and can't be summed across audiences exactly; Instagram reports each split separately.</p>
        </Card>
        <Card>
          <CardHeader title="By format" subtitle="Same 30-day window" />
          <table className="data-table">
            <thead><tr><th>Format</th><th className="r">Views</th><th className="r">Reach</th></tr></thead>
            <tbody>{formats.map((x) => <tr key={x.f}><td>{x.f === "CAROUSEL_CONTAINER" ? "Carousels" : x.f === "REELS" ? "Reels" : "Stories"}</td><td className="r">{fmtNum(x.views)}</td><td className="r">{fmtNum(x.reach)}</td></tr>)}</tbody>
          </table>
          <p className="mt-2 text-2xs text-faint">Period views: {views.value === null ? views.how : `${fmtNum(views.value)} (${views.how})`}. Period reach: {reach.value === null ? reach.how : fmtNum(reach.value)}.</p>
        </Card>
      </div>
    );
  }

  let ytKpis: React.ReactNode = null;
  if (platform === "youtube") {
    const daily = await publicationDaily({ platform: "youtube", metrics: ["yta_views", "yta_estimatedMinutesWatched", "yta_averageViewDuration", "yta_subscribersGained", "yta_subscribersLost"], start: ctx.start });
    const series = (m: string) => { const by = new Map<string, number>(); for (const d of daily.filter((x) => x.metric === m)) by.set(d.day, (by.get(d.day) ?? 0) + d.value); return [...by.entries()].sort().map(([d, v]) => [Date.parse(`${d}T12:00:00Z`), v] as [number, number]); };
    const tot = (m: string) => series(m).reduce((s, x) => s + x[1], 0);
    const hasA = daily.length > 0;
    const mins = tot("yta_estimatedMinutesWatched"), v = tot("yta_views");
    ytKpis = (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard label="Watch time" value={hasA ? `${fmtNum(Math.round(mins / 60))} h` : "—"} compare={false} unavailable={!hasA} source="YouTube Analytics daily estimatedMinutesWatched, newest 10 uploads only" spark={series("yta_estimatedMinutesWatched")} />
        <KpiCard label="Avg view duration" value={hasA && v ? fmtDuration((mins * 60) / v) : "—"} compare={false} unavailable={!hasA} source="Watch time ÷ views over the same daily rows" />
        <KpiCard label="Subscribers gained" value={hasA ? fmtInt(tot("yta_subscribersGained")) : "—"} compare={false} unavailable={!hasA} source={hasA ? `${fmtInt(tot("yta_subscribersLost"))} lost · from the tracked uploads' daily Analytics` : "No Analytics rows yet"} spark={series("yta_subscribersGained")} sparkTone="good" />
        <KpiCard label="Analytics views" value={hasA ? fmtNum(v) : "—"} compare={false} unavailable={!hasA} source="Daily views of tracked uploads (48–72 h processing delay)" spark={series("yta_views")} />
      </div>
    );
    if (hasA) charts = [
      { key: "yv", label: "Daily views (Analytics)", note: "Sum across the uploads the connector tracks daily (the 10 newest). Recent days are provisional.", chart: { label: "YouTube daily views", series: [{ name: "Views", type: "bar", data: series("yta_views"), color: "#ff0033" }] } },
      { key: "yw", label: "Watch time", chart: { label: "Daily watch time", unit: "minutes", series: [{ name: "Minutes watched", data: series("yta_estimatedMinutesWatched"), area: true, symbols: true }] } },
      { key: "ys", label: "Subscribers", chart: { label: "Subscribers gained and lost", legend: true, series: [{ name: "Gained", type: "bar", data: series("yta_subscribersGained"), color: "#22c55e" }, { name: "Lost", type: "bar", data: series("yta_subscribersLost"), color: "#ef4444" }] } },
      ...charts,
    ];
  }

  let retention: React.ReactNode = null;
  if (platform === "youtube") {
    const r = await youtubeRetention(20);
    const winLabel = { d7: "first 7 days", d28: "first 28 days", lifetime: "lifetime" } as const;
    retention = (
      <Card>
        <CardHeader title="Audience retention" subtitle={`YouTube Analytics retention curves · ${fmtInt(r.withCurve)} of ${fmtInt(r.total)} videos collected so far · newest 20 shown`} />
        {r.withCurve === 0 ? <EmptyState compact title="No curves collected yet">The worker asks YouTube for each video's curve every 6 hours (up to 60 per run), so the library fills in over about a day. Videos with very few views have no curve.</EmptyState> : (
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead><tr><th>Video</th><th className="r">Length</th><th>Curve</th><th className="r" title="Share of views still watching after about 3 seconds">After 3 s</th><th className="r">At 50%</th><th className="r">At end</th><th className="r" title="0 to 1 against YouTube videos of similar length; 0.5 is the median">Vs similar</th><th>Steepest drop</th></tr></thead>
              <tbody>{r.rows.map((v) => (
                <tr key={v.id}>
                  <td className="max-w-[18rem] truncate">{v.permalink ? <a className="underline-offset-2 hover:underline" href={v.permalink} target="_blank" rel="noreferrer">{v.title ?? "Untitled"}</a> : v.title ?? "Untitled"}<div className="text-2xs text-faint">{fmtDate(v.publishedAt)}{v.curve ? ` · ${winLabel[v.curve.window]}` : ""}</div></td>
                  <td className="r">{fmtDuration(v.durationS)}</td>
                  <td className="w-28">{v.curve ? <Sparkline points={v.curve.points.map((p) => [p.ratio, p.watch * 100])} className="h-7 w-28" label="Retention curve" /> : <span className="text-2xs text-faint">{v.publishedAt && Date.now() - new Date(v.publishedAt).getTime() < 10 * 86_400_000 ? "After day 10" : "Not yet / too few views"}</span>}</td>
                  <td className="r">{fmtPct(v.summary?.after3s)}</td>
                  <td className="r">{fmtPct(v.summary?.at50)}</td>
                  <td className="r">{fmtPct(v.summary?.atEnd)}</td>
                  <td className="r">{v.summary?.relative == null ? "—" : v.summary.relative.toFixed(2)}</td>
                  <td className="text-xs">{v.summary?.steepestDrop ? `${v.summary.steepestDrop.atSeconds != null ? fmtDuration(v.summary.steepestDrop.atSeconds) : `${Math.round(v.summary.steepestDrop.atRatio * 100)}%`} (−${v.summary.steepestDrop.points} pts)` : "—"}</td>
                </tr>))}</tbody>
            </table>
          </div>
        )}
        <p className="mt-2 text-2xs text-faint">Percent of views still watching at that point of the video; over 100% means people rewatched. Curves are only stored once YouTube's 72-hour processing window has passed, so they don't change afterwards (lifetime is refreshed monthly).</p>
      </Card>
    );
  }

  let ttKpis: React.ReactNode = null;
  if (platform === "tiktok") {
    const [likes, following, videos] = await Promise.all([gauge(acct.id, "account_likes_count"), gauge(acct.id, "account_following_count"), gauge(acct.id, "account_video_count")]);
    ttKpis = (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <KpiCard label="Total likes (profile)" value={fmtNum(likes?.value)} compare={false} source={likes ? `TikTok profile, observed ${fmtDate(likes.observedAt, true)}` : "Not observed yet"} />
        <KpiCard label="Videos (profile count)" value={fmtInt(videos?.value)} compare={false} source={`${fmtInt(acct.posts)} videos synced into the library`} />
        <KpiCard label="Following" value={fmtInt(following?.value)} compare={false} source="TikTok profile" />
      </div>
    );
  }

  const fLabel = platform === "youtube" ? "Subscribers" : "Followers";
  return (
    <div className="space-y-4">
      {header}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
        <KpiCard label={fLabel} value={fmtInt(acct.followers?.value)} compare={false}
          source={acct.followers ? `${platform === "youtube" ? "Rounded by YouTube · " : ""}observed ${fmtDate(acct.followers.observedAt, true)}` : "Not observed yet"}
          spark={acct.followerHistory.length >= 2 ? acct.followerHistory.map((h) => [new Date(h.observedAt).getTime(), h.value]) : undefined} />
        <KpiCard label={platform === "instagram" ? "Posts published" : "Videos published"} value={fmtInt(cur.posts)} current={cur.posts} previous={prev?.posts} compare={cmp}
          source={platform === "instagram" ? `${fmtInt(cur.regular)} original · ${fmtInt(cur.trials)} Trial Reels · ${fmtInt(cur.unclassified)} unclassified · ${fmtInt(acct.posts)} all-time` : `${fmtInt(acct.posts)} all-time`} />
        <KpiCard label="Views on these posts" value={fmtNum(cur.views)} compare={false} source="Lifetime-to-date, posts published in period" />
        <KpiCard label="Median views" value={fmtNum(cur.medianViews)} compare={false} source="Per post" />
        <KpiCard label="Engagement rate" value={fmtPct(cur.engagementRate)} current={cur.engagementRate} previous={prev?.engagementRate} compare={cmp} source="Engagements ÷ views" />
        {platform === "instagram"
          ? <KpiCard label="Shares · Saves" value={<>{fmtNum(cur.shares, { compact: true })} <span className="text-base text-faint">·</span> {fmtNum(cur.saves, { compact: true })}</>} compare={false} source="Lifetime-to-date on posts published in period" />
          : platform === "tiktok" ? <KpiCard label="Shares" value={fmtNum(cur.shares)} compare={false} source="Lifetime-to-date on videos published in period" />
          : <KpiCard label="Comments + likes" value={fmtNum(cur.interactions)} compare={false} source="YouTube Data API lifetime counts" />}
      </div>
      {platform === "instagram" && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <KpiCard label="Avg watch time (Reels)" value={fmtDuration(cur.avgWatchMs === null ? null : cur.avgWatchMs / 1000)} current={cur.avgWatchMs} previous={prev?.avgWatchMs} compare={cmp} source="Retention indicator" />
          <KpiCard label="Skip rate (Reels)" value={fmtPct(cur.skipRate)} current={cur.skipRate} previous={prev?.skipRate} compare={cmp} invert source="Instagram marks this metric estimated" />
          <KpiCard label="Profile visits from posts" value={fmtNum(cur.profileVisits)} compare={false} source="Feed/carousel posts only; Instagram doesn't report it per Reel" />
          <KpiCard label="Follows from posts" value={fmtNum(cur.follows)} compare={false} source="Feed/carousel posts only; account follows are in Growth Intelligence" />
        </div>
      )}
      {ytKpis}{ttKpis}
      <Card>
        <CardHeader title="Performance over time" />
        <SwitchableChart options={charts} />
      </Card>
      {extra}
      {retention}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Top posts in period" action={<ButtonLink href={`/content${ctxQuery({ ...ctx, platform }, { sort: "views" })}`} variant="ghost">All</ButtonLink>} />
          {top.items.length ? top.items.map((v) => <VideoTile key={v.id} v={v} stat={fmtNum(v.values.views)} statLabel="views" sub={v.engagementRate !== null ? `${fmtPct(v.engagementRate)} eng.` : undefined} />) : <EmptyState compact title="Nothing published in this period" />}
        </Card>
        <Card>
          <CardHeader title="Most recent" />
          {recent.items.length ? recent.items.map((v) => <VideoTile key={v.id} v={v} stat={fmtNum(v.values.views)} statLabel="views" sub={v.viewsQuality === "provisional" ? "provisional" : undefined} />) : <EmptyState compact title="No posts synced yet" />}
        </Card>
      </div>
      <Card>
        <CardHeader title="Metric availability" subtitle={`What ${label} provides. “Not provided” is different from zero.`} />
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <ul className="space-y-1 text-xs">
            {METRICS.map((m) => (
              <li key={m.key} className="flex items-center justify-between gap-2 border-b border-line/60 py-1">
                <span>{m.label}</span>
                {m.byPlatform[platform] ? <Badge tone="good">Collected</Badge> : <Badge title={m.help}>Not provided</Badge>}
              </li>
            ))}
          </ul>
          <ul className="space-y-2 text-xs">
            {NOT_PROVIDED[platform].map(([k, why]) => <li key={k}><p className="font-medium">{k}</p><p className="text-muted">{why}</p></li>)}
          </ul>
        </div>
      </Card>
      <p className="text-2xs text-faint">Filters carry over: <a className="underline" href={`/content${q}`}>open the library with these settings</a>.</p>
    </div>
  );
}
