import { getCtx } from "../../../lib/context";
import { followDays, ownedAccounts } from "../../../lib/data/accounts";
import { getGoals, type GoalKey } from "../../../lib/data/settings";
import { PLATFORM_LABEL, fmtDate, fmtInt, fmtNum, fmtSigned } from "../../../lib/format";
import { ButtonLink, Card, CardHeader, EmptyState, Notice, PageHeader, Progress } from "../../../components/ui";
import { KpiCard } from "../../../components/kpi";
import { SwitchableChart } from "../../../components/charts/SwitchableChart";
import { Chart } from "../../../components/charts/Chart";
import { PlatformIcon } from "../../../components/platform";

export const metadata = { title: "Growth Intelligence" };
type SP = Promise<Record<string, string | string[] | undefined>>;
const DAY = 86_400_000;
const ms = (d: string) => Date.parse(`${d}T12:00:00Z`);

export default async function GrowthPage({ searchParams }: { searchParams: SP }) {
  const ctx = await getCtx(searchParams);
  const [accounts, { goals, saved }] = await Promise.all([ownedAccounts(), getGoals()]);
  const ig = accounts.find((a) => a.platform === "instagram");
  const days = ig ? await followDays(ig.id) : [];
  const good = days.filter((d) => !d.suspect);
  const withNet = good.filter((d) => d.net !== null);
  const last30 = withNet.slice(-30);
  const avgNet30 = last30.length ? last30.reduce((s, d) => s + (d.net as number), 0) / last30.length : null;
  const last7 = withNet.slice(-7);
  const avgNet7 = last7.length ? last7.reduce((s, d) => s + (d.net as number), 0) / last7.length : null;
  const sum = (xs: Array<number | null>) => xs.reduce<number>((s, x) => s + (x ?? 0), 0);
  const endDay = new Date(ctx.end.getTime() - 1).toISOString().slice(0, 10);
  const inRange = days.filter((d) => (!ctx.start || d.day >= ctx.start.toISOString().slice(0, 10)) && d.day <= endDay);
  const follows = sum(inRange.filter((d) => !d.suspect).map((d) => d.follows));
  const unf = inRange.filter((d) => d.unfollows !== null);
  const unfollows = sum(unf.map((d) => d.unfollows));
  const netIn = inRange.filter((d) => !d.suspect && d.net !== null);

  // Weekly / monthly net from days with both follows and unfollows; partial buckets are labelled.
  const bucket = (key: (d: string) => string) => {
    const m = new Map<string, { net: number; days: number }>();
    for (const d of withNet) { const k = key(d.day); const b = m.get(k) ?? { net: 0, days: 0 }; b.net += d.net as number; b.days++; m.set(k, b); }
    return [...m.entries()].sort();
  };
  const weekKey = (d: string) => { const t = new Date(`${d}T00:00:00Z`); const dow = (t.getUTCDay() + 6) % 7; return new Date(t.getTime() - dow * DAY).toISOString().slice(0, 10); };
  const weekly = bucket(weekKey);
  const monthly = bucket((d) => d.slice(0, 7));
  // 7-day rolling average of net (velocity), only where 7 consecutive days with net exist.
  const rolling: Array<[number, number | null]> = withNet.map((d, i) => {
    if (i < 6) return [ms(d.day), null];
    const win = withNet.slice(i - 6, i + 1);
    const span = (ms(win[6].day) - ms(win[0].day)) / DAY;
    return [ms(d.day), span === 6 ? win.reduce((s, x) => s + (x.net as number), 0) / 7 : null];
  });
  const dow = Array.from({ length: 7 }, (_, i) => {
    const ds = good.filter((d) => d.follows !== null && (new Date(`${d.day}T00:00:00Z`).getUTCDay() + 6) % 7 === i);
    return { label: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][i], follows: ds.length ? sum(ds.map((d) => d.follows)) / ds.length : null, n: ds.length };
  });
  const combined = accounts.reduce<number | null>((s, a) => (a.followers ? (s ?? 0) + a.followers.value : s), null);
  const current: Record<GoalKey, number | null> = {
    combined, instagram: ig?.followers?.value ?? null,
    tiktok: accounts.find((a) => a.platform === "tiktok")?.followers?.value ?? null, youtube: accounts.find((a) => a.platform === "youtube")?.followers?.value ?? null,
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Growth Intelligence" subtitle="Follower growth, velocity and goal tracking. Combined counts add platforms together and are not unique people."
        actions={<ButtonLink href="/settings#goals">Edit goals</ButtonLink>} />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <KpiCard label="Instagram followers" value={fmtInt(current.instagram)} compare={false} source={ig?.followers ? `Observed ${fmtDate(ig.followers.observedAt, true)}` : "Not observed"} />
        <KpiCard label={`Instagram follows · ${ctx.label}`} value={fmtInt(follows)} compare={false} source={`${inRange.filter((d) => !d.suspect && d.follows !== null).length} reported days; suspect days excluded`} />
        <KpiCard label={`Instagram unfollows · ${ctx.label}`} value={unf.length ? fmtInt(unfollows) : "—"} compare={false} source={unf.length ? `${unf.length} days with unfollow data (Instagram reports ~30 days)` : "Instagram hasn't reported unfollows for this period"} />
        <KpiCard label={`Instagram net · ${ctx.label}`} value={netIn.length ? fmtSigned(sum(netIn.map((d) => d.net))) : "—"} compare={false} source={`${netIn.length} days with both follows and unfollows`} />
        <KpiCard label="Instagram velocity (7-day avg net)" value={avgNet7 === null ? "—" : `${fmtSigned(Math.round(avgNet7))}/day`} compare={false} source={avgNet30 === null ? "" : `30-day average ${fmtSigned(Math.round(avgNet30))}/day`} />
      </div>

      <Card>
        <CardHeader title="Goals" subtitle={saved ? "Configured in Settings" : "Default goal (100,000). Set targets and dates in Settings."} />
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {ctx.platform && !goals[ctx.platform] && <p className="text-xs text-muted">No {PLATFORM_LABEL[ctx.platform]} goal is set. Add one in Settings.</p>}
          {(Object.keys(goals) as GoalKey[]).filter((k) => !ctx.platform || k === ctx.platform).map((k) => {
            const g = goals[k]!;
            const cur = current[k];
            const left = cur === null ? null : Math.max(0, g.target - cur);
            const daysLeft = g.by ? Math.ceil((new Date(g.by).getTime() - Date.now()) / DAY) : null;
            const required = left !== null && daysLeft && daysLeft > 0 ? left / daysLeft : null;
            const rate = k === "instagram" || (k === "combined" && accounts.length === 1) ? avgNet30 : null;
            const eta = left !== null && rate && rate > 0 ? new Date(Date.now() + (left / rate) * DAY) : null;
            return (
              <div key={k} className="min-w-0">
                <div className="mb-1.5 flex items-baseline justify-between gap-2">
                  <p className="flex items-center gap-1.5 text-sm font-medium">{k !== "combined" && <PlatformIcon platform={k} className="size-3.5" />}{k === "combined" ? "Combined followers + subscribers" : PLATFORM_LABEL[k]}</p>
                  <p className="num text-xs"><span className="font-semibold">{cur === null ? "—" : fmtInt(cur)}</span><span className="text-faint"> / {fmtInt(g.target)}</span></p>
                </div>
                <Progress value={cur === null ? 0 : (cur / g.target) * 100} label={`${k} goal progress`} />
                <dl className="mt-2 grid grid-cols-3 gap-2 text-xs">
                  <div><dt className="text-faint">Remaining</dt><dd className="num font-medium">{left === null ? "—" : fmtInt(left)}</dd></div>
                  <div><dt className="text-faint">Required rate</dt><dd className="num font-medium">{required === null ? (g.by ? "—" : "Set a date") : `${fmtNum(Math.ceil(required))}/day`}</dd></div>
                  <div><dt className="text-faint">Target date</dt><dd className="font-medium">{g.by ? fmtDate(g.by) : "None"}</dd></div>
                </dl>
                <p className="mt-2 text-2xs leading-relaxed text-faint">
                  {rate === null ? "Projection needs a daily net-growth history for this goal (Instagram only so far)."
                    : rate <= 0 ? `Conditional projection: at the last 30 days' average of ${fmtSigned(Math.round(rate))}/day, this goal is not reached. Growth needs to turn positive.`
                    : `Conditional projection: if the last 30 days' average of ${fmtSigned(Math.round(rate))}/day holds, the goal is reached around ${fmtDate(eta)}. This is not a forecast.`}
                </p>
              </div>
            );
          })}
        </div>
      </Card>

      {ig ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          <Card className="xl:col-span-8">
            <CardHeader title="Net growth" subtitle="Instagram, from days that report both follows and unfollows. Partial weeks/months show how many days they include." />
            <SwitchableChart options={[
              { key: "d", label: "Daily", chart: { label: "Daily net", series: [{ name: "Net", type: "bar", data: withNet.map((d) => [ms(d.day), d.net]), signed: true }, { name: "7-day average", data: rolling, color: "#fafafa" }], legend: true } },
              { key: "w", label: "Weekly", note: weekly.filter(([, b]) => b.days < 7).length ? "Weeks with fewer than 7 reported days are partial." : undefined,
                chart: { label: "Weekly net", x: "category", series: [{ name: "Net", type: "bar", data: weekly.map(([k, b]) => [`${k}${b.days < 7 ? ` (${b.days}d)` : ""}`, b.net]), signed: true }] } },
              { key: "m", label: "Monthly", chart: { label: "Monthly net", x: "category", series: [{ name: "Net", type: "bar", data: monthly.map(([k, b]) => [`${k} (${b.days}d)`, b.net]), signed: true }] } },
              { key: "fu", label: "Follows & unfollows", note: "Follows are available for ~90 days; unfollows only for the most recent ~30. Suspect days (reporting gap) are blank.",
                chart: { label: "Follows and unfollows", legend: true, zoom: days.length > 45, series: [
                  { name: "Follows", type: "bar", data: days.map((d) => [ms(d.day), d.suspect ? null : d.follows]), color: "#22c55e" },
                  { name: "Unfollows", type: "bar", data: days.map((d) => [ms(d.day), d.unfollows]), color: "#ef4444" },
                ] } },
            ]} />
          </Card>
          <Card className="xl:col-span-4">
            <CardHeader title="Historical pattern" subtitle="Average follows by weekday (UTC days, suspect days excluded)" />
            <Chart x="category" height={260} label="Average follows by weekday" series={[{ name: "Avg follows", type: "bar", data: dow.map((d) => [d.label, d.follows === null ? null : Math.round(d.follows)]), color: "#60a5fa" }]} />
            <p className="mt-2 text-2xs text-faint">Based on {fmtInt(good.filter((d) => d.follows !== null).length)} days.</p>
          </Card>
        </div>
      ) : <EmptyState title="No Instagram account connected" />}

      <Card>
        <CardHeader title="Observed follower counts by platform" subtitle="Each point is a real count from the platform API or import. Nothing is interpolated." />
        <Chart label="Observed follower counts" legend height={260} emptyText="No follower counts observed yet." series={accounts.map((a) => ({
          name: PLATFORM_LABEL[a.platform], symbols: true, data: a.followerHistory.map((h) => [new Date(h.observedAt).getTime(), h.value] as [number, number]),
          color: a.platform === "instagram" ? "#e1306c" : a.platform === "tiktok" ? "#25f4ee" : "#ff0033",
        }))} />
      </Card>
      {days.some((d) => d.suspect) && <Notice tone="warn">{days.filter((d) => d.suspect).length} Instagram days are flagged suspect (reporting gap and backfill around Nov 2–11). They stay stored but are excluded from totals and charts. See Data Quality.</Notice>}
    </div>
  );
}
