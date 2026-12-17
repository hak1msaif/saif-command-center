import Link from "next/link";
import { AlertTriangle, ArrowRight, Rocket, Target, CalendarDays, Clapperboard, FlaskConical, Gavel, MonitorPlay, Scissors, Send, Users, Video } from "lucide-react";
import { founderView, publishedLastWeek, scriptsToReview } from "../../../lib/data/founder";
import { contentLibrary } from "../../../lib/data/content";
import { currentUser } from "../../../lib/session";
import { decisionInbox } from "../../../lib/data/decisions";
import { breakoutRadar, productionProgress } from "../../../lib/data/trials";
import { BreakoutList, TargetsPanel } from "../../../components/analytics-depth";
import { PLATFORM_LABEL, fmtDate, fmtDuration, fmtNum } from "../../../lib/format";
import { ASSIGNEES } from "../../../lib/production";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, PageHeader, cx } from "../../../components/ui";
import { PriorityBadge, StateBadge } from "../../../components/production";
import { VideoTile } from "../../../components/video";
import { PlatformIcon } from "../../../components/platform";
import type { ContentCard } from "../../../lib/data/production";
import { getCtx } from "../../../lib/context";
import { followerKpis } from "../../../lib/data/overview";
import { db } from "../../../lib/db";
import { getCycleSettings } from "../../../../src/cycle/daily";
import { setting } from "../../../../src/publishing/queue";
import { Notice } from "../../../components/ui";
import { aiCost } from "../../../lib/data/aiCost";

export const metadata = { title: "Home" };

const WHO = Object.fromEntries(ASSIGNEES);
const dayLabel = (ymd: string, today: string) => {
  if (ymd === today) return "Today";
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
};

