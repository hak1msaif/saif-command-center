import { RefreshCw, Link2, ChevronDown, Send } from "lucide-react";
import { TIKTOK_PUBLISH_SCOPE } from "../../../../src/connectors/tiktok";
import { GOOGLE_UPLOAD_SCOPE } from "../../../../src/connectors/youtube";
import { googleConfig, redirectUri, tiktokConfig } from "../../../lib/oauth";
import { requireUser } from "../../../lib/session";
import { accountConnections, jobStatuses, jobHealth, cadenceText, quotaWindows, CONN_LABEL, CONN_TONE, JOB_HEALTH_LABEL, JOB_HEALTH_TONE, PROVIDER_JOBS, type AccountConnection, type JobStatus } from "../../../lib/data/integrations";
import { PLATFORM_LABEL, ago, fmtDate, fmtInt } from "../../../lib/format";
import { Badge, Card, CardHeader, Notice, PageHeader, Progress, buttonCls } from "../../../components/ui";
import { PlatformIcon } from "../../../components/platform";
import { requestSync } from "./actions";

export const metadata = { title: "Integrations" };

const MESSAGES: Record<string, string> = {
  state_mismatch: "Sign-in didn't match the request that started it. Try again.",
  sign_in_expired: "The sign-in took too long. Try again.",
  access_denied: "Access wasn't granted on the platform's consent screen.",
  tiktok_exchange_failed: "TikTok rejected the sign-in. Check the redirect URI is registered exactly as shown in technical details.",
  google_exchange_failed: "Google rejected the sign-in. Check the redirect URI is registered exactly as shown in technical details.",
  tiktok_not_configured: "TikTok app keys aren't set on the server.",
  google_not_configured: "Google app keys aren't set on the server.",
  server_missing_encryption_key: "The server has no token encryption key, so tokens can't be stored safely.",
  unknown_job: "Unknown sync job.",
};
const OAUTH: Record<string, "tiktok" | "google" | null> = { instagram: null, tiktok: "tiktok", youtube: "google" };
const NOTE: Record<string, string> = {
  instagram: "Media, insights and account totals via the Instagram API. Hourly for the newest 50 posts, daily for 200, full catalog daily.",
  tiktok: "Profile stats and public counters per video via the Display API every 6 hours; full video catalog daily.",
  youtube: "Channel, uploads and each video's full daily Analytics history, every 6 hours. Read-only.",
};

type SP = Promise<Record<string, string | undefined>>;

