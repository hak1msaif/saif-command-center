import { accountCards, dataQualityOpen, openAlerts, syncJobs } from "../../lib/queries";
import { PLATFORM_LABEL, ago, fmtDate } from "../../lib/format";
import { Card, Metric, StatusPill } from "../../lib/ui";

export default async function Overview({ searchParams }: { searchParams: Promise<{ denied?: string }> }) {
  const [accounts, alerts, dq, jobs, sp] = await Promise.all([accountCards(), openAlerts(), dataQualityOpen(), syncJobs(), searchParams]);
  const evaluable = accounts.some((a) => a.integrations.some((i) => i.status === "active"));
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
          {alerts.length === 0 ? <p className="text-sm text-muted">{evaluable ? "None." : "No alerts, but no platform connection is active yet."}</p> : (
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
          {!evaluable ? (
            <p className="text-sm text-warn">Can&apos;t be evaluated yet: no platform connection is active.</p>
          ) : (
            <p className="text-sm">{dq === 0 ? "No issues detected by the importers and sync checks run so far." : `${dq} open issue${dq === 1 ? "" : "s"} flagged (e.g. suspect follower days in the Buzzfy history).`}</p>
          )}
        </Card>
      </div>

      <Card title="Data synchronization">
        {jobs.length === 0 ? <p className="text-sm text-warn">The sync worker hasn&apos;t reported yet.</p> : (
          <table className="w-full text-sm">
            <thead className="text-left text-muted"><tr><th className="py-1 font-normal">Job</th><th className="py-1 font-normal">Last run</th><th className="py-1 font-normal">Last success</th><th className="py-1 font-normal">Status</th></tr></thead>
            <tbody>
              {jobs.map((j) => {
                const stale = !j.lastOkAt || Date.now() - new Date(j.lastOkAt).getTime() > (j.job.includes("hourly") ? 3 : 30) * 3_600_000;
                return (
                  <tr key={j.job} className="border-t border-line align-top">
                    <td className="py-1.5">{j.job}</td>
                    <td className="py-1.5 text-muted">{fmtDate(j.lastAt, true)}</td>
                    <td className="py-1.5 text-muted">{j.lastOkAt ? fmtDate(j.lastOkAt, true) : "never"}</td>
                    <td className="py-1.5">
                      {!j.ok ? <span className="text-warn">Failed: {j.error}</span>
                        : j.message === "job skipped" ? <span className="text-muted">Not configured</span>
                        : stale ? <span className="text-warn">Stale</span>
                        : <span className="text-good">OK</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