export default async function FounderPage() {
  const since72h = new Date(Date.now() - 72 * 3_600_000);
  const week = await getCtx({ range: "7d", platform: "", compare: "1" });
  const [f, scripts, pubs, trials, user, inbox, progress, radar, followers, cycle, paused] = await Promise.all([
    founderView(), scriptsToReview(), publishedLastWeek(),
    contentLibrary({ kind: "trial", start: since72h, end: new Date(), sort: "published", limit: 6 }),
    currentUser(), decisionInbox(), productionProgress(), breakoutRadar(72), followerKpis(week),
    getCycleSettings(db()), setting(db(), "publishing_paused"),
  ]);
  const cost = await aiCost();
  const providerName: Record<string, string> = { openai: "ChatGPT", anthropic: "Claude", xai: "Grok" };
  const cycleOn = cycle.settings.enabled;
  const publishingPaused = paused === true;
  const first = user?.displayName?.split(" ")[0] ?? "";
  const others = inbox.agentResults.length + inbox.chatDrafts.length + inbox.brand.reduce((n, b) => n + b.drafts, 0) + inbox.experiments.length + inbox.reelsToClassify + inbox.postsToApprove + inbox.postsToCheck;
  const decisions = scripts.length + f.needsYou.filter((c) => c.state !== "script_ready_for_review").length + others;
  const pubTotal = pubs.reduce((s, p) => s + p.posts, 0);
  const pubTrials = pubs.reduce((s, p) => s + p.trials, 0);
  const hour = Number(new Date().toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: "America/New_York" }));
  const greet = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

  const tiles: Array<{ href: string; label: string; value: string; sub: string; icon: React.ReactNode; hot?: boolean }> = [
    { href: "/recording", label: "To record today", value: String(f.recordNow.length), sub: f.recordNow.length ? `About ${fmtDuration(f.recordSeconds)} of script` : "Nothing scheduled", icon: <Video className="size-4" />, hot: f.recordNow.length > 0 },
    { href: "/decisions", label: "Decisions waiting", value: String(decisions), sub: decisions === 0 ? "All clear" : scripts.length ? `${scripts.length} script${scripts.length === 1 ? "" : "s"} to approve${others ? ` and ${others} more` : ""}` : `${decisions} across agents, drafts and brand`, icon: <Gavel className="size-4" />, hot: decisions > 0 },
    { href: "/production", label: "In editing", value: String(f.editing.length), sub: f.editReview.length ? `${f.editReview.length} edit${f.editReview.length === 1 ? "" : "s"} need review` : "None need review", icon: <Scissors className="size-4" /> },
    { href: "/trials", label: "Trial Reels testing", value: String(trials.total), sub: "Published in the last 72 hours", icon: <FlaskConical className="size-4" /> },
    { href: "/production", label: "Scheduled", value: String(f.scheduled.length), sub: "Approved for publication", icon: <CalendarDays className="size-4" /> },
    { href: "/content", label: "Published, 7 days", value: String(pubTotal), sub: pubTotal ? `${pubTrials} of them Trial Reels` : "From connected platforms", icon: <Send className="size-4" /> },
  ];

  return (
    <div className="space-y-4">
      <PageHeader title={`${greet}${first ? `, ${first}` : ""}`}
        subtitle={new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "America/New_York" })}
        actions={<><ButtonLink href="/recording" variant="primary"><Video className="size-4" /> Recording queue</ButtonLink><ButtonLink href="/decisions"><Gavel className="size-4" /> Decision Center</ButtonLink></>} />

      {!cycleOn && publishingPaused ? (
        <Notice tone="info">Production is on hold: the daily creative cycle is off and publishing is paused. Syncs, monitoring and backups keep running. Only you can release it, on the Daily Briefing (daily cycle) and the Publishing Queue (publishing).</Notice>
      ) : (cycleOn || !publishingPaused) && (
        <Notice tone="warn">Production is live: {[cycleOn && "the daily creative cycle is on", !publishingPaused && "approved posts can publish"].filter(Boolean).join(" and ")}.</Notice>
      )}

      <Link href="/analytics" className="grid grid-cols-2 gap-3 rounded-xl border border-line bg-card p-3 transition-colors hover:border-line-2 sm:grid-cols-4" aria-label="Followers: open Analytics">
        <div className="min-w-0">
          <p className="text-xs text-muted">Followers, all platforms</p>
          <p className="num mt-0.5 text-xl font-semibold">{fmtNum(followers.combined)}</p>
          <p className="truncate text-2xs text-faint" title={followers.netHow}>{followers.netGrowth === null ? "7-day change not observed yet" : `${followers.netGrowth >= 0 ? "+" : ""}${fmtNum(followers.netGrowth)} in 7 days`} · sum of accounts, not unique people</p>
        </div>
        {followers.byPlatform.map((b) => (
          <div key={b.platform} className="min-w-0">
            <p className="flex items-center gap-1.5 text-xs text-muted"><PlatformIcon platform={b.platform} className="size-3.5" />{PLATFORM_LABEL[b.platform]}</p>
            <p className="num mt-0.5 text-xl font-semibold">{fmtNum(b.value)}</p>
            <p className="truncate text-2xs text-faint">{b.observedAt ? `Observed ${fmtDate(b.observedAt, true)}` : "Not observed yet"}</p>
          </div>
        ))}
      </Link>

      <Link href="/agents" className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-line bg-card px-3 py-2.5 text-xs transition-colors hover:border-line-2" aria-label="AI spend: open the War Room">
        <span className="font-medium text-ink">AI spend</span>
        <span className="text-muted">Today <span className="num font-semibold text-ink">{`$${cost.today.toFixed(2)}`}</span></span>
        <span className="text-muted">This month <span className="num font-semibold text-ink">{`$${cost.month.toFixed(2)}`}</span></span>
        {cost.byProvider.map((p) => (
          <span key={p.provider} className="text-muted" title={`${p.calls} model calls this month. The worker stops this provider at $${cost.capPerProvider} a month.`}>
            {providerName[p.provider] ?? p.provider}{" "}
            <span className={cx("num font-semibold", p.month >= 0.8 * cost.capPerProvider ? "text-warn" : "text-ink")}>{`$${p.month.toFixed(2)}`}</span>
            <span className="text-faint">{` of $${cost.capPerProvider}`}</span>
          </span>
        ))}
      </Link>

      {f.behind.length > 0 && (
        <Card className="border-warn/40">
          <CardHeader title={<span className="flex items-center gap-2 text-warn"><AlertTriangle className="size-4" /> Behind schedule ({f.behind.length})</span>} />
          <ul className="mt-1 divide-y divide-line">
            {f.behind.slice(0, 6).map(({ c, why }) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0"><Link href={`/production/${c.code}`} className="text-sm font-medium hover:underline">{c.title}</Link><p className="text-xs text-warn">{why}</p></div>
                <StateBadge state={c.state} />
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {tiles.map((t) => (
          <Link key={t.label} href={t.href} className={cx("min-w-0 rounded-xl border bg-card p-3 transition-colors hover:border-line-2", t.hot ? "border-accent/50" : "border-line")}>
            <p className="flex items-center gap-1.5 text-xs text-muted">{t.icon}<span className="truncate">{t.label}</span></p>
            <p className="num mt-1 text-2xl font-semibold text-ink">{t.value}</p>
            <p className="truncate text-2xs text-faint">{t.sub}</p>
          </Link>
        ))}
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card>
          <CardHeader title={<span className="flex items-center gap-2"><Target className="size-4" /> Today against targets</span>}
            action={<ButtonLink href="/trials#targets" variant="ghost">Last 7 days <ArrowRight className="size-3.5" /></ButtonLink>} />
          <TargetsPanel p={progress} compact />
        </Card>
        <Card>
          <CardHeader title={<span className="flex items-center gap-2"><Rocket className="size-4" /> Breakouts, last 72 hours</span>}
            action={<ButtonLink href="/trials#breakouts" variant="ghost">All recent posts <ArrowRight className="size-3.5" /></ButtonLink>} />
          <BreakoutList rows={radar} limit={5} onlyNotable />
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title={<span className="flex items-center gap-2"><Video className="size-4" /> Today&apos;s recording</span>}
            subtitle={f.approvedScripts ? `${f.approvedScripts} approved script${f.approvedScripts === 1 ? "" : "s"} waiting to be recorded` : undefined}
            action={<ButtonLink href="/recording" variant="ghost">Open queue <ArrowRight className="size-3.5" /></ButtonLink>} />
          {f.recordNow.length === 0 ? (
            <EmptyState compact icon={<Video className="size-5" />} title="Nothing to record today">
              {f.recordLater.length ? `${f.recordLater.length} approved script${f.recordLater.length === 1 ? " is" : "s are"} planned for later days.` : "Approved scripts land here automatically."}
            </EmptyState>
          ) : (
            <ul className="mt-2 divide-y divide-line">
              {f.recordNow.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div className="min-w-0">
                    <p className="font-mono text-2xs text-faint">{c.code}{c.pillar ? ` · ${c.pillar}` : ""}</p>
                    <Link href={`/production/${c.code}`} className="text-sm font-medium text-ink hover:underline">{c.title}</Link>
                    <p className="text-xs text-muted">Script v{c.scriptVersion}{c.scriptSeconds ? ` · about ${fmtDuration(c.scriptSeconds)}` : ""}{c.deadlineAt ? ` · due ${fmtDate(c.deadlineAt)}` : ""}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <PriorityBadge p={c.priority} />
                    <Link href={`/production/${c.code}/teleprompter`} className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-xs text-muted hover:text-ink"><MonitorPlay className="size-3.5" /> Teleprompter</Link>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader title={<span className="flex items-center gap-2"><Gavel className="size-4" /> Needs your decision</span>}
            action={<ButtonLink href="/decisions" variant="ghost">All <ArrowRight className="size-3.5" /></ButtonLink>} />
          {f.needsYou.length === 0 ? <p className="mt-2 text-sm text-muted">Nothing is waiting on you.</p> : (
            <ul className="mt-2 space-y-2">
              {f.needsYou.slice(0, 6).map((c) => (
                <li key={c.id} className="min-w-0">
                  <Link href={c.state === "script_ready_for_review" ? "/decisions" : `/production/${c.code}`} className="text-sm font-medium hover:underline">{c.title}</Link>
                  <div className="mt-0.5"><StateBadge state={c.state} /></div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title={<span className="flex items-center gap-2"><CalendarDays className="size-4" /> This week</span>} subtitle="Recording days and deadlines from the production board" />
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-7">
            {f.week.map((d) => (
              <div key={d.day} className={cx("min-w-0 rounded-lg border p-2", d.day === f.today ? "border-accent/50" : "border-line")} data-day={d.day}>
                <p className="text-2xs font-semibold uppercase tracking-wide text-faint">{dayLabel(d.day, f.today)}</p>
                {d.record.length === 0 && d.due.length === 0 && <p className="mt-1 text-2xs text-faint">Free</p>}
                {d.record.map((c) => <WeekItem key={`r${c.id}`} c={c} kind="Record" />)}
                {d.due.map((c) => <WeekItem key={`d${c.id}`} c={c} kind="Due" />)}
              </div>
            ))}
          </div>
        </Card>

        <Card>
          <CardHeader title={<span className="flex items-center gap-2"><Users className="size-4" /> Workload</span>} subtitle="Active items by who they are assigned to" />
          {f.workload.length === 0 ? <p className="mt-2 text-sm text-muted">No active items.</p> : (
            <table className="mt-2 w-full text-sm">
              <thead><tr className="text-left text-2xs uppercase tracking-wide text-faint"><th className="py-1 font-medium">Owner</th><th className="py-1 text-right font-medium">Active</th><th className="py-1 text-right font-medium">Overdue</th></tr></thead>
              <tbody className="divide-y divide-line">
                {f.workload.map((w) => (
                  <tr key={w.who ?? "none"}>
                    <td className="py-1.5 pr-2">{w.who ? WHO[w.who] ?? w.who : <span className="text-faint">Unassigned</span>}</td>
                    <td className="num py-1.5 text-right">{w.active}</td>
                    <td className={cx("num py-1.5 text-right", w.overdue > 0 ? "text-warn" : "text-faint")}>{w.overdue}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mt-2 text-2xs text-faint">AI agents are not connected yet, so items assigned to them are waiting for manual work.</p>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title={<span className="flex items-center gap-2"><FlaskConical className="size-4" /> Trial Reels being tested</span>} subtitle="Instagram Trial Reels published in the last 72 hours, latest observed views"
            action={<ButtonLink href="/trials" variant="ghost">Laboratory <ArrowRight className="size-3.5" /></ButtonLink>} />
          {trials.items.length === 0 ? <p className="mt-2 text-sm text-muted">No Trial Reels were published in the last 72 hours.</p> : (
            <div className="mt-2 grid gap-1 sm:grid-cols-2">
              {trials.items.map((v) => <VideoTile key={v.id} v={v} stat={fmtNum(v.values.views)} statLabel="views" />)}
            </div>
          )}
        </Card>
        <Card>
          <CardHeader title={<span className="flex items-center gap-2"><Send className="size-4" /> Published, last 7 days</span>} />
          {pubs.length === 0 ? <p className="mt-2 text-sm text-muted">Nothing published in the last 7 days.</p> : (
            <ul className="mt-2 space-y-2">
              {pubs.map((p) => (
                <li key={p.platform} className="flex items-center justify-between gap-2 text-sm">
                  <span className="flex items-center gap-2"><PlatformIcon platform={p.platform} /> {PLATFORM_LABEL[p.platform] ?? p.platform}</span>
                  <span className="num text-muted">{p.posts}{p.trials ? <Badge className="ml-2">{p.trials} trial</Badge> : null}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-3 border-t border-line pt-3">
            <p className="flex items-center gap-1.5 text-xs text-muted"><Clapperboard className="size-3.5" /> Pipeline</p>
            <p className="mt-1 text-sm">{f.items.length} active item{f.items.length === 1 ? "" : "s"} · <Link href="/production" className="underline">Production board</Link></p>
          </div>
        </Card>
      </div>
    </div>
  );
}

function WeekItem({ c, kind }: { c: ContentCard; kind: "Record" | "Due" }) {
  return (
    <Link href={`/production/${c.code}`} className="mt-1 block min-w-0 rounded bg-white/[0.03] px-1.5 py-1 hover:bg-white/[0.06]">
      <span className={cx("text-[10px] font-semibold uppercase", kind === "Record" ? "text-accent" : "text-warn")}>{kind}</span>
      <span className="block truncate text-xs text-ink" title={c.title}>{c.title}</span>
    </Link>
  );
}
