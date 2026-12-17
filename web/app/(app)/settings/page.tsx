import { requireUser } from "../../../lib/session";
import { getGoals } from "../../../lib/data/settings";
import { TZ } from "../../../lib/format";
import { Card, CardHeader, Notice, PageHeader, buttonCls } from "../../../components/ui";
import { disconnectChat, saveGoals, saveTargetsAction } from "./actions";
import { getTargets } from "../../../../src/metrics/targets";
import { db } from "../../../lib/db";
import { mcpEndpoints } from "../../../lib/mcp";
import { fmtDate } from "../../../lib/format";
import { listConnections } from "../../../../src/mcp/oauth";

export const metadata = { title: "Settings" };

const LABEL = { combined: "Combined (all platforms)", instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" } as const;

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ saved?: string; disconnected?: string; targets?: string; error?: string }> }) {
  const [user, { goals, saved }, sp] = await Promise.all([requireUser("viewer"), getGoals(), searchParams]);
  const owner = user.role === "owner";
  const { targets, saved: targetsSaved, updatedAt: targetsAt } = await getTargets(db());
  const chats = owner ? await listConnections(db()) : [];
  const mcpUrl = mcpEndpoints().resource;
  const input = "h-8 w-full rounded-lg border border-line bg-sidebar px-2 text-xs outline-none focus:border-accent disabled:opacity-60";
  return (
    <div className="max-w-4xl space-y-4">
      <PageHeader title="Settings" />
      {sp.saved && <Notice tone="good">Goals saved.</Notice>}
      {sp.targets && <Notice tone="good">Production targets saved.</Notice>}
      {sp.error && <Notice tone="warn">{sp.error}</Notice>}
      {sp.disconnected && <Notice tone="good">Disconnected. That chat can no longer reach the Command Center.</Notice>}
      <Card>
        <div id="goals" />
        <CardHeader title="Follower goals" subtitle={saved ? "Used by the Executive Overview and Growth Intelligence." : "Not saved yet: the dashboard uses a default 100,000 goal."} />
        <form action={saveGoals} className="space-y-3">
          <div className="hidden grid-cols-[1fr_10rem_10rem] gap-3 text-2xs uppercase tracking-wide text-faint sm:grid"><span>Goal</span><span>Target followers</span><span>Target date (optional)</span></div>
          {(Object.keys(LABEL) as Array<keyof typeof LABEL>).map((k) => (
            <div key={k} className="grid grid-cols-2 items-center gap-2 sm:grid-cols-[1fr_10rem_10rem] sm:gap-3">
              <label htmlFor={`${k}_target`} className="col-span-2 text-xs sm:col-span-1">{LABEL[k]}{k === "combined" && <span className="block text-2xs text-faint">Sum of platform counts, not unique people</span>}</label>
              <input id={`${k}_target`} name={`${k}_target`} inputMode="numeric" defaultValue={goals[k]?.target ?? ""} placeholder="No goal" className={input} disabled={!owner} aria-label={`${LABEL[k]} target`} />
              <input name={`${k}_by`} type="date" defaultValue={goals[k]?.by ?? ""} className={input} disabled={!owner} aria-label={`${LABEL[k]} target date`} />
            </div>
          ))}
          {owner ? <button className={buttonCls("primary")}>Save goals</button> : <p className="text-xs text-muted">Only the owner can change goals.</p>}
        </form>
      </Card>
      <Card>
        <div id="targets" />
        <CardHeader title="Production targets" subtitle={targetsSaved
          ? `Approved by you${targetsAt ? ` on ${new Date(targetsAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" })}` : ""}. Trial Lab and the Founder Dashboard measure published output against these. They never schedule or assign work.`
          : "Not approved yet: these are suggested numbers, and every report marks them as unapproved. Check them, change any, then approve."} />
        <form action={saveTargetsAction} className="grid grid-cols-1 gap-3 sm:grid-cols-4">
          {([
            ["originalsPerDayMin", "Originals per day, fewest", targets.originalsPerDayMin, 50],
            ["originalsPerDayMax", "Originals per day, most", targets.originalsPerDayMax, 50],
            ["variantsPerOriginal", "Trial Reel variants per original", targets.variantsPerOriginal, 10],
            ["youtubeLongPerWeek", "Long-form YouTube videos per week", targets.youtubeLongPerWeek, 14],
          ] as const).map(([k, label, v, max]) => (
            <label key={k} className="text-xs">{label}
              <input name={k} type="number" min={0} max={max} step={1} required defaultValue={v} className={`${input} mt-1`} disabled={!owner} />
            </label>
          ))}
          <div className="sm:col-span-4">{owner ? <button className={buttonCls("primary")}>{targetsSaved ? "Save targets" : "Approve these targets"}</button> : <p className="text-xs text-muted">Only the owner can change targets.</p>}</div>
        </form>
      </Card>
      {owner && (
        <Card>
          <div id="ai-chats" />
          <CardHeader title="AI chats (connector)" subtitle="Let your own Claude or ChatGPT chats read the Command Center. They can only read, and anything they draft waits for you in the AI War Room." />
          <div className="space-y-3 text-xs">
            <div>
              <div className="text-faint">Connector URL</div>
              <code className="mt-0.5 block break-all rounded-md border border-line bg-sidebar px-2 py-1.5 text-ink">{mcpUrl}</code>
            </div>
            <ul className="list-disc space-y-1 pl-4 text-muted">
              <li><span className="text-ink">Claude:</span> Settings, Connectors, Add custom connector. Paste the URL, then sign in here and approve.</li>
              <li><span className="text-ink">ChatGPT:</span> Settings, Apps and Connectors, turn on Developer mode, then Create. Paste the URL, choose OAuth, then sign in here and approve.</li>
              <li>What they can read: content and scripts, creative briefs, War Room conversations, analytics for your own accounts (views, audience, follower growth, Trial Reels), and brand knowledge: your ChatGPT chat reads what the Creative Director is approved for, your Claude chat what the Editorial Director is approved for, plus anything you tick for &quot;Your AI chats&quot; on the Brand page. No keys, platform sign-ins, users or settings.</li>
            </ul>
            {chats.length === 0 ? <p className="text-muted">No chats connected.</p> : (
              <ul className="divide-y divide-line rounded-lg border border-line">
                {chats.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div>
                      <div className="font-medium text-ink">{c.app} <span className="font-normal text-muted">({c.clientName})</span></div>
                      <div className="text-2xs text-faint">
                        Connected {fmtDate(c.createdAt)} · last used {c.lastUsedAt ? fmtDate(c.lastUsedAt) : "never"} · {c.calls} calls · {c.scopes.includes("saif:propose") ? "read + drafts" : "read only"}
                      </div>
                    </div>
                    <form action={disconnectChat}><input type="hidden" name="id" value={c.id} /><button className={buttonCls("secondary")}>Disconnect</button></form>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      )}
      <Card>
        <CardHeader title="Display" />
        <dl className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
          <div><dt className="text-faint">Time zone</dt><dd className="mt-0.5">{TZ} (server setting DISPLAY_TIMEZONE)</dd></div>
          <div><dt className="text-faint">Date range and platform</dt><dd className="mt-0.5">Chosen in the top bar and remembered in this browser.</dd></div>
        </dl>
      </Card>
      <Card>
        <CardHeader title="Account" />
        <dl className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
          <div><dt className="text-faint">Name</dt><dd className="mt-0.5">{user.displayName}</dd></div>
          <div><dt className="text-faint">Email</dt><dd className="mt-0.5 break-all">{user.email}</dd></div>
          <div><dt className="text-faint">Role</dt><dd className="mt-0.5 capitalize">{user.role}</dd></div>
        </dl>
        <p className="mt-3 text-2xs text-faint">Password changes are done on the server with <code>npm run owner:set</code>. Sessions expire after 12 hours.</p>
      </Card>
    </div>
  );
}
