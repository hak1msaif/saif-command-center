import { requireUser } from "../../../lib/session";
import { integrations, quotaToday } from "../../../lib/queries";
import { PLATFORM_LABEL, ago, fmtDate } from "../../../lib/format";
import { Card, StatusPill } from "../../../lib/ui";

export default async function IntegrationsPage() {
  await requireUser("admin");
  const [rows, quota] = await Promise.all([integrations(), quotaToday()]);
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Integrations</h1>
        <p className="text-sm text-muted">Connection health, token lifetimes and API budgets. Tokens are stored encrypted and never shown.</p>
      </header>
      <div className="overflow-x-auto rounded-xl border border-line">
        <table className="w-full text-sm">
          <thead className="bg-charcoal text-left text-muted">
            <tr>{["Account", "Provider", "Status", "Token", "Last sync", "Scopes", "Last error"].map((h) => <th key={h} className="px-3 py-2 font-normal">{h}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-line align-top">
                <td className="px-3 py-2">{PLATFORM_LABEL[r.platform]} <span className="text-muted">@{r.handle.replace(/^@/, "")}</span></td>
                <td className="px-3 py-2 text-muted">{r.provider} {r.apiVersion}</td>
                <td className="px-3 py-2"><StatusPill status={r.status} /></td>
                <td className="px-3 py-2 text-muted">
                  {!r.hasToken ? "env / none stored" : r.accessExpiresAt ? `access until ${fmtDate(r.accessExpiresAt, true)}` : "no expiry"}
                  {r.refreshExpiresAt && <div>sign-in valid until {fmtDate(r.refreshExpiresAt)}</div>}
                </td>
                <td className="px-3 py-2 text-muted">{ago(r.lastSyncAt)}</td>
                <td className="max-w-xs px-3 py-2 text-xs text-muted">{r.scopes.join(", ") || "—"}</td>
                <td className="max-w-sm px-3 py-2 text-xs text-warn">{r.lastError ?? ""}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={7} className="px-3 py-8 text-center text-muted">No integrations yet.</td></tr>}
          </tbody>
        </table>
      </div>
      <Card title="API budget (current windows)">
        {quota.length === 0 ? <p className="text-sm text-muted">No usage recorded yet.</p> : (
          <ul className="space-y-2 text-sm">
            {quota.map((q) => {
              const pct = Math.min(100, Math.round((q.used / q.limit) * 100));
              return (
                <li key={`${q.provider}-${q.windowKind}`}>
                  <div className="flex justify-between"><span>{q.provider} · per {q.windowKind}</span><span className="tabular text-muted">{q.used.toLocaleString("en-US")} / {q.limit.toLocaleString("en-US")}</span></div>
                  <div className="mt-1 h-1.5 rounded bg-line"><div className={`h-1.5 rounded ${pct > 80 ? "bg-warn" : "bg-good"}`} style={{ width: `${pct}%` }} /></div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
