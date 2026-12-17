import Link from "next/link";
import { ArrowRight, FlaskConical } from "lucide-react";
import { getCtx, ctxQuery } from "../../lib/context";
import { accountPeriod, accountDaily, cohort, fastestGrowing, followerKpis, weeklyPublishing } from "../../lib/data/overview";
import { contentLibrary } from "../../lib/data/content";
import { ownedAccounts } from "../../lib/data/accounts";
import { getGoals } from "../../lib/data/settings";
import { PLATFORM_LABEL, fmtDate, fmtShortDate, fmtDuration, fmtInt, fmtNum, fmtPct, fmtSigned } from "../../lib/format";
import { KpiCard } from "../../components/kpi";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, Notice, PageHeader, Progress } from "../../components/ui";
import { SwitchableChart } from "../../components/charts/SwitchableChart";
import { Chart } from "../../components/charts/Chart";
import { VideoTile } from "../../components/video";
import { PlatformIcon } from "../../components/platform";

export const metadata = { title: "Executive Overview" };

type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function Overview({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const ctx = await getCtx(sp);
  const [fk, cur, prev, weekly, goalsRes, recent, top, movers, trials] = await Promise.all([
    followerKpis(ctx),
    cohort(ctx.start, ctx.end, ctx.platform),
    ctx.prevStart ? cohort(ctx.prevStart, ctx.prevEnd!, ctx.platform) : Promise.resolve(null),
    weeklyPublishing(ctx.range === "lifetime" ? null : ctx.start && ctx.range !== "today" && ctx.range !== "7d" ? ctx.start : new Date(ctx.end.getTime() - 90 * 86_400_000), ctx.end, ctx.platform),
    getGoals(),
    contentLibrary({ platform: ctx.platform, sort: "published", limit: 6 }),
    contentLibrary({ platform: ctx.platform, start: ctx.start, end: ctx.end, sort: "views", limit: 6 }),
    fastestGrowing(ctx.platform, 6),
    ctx.platform && ctx.platform !== "instagram" ? Promise.resolve({ items: [], total: 0 }) : contentLibrary({ kind: "trial", sort: "published", limit: 6 }),
  ]);
  // Underperformers: posts in period at least 3 days old, lowest views (age-filtered so brand-new posts aren't flagged).
  const under = await contentLibrary({ platform: ctx.platform, start: ctx.start, end: new Date(Math.min(ctx.end.getTime(), Date.now() - 3 * 86_400_000)), sort: "views", dir: "asc", limit: 6, minViews: null });
  const ig = fk.accounts.find((a) => a.platform === "instagram");
  const showIg = !!ig && (!ctx.platform || ctx.platform === "instagram");
  const [views, reach, nonFollowerReach, accountsEngaged, interactions, shares, saves, igDaily] = showIg && ig
    ? await Promise.all([
      accountPeriod(ig.id, "account_views", {}, ctx.start, ctx.end),
      accountPeriod(ig.id, "account_reach", {}, ctx.start, ctx.end),
      accountPeriod(ig.id, "account_reach", { follower_type: "NON_FOLLOWER" }, ctx.start, ctx.end),
      accountPeriod(ig.id, "account_accounts_engaged", {}, ctx.start, ctx.end),
      accountPeriod(ig.id, "account_total_interactions", {}, ctx.start, ctx.end),
      accountPeriod(ig.id, "account_shares", {}, ctx.start, ctx.end),
      accountPeriod(ig.id, "account_saves", {}, ctx.start, ctx.end),
      accountDaily(ig.id, ["account_views", "account_reach", "account_total_interactions"], ctx.start),
    ])
    : [null, null, null, null, null, null, null, []];
  const [pViews, pReach, pInter] = showIg && ig && ctx.prevStart && ctx.compare
    ? await Promise.all([
      accountPeriod(ig.id, "account_views", {}, ctx.prevStart, ctx.prevEnd!),
      accountPeriod(ig.id, "account_reach", {}, ctx.prevStart, ctx.prevEnd!),
      accountPeriod(ig.id, "account_total_interactions", {}, ctx.prevStart, ctx.prevEnd!),
    ]) : [null, null, null];
  const prevOk = (p: { value: number | null; complete: boolean } | null) => (p?.complete ? p.value : null);
  const noPrevAcct = "No stored account total for the previous period";
  const cmp = ctx.compare && !!ctx.prevStart;
  const goals = goalsRes.goals;
  // Goals always compare against the unfiltered account totals; a platform filter only narrows which goals are shown.
  const allAccounts = ctx.platform ? await ownedAccounts(null) : fk.accounts;
  const followersOf = (p: string) => allAccounts.find((a) => a.platform === p)?.followers?.value ?? null;
  const observed = allAccounts.filter((a) => a.followers);
  const combinedAll = observed.length ? observed.reduce((s, a) => s + a.followers!.value, 0) : null;
  const goalRows = ([["combined", "Combined (not unique people)", combinedAll], ["instagram", "Instagram", followersOf("instagram")],
    ["tiktok", "TikTok", followersOf("tiktok")], ["youtube", "YouTube", followersOf("youtube")]] as const)
    .filter(([k]) => goals[k] && (!ctx.platform || k === ctx.platform));
  const q = ctxQuery(ctx);
  const nfShare = nonFollowerReach?.value && reach?.value ? (nonFollowerReach.value / reach.value) * 100 : null;
  // Followers per 1K views uses only UTC days where Instagram reported both daily follows and daily account views,
  // so numerator and denominator always cover the same reporting dates.
  const viewsByDay = new Map(igDaily.filter((d) => d.metric === "account_views").map((d) => [new Date(d.t).toISOString().slice(0, 10), d.value]));
  const fromDay = ctx.start ? ctx.start.toISOString().slice(0, 10) : "0000";
  const toDay = new Date(ctx.end.getTime() - 1).toISOString().slice(0, 10);
  const matched = fk.igDays.filter((d) => d.day >= fromDay && d.day <= toDay && !d.suspect && d.follows !== null && viewsByDay.has(d.day));
  const matchedViews = matched.reduce((s, d) => s + (viewsByDay.get(d.day) as number), 0);
  const MIN_MATCHED_DAYS = 7;
  const convPer1k = matched.length >= MIN_MATCHED_DAYS && matchedViews > 0 ? (matched.reduce((s, d) => s + (d.follows as number), 0) / matchedViews) * 1000 : null;
  const convHow = convPer1k !== null
    ? `Instagram follows ÷ account views on the same ${matched.length} days (${fmtShortDate(`${matched[0].day}T12:00:00Z`)} – ${fmtShortDate(`${matched[matched.length - 1].day}T12:00:00Z`)}, UTC days)`
    : `Needs ${MIN_MATCHED_DAYS}+ days with both daily follows and daily account views; ${matched.length} so far`;
  const sparkOf = (rows: Array<[number, number | null]>) => rows.filter((r): r is [number, number] => r[1] !== null);
  const dayViews = igDaily.filter((d) => d.metric === "account_views").map((d) => [d.t, d.value] as [number, number]);

  return (
    <div className="space-y-5">
      <PageHeader title="Executive Overview" subtitle={<>{ctx.label}{ctx.platform ? ` · ${PLATFORM_LABEL[ctx.platform]}` : " · All platforms"}{cmp ? " · compared with the previous period of equal length" : ""}</>}
        actions={<ButtonLink href={`/briefing${q}`}>Daily Briefing <ArrowRight className="size-3.5" /></ButtonLink>} />
      {sp.denied && <Notice tone="warn">Your role doesn&apos;t have access to that page.</Notice>}

      {/* Audience */}
      <section aria-labelledby="k-aud" className="space-y-2">
        <h2 id="k-aud" className="text-xs font-semibold uppercase tracking-wider text-faint">Audience</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <KpiCard label={ctx.platform ? `${PLATFORM_LABEL[ctx.platform]} ${ctx.platform === "youtube" ? "subscribers" : "followers"}` : "Combined followers & subscribers"} value={fmtNum(fk.combined, { compact: false })} compare={false}
            info={ctx.platform ? `Latest ${PLATFORM_LABEL[ctx.platform]} count. Clear the platform filter to see the combined total.` : "Sum of follower/subscriber counts across connected accounts. One person following on two platforms is counted twice, so this is not a count of unique people."}
            source={fk.byPlatform.map((b) => `${PLATFORM_LABEL[b.platform]} ${b.value === null ? "not observed" : fmtNum(b.value)}`).join(" · ") || "No accounts"}
            spark={ig && ig.followerHistory.length >= 2 ? ig.followerHistory.map((h) => [new Date(h.observedAt).getTime(), h.value]) : undefined} />
          <KpiCard label="Net follower growth" value={fk.netGrowth === null ? "—" : fmtSigned(fk.netGrowth)} current={fk.netGrowth} previous={fk.netPrev} compare={cmp}
            noCompare="Previous period not fully reported" source={fk.netHow} spark={sparkOf(fk.dailyNet)} sparkTone="good" unavailable={fk.netGrowth === null && !ig}
            info="Follows minus unfollows. Instagram only reports unfollows for roughly the last 30 days, so longer periods count only days with both values." />
          <KpiCard label="Followers gained" value={fmtNum(fk.gained)} current={fk.gained} previous={fk.gainedPrev} compare={cmp} noCompare="Previous period not fully reported"
            source={fk.gainedHow} spark={sparkOf(fk.dailyFollows)} sparkTone="good" />
          <KpiCard label="Followers per 1K views" value={convPer1k === null ? "—" : convPer1k.toFixed(2)} compare={false}
            info="Instagram followers gained per 1,000 account views, counted only on days where Instagram reported both figures, so both sides cover the same dates."
            source={convHow} unavailable={convPer1k === null} />
        </div>
      </section>

      {/* Account activity */}
      {showIg && (
        <section aria-labelledby="k-act" className="space-y-2">
          <h2 id="k-act" className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-faint"><PlatformIcon platform="instagram" className="size-3.5" /> Account activity in period</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
            <KpiCard label="Views" value={fmtNum(views?.value)} current={views?.value} previous={prevOk(pViews)} compare={cmp} noCompare={noPrevAcct} source={views?.how ?? ""} unavailable={views?.value === null}
              spark={dayViews.length >= 2 ? dayViews : undefined} />
            <KpiCard label="Reach" value={fmtNum(reach?.value)} current={reach?.value} previous={prevOk(pReach)} compare={cmp} noCompare={noPrevAcct} source={reach?.how ?? ""} unavailable={reach?.value === null} />
            <KpiCard label="Non-follower reach" value={fmtNum(nonFollowerReach?.value)} compare={false} unavailable={nonFollowerReach?.value === null}
              source={nfShare !== null ? `${fmtPct(nfShare)} of reach came from non-followers` : nonFollowerReach?.how ?? ""} />
            <KpiCard label="Engagements" value={fmtNum(interactions?.value)} current={interactions?.value} previous={prevOk(pInter)} compare={cmp} noCompare={noPrevAcct}
              unavailable={interactions?.value === null} source={accountsEngaged?.value ? `${fmtNum(accountsEngaged.value)} accounts engaged · ${interactions?.how}` : interactions?.how ?? ""} />
            <KpiCard label="Shares" value={fmtNum(shares?.value)} compare={false} unavailable={shares?.value === null} source={shares?.how ?? ""} />
            <KpiCard label="Saves" value={fmtNum(saves?.value)} compare={false} unavailable={saves?.value === null} source={saves?.how ?? ""} />
          </div>
        </section>
      )}

      {/* Content cohort */}
      <section aria-labelledby="k-content" className="space-y-2">
        <h2 id="k-content" className="text-xs font-semibold uppercase tracking-wider text-faint">Content published in period</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          <KpiCard label="Content published" value={fmtInt(cur.posts)} current={cur.posts} previous={prev?.posts} compare={cmp}
            source={`${fmtInt(cur.regular)} original · ${fmtInt(cur.trials)} Trial Reels${cur.unclassified ? ` · ${fmtInt(cur.unclassified)} unclassified Reels` : ""}`} />
          <KpiCard label="Views on these posts" value={fmtNum(cur.views)} compare={false} source={`Lifetime-to-date views of ${fmtInt(cur.withViews)} posts; older periods have had longer to accumulate, so no comparison is shown`} />
          <KpiCard label="Median views per post" value={fmtNum(cur.medianViews)} compare={false} source="Median of the latest observed lifetime views" />
          <KpiCard label="Engagement rate" value={fmtPct(cur.engagementRate)} current={cur.engagementRate} previous={prev?.engagementRate} compare={cmp}
            source="Engagements ÷ views on posts with both values" />
          <KpiCard label="Avg watch time" value={fmtDuration(cur.avgWatchMs === null ? null : cur.avgWatchMs / 1000)} current={cur.avgWatchMs} previous={prev?.avgWatchMs} compare={cmp}
            unavailable={cur.avgWatchMs === null} source="Retention indicator: mean of Instagram Reels average watch time" />
          <KpiCard label="Skip rate" value={fmtPct(cur.skipRate)} current={cur.skipRate} previous={prev?.skipRate} compare={cmp} invert unavailable={cur.skipRate === null}
            source="Retention indicator: Instagram Reels skip rate (Meta marks it estimated)" />
        </div>
      </section>

      {/* Charts */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <Card className="xl:col-span-8">
          <CardHeader title="Follower growth" subtitle="Instagram daily follows and unfollows as reported by Instagram. Suspect days are left blank, not zero."
            action={<ButtonLink href={`/growth${q}`} variant="ghost">Growth Intelligence <ArrowRight className="size-3.5" /></ButtonLink>} />
          <SwitchableChart options={[
            { key: "net", label: "Daily net", note: "Net = follows − unfollows. Instagram only reports unfollows from about 30 days back.",
              chart: { label: "Daily net follower change", series: [{ name: "Net change", type: "bar", data: fk.dailyNet, signed: true }], zoom: fk.dailyNet.length > 45 } },
            { key: "fu", label: "Follows vs unfollows",
              chart: { label: "Daily follows and unfollows", legend: true, zoom: fk.igDays.length > 45, series: [
                { name: "Follows", type: "bar", data: fk.igDays.filter((d) => !ctx.start || d.day >= ctx.start.toISOString().slice(0, 10)).map((d) => [Date.parse(`${d.day}T12:00:00Z`), d.suspect ? null : d.follows]), color: "#22c55e" },
                { name: "Unfollows", type: "bar", data: fk.igDays.filter((d) => !ctx.start || d.day >= ctx.start.toISOString().slice(0, 10)).map((d) => [Date.parse(`${d.day}T12:00:00Z`), d.unfollows]), color: "#ef4444" },
              ] } },
            { key: "count", label: "Follower count (observed)", note: "Only real follower-count observations are plotted; points are joined by straight lines with no estimation in between.",
              chart: { label: "Observed follower counts", legend: true, emptyText: "Not enough follower-count observations yet.", series: fk.accounts.map((a) => ({
                name: PLATFORM_LABEL[a.platform], data: a.followerHistory.map((h) => [new Date(h.observedAt).getTime(), h.value] as [number, number]), symbols: true,
                color: a.platform === "instagram" ? "#e1306c" : a.platform === "tiktok" ? "#25f4ee" : "#ff0033",
              })) } },
          ]} />
        </Card>
        <Card className="xl:col-span-4">
          <CardHeader title="Progress toward goals" subtitle={goalsRes.saved ? "Goals from Settings" : "Default goal. Set your own in Settings."}
            action={<ButtonLink href="/settings#goals" variant="ghost">Edit</ButtonLink>} />
          <div className="space-y-4">
            {ctx.platform && goalRows.length === 0 && (
              <p className="text-xs text-muted">No {PLATFORM_LABEL[ctx.platform]} goal is set. Add one in Settings.</p>
            )}
            {goalRows.map(([k, label, val]) => {
                const g = goals[k]!;
                const pct = val !== null ? (val / g.target) * 100 : 0;
                return (
                  <div key={k}>
                    <div className="mb-1 flex items-baseline justify-between gap-2 text-xs">
                      <span className="truncate text-muted">{label}</span>
                      <span className="num shrink-0"><span className="font-semibold text-ink">{val === null ? "—" : fmtInt(val)}</span><span className="text-faint"> / {fmtInt(g.target)}</span></span>
                    </div>
                    <Progress value={pct} label={`${label} progress`} />
                    <p className="num mt-1 text-2xs text-faint">{val === null ? "Not observed yet" : `${pct.toFixed(1)}% · ${fmtInt(Math.max(0, g.target - val))} to go${g.by ? ` by ${fmtDate(g.by)}` : ""}`}</p>
                  </div>
                );
              })}
            {ctx.platform && goals.combined && <p className="text-2xs text-faint">The combined goal is hidden while the {PLATFORM_LABEL[ctx.platform]} filter is on.</p>}
            <ButtonLink href={`/growth${q}`} variant="secondary" className="w-full justify-center">Required growth rate & projections</ButtonLink>
          </div>
        </Card>

        <Card className="xl:col-span-7">
          <CardHeader title="Views, reach and engagement" info="Account-level daily totals appear as the live Instagram sync collects them. Publish-week series attribute each post's lifetime-to-date views to the week it was published." />
          <SwitchableChart options={[
            { key: "wv", label: "Views by publish week", note: "Sum of each post's latest lifetime views, grouped by the week it was published. Recent weeks are still accumulating.",
              chart: { label: "Views by publish week", series: [{ name: "Views", type: "bar", data: weekly.map((w) => [w.wk, w.views]) }], zoom: weekly.length > 26 } },
            { key: "wr", label: "Reach by publish week",
              chart: { label: "Reach by publish week", series: [{ name: "Reach", type: "bar", data: weekly.map((w) => [w.wk, w.reach]), color: "#60a5fa" }], zoom: weekly.length > 26 } },
            { key: "we", label: "Engagement rate",
              chart: { label: "Engagement rate by publish week", unit: "pct", series: [{ name: "Engagement rate", data: weekly.map((w) => [w.wk, w.engRate]), color: "#f59e0b", symbols: true }], zoom: weekly.length > 26 } },
            { key: "dv", label: "Account views per day", note: "Instagram account totals per UTC day from the live sync (provisional for 48 h).",
              chart: { label: "Instagram account views per day", emptyText: "Daily account totals start accumulating with the live Instagram sync.", series: [
                { name: "Views", data: dayViews, symbols: true },
                { name: "Reach", data: igDaily.filter((d) => d.metric === "account_reach").map((d) => [d.t, d.value]), color: "#60a5fa", symbols: true },
              ], legend: true } },
          ]} />
        </Card>
        <Card className="xl:col-span-5">
          <CardHeader title="Publishing frequency and performance" subtitle="Posts per week (stacked) with median lifetime views per post" />
          <Chart label="Posts per week and median views" legend height={268} rightUnit="count" zoom={weekly.length > 26} series={[
            { name: "Original", type: "bar", stack: "p", data: weekly.map((w) => [w.wk, w.regular]), color: "#60a5fa" },
              { name: "Unclassified Reels", type: "bar", stack: "p", data: weekly.map((w) => [w.wk, w.unclassified]), color: "#6b7280" },
            { name: "Trial Reels", type: "bar", stack: "p", data: weekly.map((w) => [w.wk, w.trial]), color: "#dc2626" },
            { name: "Median views", data: weekly.map((w) => [w.wk, w.medianViews]), right: true, color: "#fafafa", symbols: true },
          ]} />
        </Card>
      </div>

      <Card>
        <CardHeader title="Platform comparison" subtitle={`Posts published ${ctx.label.toLowerCase()} and their lifetime-to-date performance`} />
        <PlatformCompare accounts={fk.byPlatform} ctx={ctx} />
      </Card>

      {/* Content sections */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 2xl:grid-cols-4">
        <Card>
          <CardHeader title="Recent publications" action={<ButtonLink href={`/content${q}`} variant="ghost">All</ButtonLink>} />
          {recent.items.length ? recent.items.map((v) => <VideoTile key={v.id} v={v} stat={fmtNum(v.values.views)} statLabel="views" sub={v.viewsQuality === "provisional" ? "provisional" : undefined} />)
            : <EmptyState compact title="No publications yet" />}
        </Card>
        <Card>
          <CardHeader title="Top performing" subtitle={`Published ${ctx.label.toLowerCase()}, by views`} />
          {top.items.length ? top.items.map((v) => <VideoTile key={v.id} v={v} stat={fmtNum(v.values.views)} statLabel="views" sub={v.values.reach ? `${fmtNum(v.values.reach)} reach` : undefined} />)
            : <EmptyState compact title="Nothing published in this period" />}
        </Card>
        <Card>
          <CardHeader title="Fastest growing" subtitle="Views gained per hour between the two latest observations" />
          {movers.length ? movers.map((m) => <VideoTile key={m.id} v={m} stat={`+${fmtNum(m.perHour)}`} statLabel="views/h" sub={`over ${m.hours.toFixed(1)} h`} />)
            : <EmptyState compact title="No growth measured yet">Needs at least two view observations of a post within 72 hours. The hourly Instagram sync provides these for the newest posts.</EmptyState>}
        </Card>
        <Card>
          <CardHeader title="Underperforming" subtitle="Lowest views among posts at least 3 days old in this period" />
          {under.items.length ? under.items.map((v) => <VideoTile key={v.id} v={v} stat={fmtNum(v.values.views)} statLabel="views" sub={v.isTrialReel ? "Trial Reel (non-followers only)" : undefined} />)
            : <EmptyState compact title="Nothing to flag" />}
        </Card>
      </div>

      {(!ctx.platform || ctx.platform === "instagram") && (
        <Card>
          <CardHeader title="Recent Trial Reel experiments" subtitle="Trial Reels are shown to non-followers first; compare them at equal ages in the Laboratory."
            action={<ButtonLink href="/trials" variant="ghost"><FlaskConical className="size-3.5" /> Trial Reel Laboratory</ButtonLink>} />
          {trials.items.length ? (
            <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 xl:grid-cols-3">
              {trials.items.map((v) => <VideoTile key={v.id} v={v} stat={fmtNum(v.values.views)} statLabel="views" sub={v.values.shares !== null && v.values.shares !== undefined ? `${fmtNum(v.values.shares)} shares` : undefined} />)}
            </div>
          ) : <EmptyState compact title="No Trial Reels yet" />}
        </Card>
      )}
    </div>
  );
}

async function PlatformCompare({ accounts, ctx }: { accounts: Array<{ platform: string; handle: string; value: number | null }>; ctx: Awaited<ReturnType<typeof getCtx>> }) {
  const rows = await Promise.all(accounts.map(async (a) => ({ a, c: await cohort(ctx.start, ctx.end, a.platform as "instagram") })));
  if (!rows.length) return <EmptyState compact title="No accounts connected" />;
  return (
    <div className="overflow-x-auto scroll-area">
      <table className="data-table min-w-[640px]">
        <thead><tr><th>Platform</th><th className="r">Followers</th><th className="r">Posts</th><th className="r">Views on posts</th><th className="r">Median views</th><th className="r">Engagement rate</th><th className="r">Shares</th></tr></thead>
        <tbody>
          {rows.map(({ a, c }) => (
            <tr key={a.platform}>
              <td><span className="flex items-center gap-2"><PlatformIcon platform={a.platform} /> {PLATFORM_LABEL[a.platform]} <span className="text-faint">@{a.handle.replace(/^@/, "")}</span></span></td>
              <td className="r">{a.value === null ? <span className="text-faint">not observed</span> : fmtInt(a.value)}</td>
              <td className="r">{fmtInt(c.posts)}</td>
              <td className="r">{c.withViews ? fmtNum(c.views) : <span className="text-faint">—</span>}</td>
              <td className="r">{fmtNum(c.medianViews)}</td>
              <td className="r">{fmtPct(c.engagementRate)}</td>
              <td className="r">{a.platform === "youtube" ? <Badge title="YouTube Data API has no lifetime share count">n/a</Badge> : fmtNum(c.shares)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
