import { accountCards, dataQualityOpen, openAlerts } from "../../lib/queries";
import { PLATFORM_LABEL, ago, fmtDate } from "../../lib/format";
import { Card, Metric, StatusPill } from "../../lib/ui";

export default async function Overview({ searchParams }: { searchParams: Promise<{ denied?: string }> }) {
  const [accounts, alerts, dq, sp] = await Promise.all([accountCards(), openAlerts(), dataQualityOpen(), searchParams]);
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Overview</h1>
        <p className="text-sm text-muted">Live data only. Values marked <sup>p</sup> are provisional, <sup>e</sup> estimated. Hover any number for its source.</p>
      </header>
      {sp.denied && <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn">Your role doesn&apos;t have access to that page.</p>}

      {accounts.length === 0 ? (
        <Card><p className="text-muted">No accounts connected yet.</p></Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-3">
          {accounts.map((a) => (
            <Card key={a.id}>
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-xs uppercase tracking-wider text-muted">{PLATFORM_LABEL[a.platform]}</p>
                  <p className="font-medium">@{a.handle.replace(/^@/, "")}</p>
                </div>
                <div className="flex flex-wrap justify-end gap-1">
                  {a.integrations.length ? a.integrations.map((i) => <StatusPill key={i.provider} status={i.status} />) : <StatusPill status="not_configured" />}
                </div>
              </div>
              <dl className="mt-4 grid grid-cols-3 gap-2 text-sm">
                <div><dt className="text-muted">{a.platform === "youtube" ? "Subscribers" : "Followers"}</dt><dd className="text-xl font-semibold"><Metric v={a.followers} /></dd></div>
                <div><dt className="text-muted">Posts tracked</dt><dd className="text-xl font-semibold tabular">{a.posts.toLocaleString("en-US")}</dd></div>
                {a.platform === "instagram" && <div><dt className="text-muted">Trial Reels</dt><dd className="text-xl font-semibold tabular">{a.trialReels.toLocaleString("en-US")}</dd></div>}
              </dl>
              <p className="mt-3 text-xs text-muted">Last data {ago(a.lastObservation)}</p>
            </Card>
          ))}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Open alerts">
          {alerts.length === 0 ? <p className="text-sm text-muted">None.</p> : (
            <ul className="space-y-2 text-sm">
              {alerts.map((al) => (
                <li key={al.id} className="flex justify-between gap-3">
                  <span><span className={al.severity === "critical" ? "text-oxblood-bright" : "text-warn"}>●</span> {al.title}</span>
                  <span className="shrink-0 text-muted">{fmtDate(al.firedAt, true)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Data quality">
          <p className="text-sm">{dq === 0 ? "No open issues." : `${dq} open issue${dq === 1 ? "" : "s"} flagged by importers (e.g. suspect follower days).`}</p>
        </Card>
      </div>
    </div>
  );
}
