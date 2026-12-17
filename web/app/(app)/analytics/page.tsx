import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { ctxQuery, getCtx } from "../../../lib/context";
import { ownedAccounts } from "../../../lib/data/accounts";
import { cohort, weeklyPublishing } from "../../../lib/data/overview";
import { accountConnections, CONN_LABEL, CONN_TONE } from "../../../lib/data/integrations";
import { PLATFORM_LABEL, ago, fmtInt, fmtNum, fmtPct } from "../../../lib/format";
import { Badge, Card, CardHeader, EmptyState, PageHeader } from "../../../components/ui";
import { SwitchableChart } from "../../../components/charts/SwitchableChart";
import { PlatformIcon } from "../../../components/platform";

export const metadata = { title: "All Platforms" };
type SP = Promise<Record<string, string | string[] | undefined>>;
const COLOR: Record<string, string> = { instagram: "#e1306c", tiktok: "#25f4ee", youtube: "#ff0033" };

export default async function AllPlatforms({ searchParams }: { searchParams: SP }) {
  const ctx = await getCtx(searchParams);
  const [accounts, conns] = await Promise.all([ownedAccounts(), accountConnections()]);
  const rows = await Promise.all(accounts.map(async (a) => ({
    a, c: await cohort(ctx.start, ctx.end, a.platform), w: await weeklyPublishing(ctx.start, ctx.end, a.platform), conn: conns.find((x) => x.accountId === a.id),
  })));
  const weeks = [...new Set(rows.flatMap((r) => r.w.map((w) => w.wk)))].sort((x, y) => x - y);
  const q = ctxQuery({ ...ctx, platform: null });
  return (
    <div className="space-y-4">
      <PageHeader title="All Platforms" subtitle={`${ctx.label} · each platform's own metrics side by side. Totals across platforms are not unique people.`} />
      {!rows.length ? <EmptyState title="No accounts connected" /> : (
        <>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {rows.map(({ a, c, conn }) => (
              <Link key={a.id} href={`/analytics/${a.platform}${q}`} className="group rounded-xl border border-line bg-card p-4 hover:border-line-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-white/5"><PlatformIcon platform={a.platform} className="size-5" /></span>
                    <div className="min-w-0"><p className="text-sm font-semibold">{PLATFORM_LABEL[a.platform]}</p><p className="truncate text-xs text-muted">@{a.handle.replace(/^@/, "")}</p></div>
                  </div>
                  {conn && <Badge tone={CONN_TONE[conn.state]} dot>{CONN_LABEL[conn.state].split(",")[0]}</Badge>}
                </div>
                <dl className="mt-4 grid grid-cols-3 gap-2">
                  <div className="min-w-0"><dt className="text-2xs text-faint">{a.platform === "youtube" ? "Subscribers" : "Followers"}</dt><dd className="num truncate text-lg font-semibold">{a.followers ? fmtNum(a.followers.value) : "—"}</dd></div>
                  <div className="min-w-0"><dt className="text-2xs text-faint">Posts in period</dt><dd className="num truncate text-lg font-semibold">{fmtInt(c.posts)}</dd></div>
                  <div className="min-w-0"><dt className="text-2xs text-faint">Median views</dt><dd className="num truncate text-lg font-semibold">{fmtNum(c.medianViews)}</dd></div>
                </dl>
                <p className="mt-3 flex items-center justify-between text-2xs text-faint"><span>Last data {ago(a.lastObservation)}</span><span className="flex items-center gap-1 text-muted group-hover:text-ink">Open dashboard <ArrowRight className="size-3" /></span></p>
              </Link>
            ))}
          </div>
          <Card>
            <CardHeader title="Platform comparison over time" subtitle="By publish week" />
            <SwitchableChart options={[
              { key: "p", label: "Posts per week", chart: { label: "Posts per week by platform", legend: true, series: rows.map(({ a, w }) => ({ name: PLATFORM_LABEL[a.platform], type: "bar" as const, stack: "s", color: COLOR[a.platform], data: weeks.map((wk) => { const f = w.find((x) => x.wk === wk); return [wk, f ? f.regular + f.trial + f.unclassified : 0] as [number, number]; }) })) } },
              { key: "m", label: "Median views per post", chart: { label: "Median views by platform", legend: true, series: rows.map(({ a, w }) => ({ name: PLATFORM_LABEL[a.platform], color: COLOR[a.platform], symbols: true, data: w.map((x) => [x.wk, x.medianViews] as [number, number | null]) })) } },
              { key: "e", label: "Engagement rate", chart: { label: "Engagement rate by platform", unit: "pct", legend: true, series: rows.map(({ a, w }) => ({ name: PLATFORM_LABEL[a.platform], color: COLOR[a.platform], symbols: true, data: w.map((x) => [x.wk, x.engRate] as [number, number | null]) })) } },
            ]} />
          </Card>
          <Card pad={false}>
            <div className="overflow-x-auto scroll-area">
              <table className="data-table min-w-[760px]">
                <thead><tr><th>Platform</th><th className="r">Followers</th><th className="r">Posts</th><th className="r">Views on posts</th><th className="r">Median views</th><th className="r">Engagement rate</th><th className="r">Shares</th><th className="r">Saves</th><th className="r">Avg watch</th></tr></thead>
                <tbody>
                  {rows.map(({ a, c }) => (
                    <tr key={a.id}>
                      <td><span className="flex items-center gap-2"><PlatformIcon platform={a.platform} />{PLATFORM_LABEL[a.platform]}</span></td>
                      <td className="r">{a.followers ? fmtInt(a.followers.value) : "—"}</td><td className="r">{fmtInt(c.posts)}</td><td className="r">{fmtNum(c.views)}</td>
                      <td className="r">{fmtNum(c.medianViews)}</td><td className="r">{fmtPct(c.engagementRate)}</td>
                      <td className="r">{a.platform === "youtube" ? <span className="text-faint" title="Not provided by the YouTube Data API">n/a</span> : fmtNum(c.shares)}</td>
                      <td className="r">{a.platform !== "instagram" ? <span className="text-faint" title="Only Instagram reports saves">n/a</span> : fmtNum(c.saves)}</td>
                      <td className="r">{a.platform !== "instagram" ? <span className="text-faint" title="Not collected for this platform">n/a</span> : c.avgWatchMs ? `${(c.avgWatchMs / 1000).toFixed(1)}s` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