export default async function IntegrationsPage({ searchParams }: { searchParams: SP }) {
  const user = await requireUser("admin");
  const [conns, quota, sp, jobs] = await Promise.all([accountConnections(), quotaWindows(), searchParams, jobStatuses()]);
  const missing = (["instagram", "tiktok", "youtube"] as const).filter((p) => !conns.some((c) => c.platform === p));
  const ready = { tiktok: !!tiktokConfig(), google: !!googleConfig() };
  const contradictions = conns.filter((c) => c.state === "awaiting_first_sync" || (c.state === "sync_failed" && c.records === 0));
  return (
    <div className="space-y-4">
      <PageHeader title="Integrations" subtitle="Account connections, sync health and API budgets. Tokens are stored encrypted and never displayed." />
      {sp.connected && <Notice tone="good">Connected {sp.connected === "youtube" ? "YouTube" : "TikTok"}. The worker starts the first sync within minutes.</Notice>}
      {sp.requested && <Notice tone="info">Sync requested for <b>{sp.requested}</b>. The worker picks it up on its next check (about a minute); refresh to see the result.</Notice>}
      {sp.error && <Notice tone="warn">{MESSAGES[sp.error] ?? `Sign-in failed (${sp.error}).`}</Notice>}
      {contradictions.length > 0 && (
        <Notice tone="info">
          A job that runs successfully is not the same as data arriving. {contradictions.map((c) => PLATFORM_LABEL[c.platform]).join(" and ")} {contradictions.length === 1 ? "is" : "are"} signed in but{" "}
          {contradictions.every((c) => c.state === "awaiting_first_sync") ? "hasn't completed a first sync yet, so no data is shown." : "no records have been imported yet."} Each card shows records actually imported.
        </Notice>
      )}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {conns.map((c) => <AccountCard key={c.accountId} c={c} owner={user.role === "owner"} oauthReady={OAUTH[c.platform] ? ready[OAUTH[c.platform]!] : false} />)}
        {missing.map((p) => (
          <Card key={p} className="flex flex-col">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5"><span className="flex size-10 items-center justify-center rounded-lg bg-white/5"><PlatformIcon platform={p} className="size-5" /></span>
                <div><p className="text-sm font-semibold">{PLATFORM_LABEL[p]}</p><p className="text-xs text-muted">Not connected</p></div></div>
              <Badge tone="neutral" dot>{CONN_LABEL.disconnected}</Badge>
            </div>
            <p className="mt-3 flex-1 text-xs text-muted">{NOTE[p]}</p>
            {user.role === "owner" && OAUTH[p] && (ready[OAUTH[p]!]
              ? <a href={`/api/auth/${OAUTH[p]}/start`} className={`${buttonCls("primary")} mt-4 w-fit`}><Link2 className="size-3.5" /> Connect {PLATFORM_LABEL[p]}</a>
              : <p className="mt-4 text-xs text-warn">App keys aren&apos;t set on the server.</p>)}
          </Card>
        ))}
      </div>
      <Card>
        <CardHeader title="Background jobs" subtitle="Each scheduled collection job and how its latest run went"
          info="Successful: every item collected. Partial: the run finished but some items failed. Stale: no successful run within the job's schedule plus a grace period. Failed: the latest run stopped with an error." />
        {jobs.length === 0 ? <p className="text-xs text-muted">No job runs recorded yet.</p> : (
          <div className="scroll-area overflow-x-auto">
            <table className="data-table min-w-[720px]">
              <thead><tr><th>Job</th><th>Status</th><th>Runs every</th><th>Last run</th><th>Last success</th><th>Detail</th></tr></thead>
              <tbody>{jobs.map((j) => <JobRow key={j.job} j={j} />)}</tbody>
            </table>
          </div>
        )}
      </Card>
      <Card>
        <CardHeader title="API budget (current windows)" subtitle="Usage the connectors have recorded against each platform's limits" />
        {quota.length === 0 ? <p className="text-xs text-muted">No usage recorded in the last two days.</p> : (
          <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {quota.map((q) => {
              const pct = Math.min(100, (q.used / q.limit) * 100);
              return (
                <li key={`${q.provider}-${q.windowKind}`} className="text-xs">
                  <div className="mb-1 flex justify-between gap-2"><span className="truncate">{q.provider} · per {q.windowKind}</span><span className="num text-muted">{fmtInt(q.used)} / {fmtInt(q.limit)}</span></div>
                  <Progress value={pct} tone={pct > 80 ? "warn" : "good"} label={`${q.provider} budget`} />
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}

function AccountCard({ c, owner, oauthReady }: { c: AccountConnection; owner: boolean; oauthReady: boolean }) {
  const oauth = OAUTH[c.platform];
  const jobs = [...new Set(c.providers.flatMap((p) => PROVIDER_JOBS[p.provider]?.jobs ?? []))];
  const jobRows = c.providers.flatMap((p) => p.jobs).filter((j, i, a) => a.findIndex((x) => x.job === j.job) === i);
  const scopes = [...new Set(c.providers.flatMap((p) => p.scopes))];
  const tokenExpiry = c.providers.map((p) => p.refreshExpiresAt ?? p.accessExpiresAt).filter(Boolean).sort()[0];
  const failures = Math.max(0, ...c.providers.map((p) => p.consecutiveFailures));
  const health = c.state === "synced" ? (failures ? "Degraded" : "Healthy") : c.state === "awaiting_first_sync" ? "Pending" : c.state === "stale" ? "Delayed" : "Needs attention";
  return (
    <Card className="flex flex-col">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-white/5"><PlatformIcon platform={c.platform} className="size-5" /></span>
          <div className="min-w-0"><p className="text-sm font-semibold">{PLATFORM_LABEL[c.platform]}</p><p className="truncate text-xs text-muted">@{c.handle.replace(/^@/, "")}{c.displayName && c.displayName !== c.handle ? ` · ${c.displayName}` : ""}</p></div>
        </div>
        <Badge tone={CONN_TONE[c.state]} dot>{CONN_LABEL[c.state]}</Badge>
      </div>
      <p className="mt-3 text-xs leading-relaxed text-muted">{c.reason}</p>
      <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-xs">
        <div><dt className="text-faint">Authorization</dt><dd className="mt-0.5">{c.state === "auth_expired" ? <span className="text-bad">Expired</span> : c.providers.length ? (tokenExpiry ? `Valid until ${fmtDate(tokenExpiry)}` : "Valid, no expiry") : "None"}</dd></div>
        <div><dt className="text-faint">Last successful collection</dt><dd className="mt-0.5">{c.lastSuccess ? <span title={fmtDate(c.lastSuccess, true)}>{ago(c.lastSuccess)}</span> : "Never"}</dd></div>
        <div><dt className="text-faint">Records imported (API)</dt><dd className="num mt-0.5">{fmtInt(c.records)} <span className="text-faint">· {fmtInt(c.posts)} posts</span></dd></div>
        <div><dt className="text-faint">Connection health</dt><dd className="mt-0.5">{health}{failures ? <span className="text-warn"> · {failures} failed in a row</span> : ""}</dd></div>
        {c.importedRecords > 0 && <div className="col-span-2"><dt className="text-faint">Historical import</dt><dd className="num mt-0.5">{fmtInt(c.importedRecords)} records from Buzzfy export{c.lastImportAt ? `, ${fmtDate(c.lastImportAt)}` : ""}</dd></div>}
      </dl>
      <div className="mt-4">
        <p className="mb-1.5 text-xs text-faint">Permissions</p>
        {scopes.length ? <div className="flex flex-wrap gap-1">{scopes.map((s) => <Badge key={s} className="max-w-full truncate font-mono !text-[10px]" title={s}>{s.replace(/^https:\/\/www\.googleapis\.com\/auth\//, "")}</Badge>)}</div>
          : <p className="text-xs text-muted">{c.platform === "instagram" ? "Server-managed system token (scopes checked by the Instagram live check)." : "No scopes recorded."}</p>}
      </div>
      <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-4">
        {jobs.map((j) => (
          <form key={j} action={requestSync}>
            <input type="hidden" name="job" value={j} />
            <button className={buttonCls("secondary")} disabled={c.state === "auth_expired" || c.state === "disconnected"} title={`Ask the worker to run ${j} now`}><RefreshCw className="size-3.5" /> Sync {j.includes(":") ? j.split(":")[1] : "now"}</button>
          </form>
        ))}
        {owner && oauth && (oauthReady
          ? <a href={`/api/auth/${oauth}/start`} className={buttonCls(c.state === "auth_expired" || c.state === "disconnected" ? "primary" : "ghost")}><Link2 className="size-3.5" /> Reconnect</a>
          : <span className="text-xs text-warn">App keys not set on the server</span>)}
        {owner && oauth && oauthReady && c.providers.length > 0 && (c.platform === "tiktok" || c.platform === "youtube") && (
          scopes.includes(c.platform === "tiktok" ? TIKTOK_PUBLISH_SCOPE : GOOGLE_UPLOAD_SCOPE)
            ? <Badge tone="good" className="self-center" title="This sign-in includes permission to post">Posting allowed</Badge>
            : <a href={`/api/auth/${oauth}/start?publish=1`} className={buttonCls("secondary")} title="Sign in again and grant permission to post. Nothing is posted without your approval of each post."><Send className="size-3.5" /> Allow posting</a>
        )}
        {c.platform === "instagram" && <span className="self-center text-2xs text-faint">Instagram uses a server-managed token; reconnecting is done in Meta settings.</span>}
      </div>
      <details className="group mt-4 rounded-lg border border-line bg-sidebar">
        <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 text-xs text-muted hover:text-ink">Technical details <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" /></summary>
        <div className="space-y-3 border-t border-line p-3 text-2xs text-muted">
          {c.providers.map((p) => (
            <div key={p.id} className="space-y-0.5">
              <p className="font-medium text-ink">{p.providerLabel} <span className="font-normal text-faint">{p.apiVersion ?? ""}</span></p>
              <p>DB status: <code>{p.status}</code> · state: {CONN_LABEL[p.state]} · stored token: {p.hasToken ? "yes (encrypted)" : "no (env)"}</p>
              <p>Access expires: {fmtDate(p.accessExpiresAt, true)} · sign-in expires: {fmtDate(p.refreshExpiresAt, true)}</p>
              <p className="num">Records: {fmtInt(p.records)} observations across {fmtInt(p.publicationsSeen)} posts · last record {ago(p.lastRecordAt)}</p>
              {p.lastError && <p className="break-words text-warn">Last error: {p.lastError}</p>}
            </div>
          ))}
          {jobRows.length > 0 && (
            <table className="w-full">
              <thead><tr className="text-left text-faint"><th className="py-1 font-normal">Job</th><th className="py-1 font-normal">Last run</th><th className="py-1 font-normal">Outcome</th><th className="py-1 font-normal">Last success</th></tr></thead>
              <tbody>{jobRows.map((j) => (
                <tr key={j.job} className="border-t border-line align-top">
                  <td className="py-1 pr-2 font-mono">{j.job}</td><td className="py-1 pr-2">{ago(j.lastAt)}</td>
                  <td className="py-1 pr-2">{JOB_HEALTH_LABEL[jobHealth(j)]}{j.outcome === "partial" ? ` (${j.failures} failed)` : j.outcome === "skipped" ? ` (${j.reason ?? "not configured"})` : ""}</td>
                  <td className="py-1">{j.lastOkAt ? ago(j.lastOkAt) : "never"}{j.requestedAt && j.requestedAt > j.lastAt ? " · sync requested" : ""}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {oauth && <p className="break-all">Redirect URI: <code className="text-ink">{redirectUri(oauth)}</code></p>}
        </div>
      </details>
    </Card>
  );
}

function JobRow({ j }: { j: JobStatus }) {
  const h = jobHealth(j);
  const detail = j.outcome === "failed" ? j.error : j.outcome === "partial" ? `${j.failures} item${j.failures === 1 ? "" : "s"} failed${j.errors[0] ? `: ${j.errors.join(" · ")}` : ""}`
    : j.outcome === "skipped" ? (j.reason ?? "Not configured") : h === "stale" ? "No successful run within schedule" : "";
  return (
    <tr className="align-top">
      <td className="font-mono text-xs">{j.job}</td>
      <td><Badge tone={JOB_HEALTH_TONE[h]} dot>{JOB_HEALTH_LABEL[h]}</Badge></td>
      <td className="text-muted">{cadenceText(j.job)}</td>
      <td className="whitespace-nowrap text-muted" title={fmtDate(j.lastAt, true)}>{ago(j.lastAt)}</td>
      <td className="whitespace-nowrap text-muted">{j.lastOkAt ? <span title={fmtDate(j.lastOkAt, true)}>{ago(j.lastOkAt)}</span> : "never"}</td>
      <td className="max-w-[360px] break-words text-2xs text-muted">{detail || "—"}</td>
    </tr>
  );
}
