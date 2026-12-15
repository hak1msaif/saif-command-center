import { ownedAccounts, distributions, type DistRow } from "../../../lib/data/accounts";
import { fmtDate, fmtInt, fmtPct } from "../../../lib/format";
import { Card, CardHeader, EmptyState, Notice, PageHeader } from "../../../components/ui";
import { Chart } from "../../../components/charts/Chart";
import { PlatformIcon } from "../../../components/platform";

export const metadata = { title: "Audience Insights" };

const AUD = [
  { metric: "account_follower_demographics", label: "Followers", note: "Instagram followers, last 90 days" },
  { metric: "account_engaged_audience_demographics", label: "Engaged audience", note: "Accounts that engaged, this month" },
] as const;

function Bars({ rows, dim, total, max = 10 }: { rows: DistRow[]; dim: string; total?: number; max?: number }) {
  const r = rows.filter((x) => x.breakdown[dim]).sort((a, b) => b.value - a.value).slice(0, max);
  if (!r.length) return <p className="text-xs text-faint">Not reported.</p>;
  const top = r[0].value;
  const isPct = r[0].breakdown.measure === "share_pct";
  return (
    <ul className="space-y-1.5">
      {r.map((x) => {
        const share = isPct ? x.value : total ? (x.value / total) * 100 : null;
        return (
          <li key={x.breakdown[dim]} className="grid grid-cols-[minmax(0,7rem)_1fr_auto] items-center gap-2 text-xs">
            <span className="truncate capitalize text-muted" title={x.breakdown[dim]}>{x.breakdown[dim]}</span>
            <span className="h-2 overflow-hidden rounded-full bg-white/5"><span className="block h-full rounded-full bg-accent/80" style={{ width: `${(x.value / top) * 100}%` }} /></span>
            <span className="num w-20 text-right">{isPct ? fmtPct(x.value) : fmtInt(x.value)}{!isPct && share !== null && <span className="text-faint"> · {share.toFixed(0)}%</span>}</span>
          </li>
        );
      })}
    </ul>
  );
}

export default async function AudiencePage() {
  const accounts = await ownedAccounts("instagram");
  const ig = accounts[0];
  const dist = ig ? await distributions(ig.id) : [];
  const online = dist.filter((d) => d.metric === "account_online_followers").sort((a, b) => a.breakdown.hour_local.localeCompare(b.breakdown.hour_local));
  const best = [...online].sort((a, b) => b.value - a.value).slice(0, 3).map((o) => o.breakdown.hour_local);
  return (
    <div className="space-y-4">
      <PageHeader title="Audience Insights" subtitle="Who follows and engages, where authorized by the platform. Instagram only provides demographics for accounts with enough followers." />
      {!dist.length ? <EmptyState title="No audience data yet">Instagram demographics arrive with the account insights sync or a Buzzfy import. TikTok and YouTube demographics need APIs that aren&apos;t connected yet.</EmptyState> : (
        <>
          <Card>
            <CardHeader title={<span className="flex items-center gap-2"><PlatformIcon platform="instagram" /> When followers are online</span>}
              subtitle={online[0] ? `Average followers online per hour (${online[0].breakdown.timezone}), ${fmtDate(online[0].start)} → ${fmtDate(online[0].end)}` : undefined} />
            <Chart x="category" height={240} label="Followers online by hour" series={[{ name: "Followers online", type: "bar", data: online.map((o) => [o.breakdown.hour_local, o.value]), color: "#60a5fa" }]} />
            {best.length > 0 && <p className="mt-2 text-xs text-muted">Highest activity: <b className="text-ink">{best.join(", ")}</b>. Useful for scheduling regular posts; Trial Reels reach non-followers, so follower activity matters less for them.</p>}
          </Card>
          {AUD.map((a) => {
            const rows = dist.filter((d) => d.metric === a.metric);
            if (!rows.length) return null;
            const ageTotal = rows.filter((r) => r.breakdown.age).reduce((s, r) => s + r.value, 0);
            return (
              <Card key={a.metric}>
                <CardHeader title={a.label} subtitle={`${a.note} · observed ${fmtDate(rows[0].observedAt)}`} />
                <div className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-4">
                  <div><p className="mb-2 text-xs font-medium">Age</p><Bars rows={rows} dim="age" total={ageTotal} /></div>
                  <div><p className="mb-2 text-xs font-medium">Gender</p><Bars rows={rows} dim="gender" /></div>
                  <div><p className="mb-2 text-xs font-medium">Top countries</p><Bars rows={rows} dim="country" total={ageTotal} /></div>
                  <div><p className="mb-2 text-xs font-medium">Top cities</p><Bars rows={rows} dim="city" total={ageTotal} /></div>
                </div>
                <p className="mt-3 text-2xs text-faint">Country and city shares use the age total as the denominator; Instagram lists only the top 20 of each, so shares don&apos;t add to 100%.</p>
              </Card>
            );
          })}
          <Notice tone="neutral">TikTok and YouTube demographics aren&apos;t shown: TikTok&apos;s Display API has none, and YouTube demographics aren&apos;t collected by the current connector yet.</Notice>
        </>
      )}
    </div>
  );
}
