import { googleConfig, redirectUri, tiktokConfig } from "../../../lib/oauth";
import { requireUser } from "../../../lib/session";
import { integrations, quotaToday } from "../../../lib/queries";
import { PLATFORM_LABEL, ago, fmtDate } from "../../../lib/format";
import { Card, StatusPill } from "../../../lib/ui";

const MESSAGES: Record<string, string> = {
  state_mismatch: "Sign-in didn't match the request that started it. Try again.",
  sign_in_expired: "The sign-in took too long. Try again.",
  access_denied: "Access wasn't granted on the platform's consent screen.",
  tiktok_exchange_failed: "TikTok rejected the sign-in. Check the redirect URI is registered exactly as shown below.",
  google_exchange_failed: "Google rejected the sign-in. Check the redirect URI is registered exactly as shown below.",
  tiktok_not_configured: "TikTok app keys aren't set on the server.",
  google_not_configured: "Google app keys aren't set on the server.",
  server_missing_encryption_key: "The server has no token encryption key, so tokens can't be stored safely.",
};

export default async function IntegrationsPage({ searchParams }: { searchParams: Promise<{ connected?: string; error?: string }> }) {
  const user = await requireUser("admin");
  const [rows, quota, sp] = await Promise.all([integrations(), quotaToday(), searchParams]);
  const connectors = [
    { id: "tiktok", label: "TikTok", ready: !!tiktokConfig(), note: "Profile stats and public counters per video (Display API)." },
    { id: "google", label: "YouTube", ready: !!googleConfig(), note: "Channel, uploads, and daily Analytics per video. Read-only." },
  ];
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Integrations</h1>
        <p className="text-sm text-muted">Connection health, token lifetimes and API budgets. Tokens are stored encrypted and never shown.</p>
      </header>
      {sp.connected && <p className="rounded-md border border-good/40 bg-good/10 px-3 py-2 text-sm text-good">Connected {sp.connected === "youtube" ? "YouTube" : "TikTok"}. The first sync runs within the hour.</p>}
      {sp.error && <p className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn">{MESSAGES[sp.error] ?? `Sign-in failed (${sp.error}).`}</p>}
      {user.role === "owner" && (
        <div className="grid gap-4 md:grid-cols-2">
          {connectors.map((c) => (
            <Card key={c.id} title={`Connect ${c.label}`}>
              <p className="text-sm text-muted">{c.note}</p>
              <p className="mt-2 break-all text-xs text-muted">Redirect URI to register: <code className="text-ink">{redirectUri(c.id as "tiktok" | "google")}</code></p>
              {c.ready
                ? <a href={`/api/auth/${c.id}/start`} className="mt-3 inline-block rounded-md bg-oxblood px-3 py-1.5 text-sm font-medium hover:bg-oxblood-bright">Sign in with {c.label}</a>
                : <p className="mt-3 text-sm text-warn">App keys not set on the server.</p>}
            </Card>
          ))}
        </div>
      )}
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
