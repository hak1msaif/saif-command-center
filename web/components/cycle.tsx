import Link from "next/link";
import { Play, Square } from "lucide-react";
import type { CycleTask, CycleView } from "../lib/data/cycle";
import type { CycleSettings } from "../../src/cycle/daily";
import { ago, fmtDate } from "../lib/format";
import { Badge, Card, CardHeader, Notice, buttonCls, cx, type Tone } from "./ui";
import { Field, inputCls } from "./production";
import { runCycleNow, saveCycleSettingsAction, stopCycle } from "../app/(app)/briefing/actions";

const STATUS: Record<string, [string, Tone]> = {
  running: ["Running", "info"], done: ["Done", "good"], partial: ["Partly done", "warn"], failed: ["Failed", "bad"], cancelled: ["Stopped", "neutral"],
};
const TASK: Record<string, [string, Tone]> = {
  pending: ["Waiting", "neutral"], ready: ["Queued", "neutral"], running: ["Working", "info"], completed: ["Done", "good"], failed: ["Failed", "bad"],
  blocked: ["Blocked", "warn"], awaiting_approval: ["Waiting for you", "accent"], cancelled: ["Cancelled", "neutral"],
};
const SOURCE: Record<string, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube", competitors: "Competitors" };
const fmt12 = (t: string) => { const [h, m] = t.split(":").map(Number); return `${((h! + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h! < 12 ? "AM" : "PM"}`; };

function TaskLine({ t }: { t: CycleTask | null }) {
  if (!t) return <span className="text-faint">Not started</span>;
  const [label, tone] = TASK[t.status] ?? [t.status, "neutral"];
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <Badge tone={tone}>{label}</Badge>
      <Link href="/agents" className="font-mono text-2xs text-faint hover:text-muted">{t.code}</Link>
      {t.costUsd > 0 && <span className="text-2xs text-faint">${t.costUsd.toFixed(2)}</span>}
      {t.reason && t.status !== "completed" && <span className="w-full text-2xs text-warn">{t.reason}</span>}
    </span>
  );
}

/**
 * Today's production cycle on the Daily Briefing: what ran, what each step produced and cost, and why a step stopped.
 * The owner can run it now, stop it, or change its schedule. The cycle never records, approves or publishes.
 */
export function CycleCard({ today, settings, cycle, isOwner, flash }: { today: string; settings: CycleSettings; cycle: CycleView | null; isOwner: boolean; flash?: { tone: Tone; text: string } | null }) {
  const isToday = cycle?.date === today && cycle.status !== "cancelled";
  const [label, tone]: [string, Tone] = cycle ? STATUS[cycle.status] ?? [cycle.status, "neutral"] : ["Not run yet", "neutral"];
  const stale = cycle ? Object.entries(cycle.freshness ?? {}).filter(([, f]) => f.stale) : [];
  const briefsDone = cycle?.briefs.filter((b) => b.status === "completed").length ?? 0;
  const scriptsWaiting = cycle?.scriptTasks.filter((t) => t.status === "awaiting_approval").length ?? 0;
  const schedule = settings.enabled
    ? `Every day at ${fmt12(settings.startTime)} New York · ${settings.briefsPerDay} brief${settings.briefsPerDay === 1 ? "" : "s"} · research ${settings.research ? "on" : "off"}`
    : "Switched off";
  return (
    <Card>
      <CardHeader title={<span id="cycle">Today&apos;s production cycle</span>} subtitle={schedule}
        action={cycle ? <Badge tone={tone} dot={cycle.status === "running"}>{isToday ? label : `Last run ${cycle.date}: ${label}`}</Badge> : <Badge>{label}</Badge>} />
      {flash && <div className="mb-3"><Notice tone={flash.tone}>{flash.text}</Notice></div>}
      {!cycle ? (
        <p className="text-xs text-muted">No cycle has run yet. {settings.enabled ? `The first one starts at ${fmt12(settings.startTime)} New York time.` : "It's switched off."}</p>
      ) : (
        <>
          {!isToday && settings.enabled && <p className="mb-2 text-xs text-muted">Today&apos;s cycle starts at {fmt12(settings.startTime)} New York time. Showing the last run.</p>}
          <ol className="space-y-2 text-xs">
            <li className="grid grid-cols-[7.5rem_1fr] gap-2"><span className="text-muted">1. Data check</span>
              <span>{stale.length ? <span className="text-warn">Stale: {stale.map(([k, f]) => `${SOURCE[k] ?? k} (${f.hours_ago === null ? "never synced" : `${f.hours_ago} h ago`})`).join(", ")}. The agents were told.</span>
                : <span className="text-good">All sources synced on time</span>}</span></li>
            <li className="grid grid-cols-[7.5rem_1fr] gap-2"><span className="text-muted">2. Research (Grok)</span>
              <span>{cycle.settings.research ? <TaskLine t={cycle.research} /> : <span className="text-faint">Switched off</span>}</span></li>
            <li className="grid grid-cols-[7.5rem_1fr] gap-2"><span className="text-muted">3. Plan (Chief)</span><span><TaskLine t={cycle.plan} /></span></li>
            <li className="grid grid-cols-[7.5rem_1fr] gap-2"><span className="text-muted">4. Briefs (Chief)</span>
              <span className="space-y-1">
                {cycle.briefs.length ? <span className="block">{briefsDone} of {cycle.briefs.length} became content items{cycle.contentCodes.length ? ":" : ""} {cycle.contentCodes.map((c) => <Link key={c} href={`/production/${c}`} className="mr-1.5 font-mono text-accent hover:underline">{c}</Link>)}</span>
                  : <span className="text-faint">Not started</span>}
                {cycle.briefs.filter((b) => b.status !== "completed").map((b) => <span key={b.code} className="block"><TaskLine t={b} /></span>)}
              </span></li>
            <li className="grid grid-cols-[7.5rem_1fr] gap-2"><span className="text-muted">5. Script drafts (Claude)</span>
              <span>{cycle.scriptTasks.length
                ? <>{scriptsWaiting} of {cycle.scriptTasks.length} waiting for you{scriptsWaiting ? <> in the <Link href="/decisions" className="text-accent hover:underline">Decision Center</Link></> : ""}
                  {cycle.scriptTasks.filter((t) => !["awaiting_approval", "completed"].includes(t.status)).map((t) => <span key={t.code} className="mt-1 block"><TaskLine t={t} /></span>)}</>
                : <span className="text-faint">Not started</span>}</span></li>
          </ol>
          {cycle.error && <div className="mt-3"><Notice tone={cycle.status === "failed" ? "bad" : "warn"}>{cycle.error}</Notice></div>}
          <p className="mt-3 text-2xs text-faint">
            Started {fmtDate(cycle.startedAt, true)} ({cycle.trigger === "manual" ? "run by you" : "on schedule"}){cycle.finishedAt ? ` · finished ${ago(cycle.finishedAt)}` : ""} · model cost so far ${cycle.costUsd.toFixed(2)}.
            The cycle never records, approves or publishes anything.
          </p>
          <details className="mt-2 text-xs">
            <summary className="cursor-pointer text-muted hover:text-ink">Step log</summary>
            <ul className="mt-1 space-y-0.5 text-2xs text-muted">{cycle.log.map((l, i) => <li key={i}><span className="text-faint">{fmtDate(new Date(l.at), true)}</span> · {l.message}</li>)}</ul>
          </details>
        </>
      )}
      {isOwner && (
        <div className="mt-3 flex flex-wrap items-start gap-2 border-t border-line pt-3">
          {cycle?.status === "running"
            ? <form action={stopCycle}><input type="hidden" name="id" value={cycle.id} /><button className={buttonCls("secondary")}><Square className="size-3.5" /> Stop today&apos;s cycle</button></form>
            : !isToday && <form action={runCycleNow}><button className={buttonCls("primary")}><Play className="size-3.5" /> Run today&apos;s cycle now</button></form>}
          <details className="min-w-0 flex-1 text-xs">
            <summary className="cursor-pointer py-1.5 text-muted hover:text-ink">Schedule</summary>
            <form action={saveCycleSettingsAction} className="mt-2 grid gap-2 sm:grid-cols-2">
              <label className="flex items-center gap-2 sm:col-span-2"><input type="checkbox" name="enabled" defaultChecked={settings.enabled} /> Run every day</label>
              <Field label="Start time (New York)"><input name="startTime" type="time" required defaultValue={settings.startTime} className={inputCls} /></Field>
              <Field label="Briefs per day"><input name="briefsPerDay" type="number" min={1} max={8} required defaultValue={settings.briefsPerDay} className={inputCls} /></Field>
              <label className="flex items-center gap-2 sm:col-span-2"><input type="checkbox" name="research" defaultChecked={settings.research} /> Grok researches the web and X first (about $0.60)</label>
              <button className={cx(buttonCls("secondary"), "justify-self-start")}>Save schedule</button>
            </form>
          </details>
        </div>
      )}
    </Card>
  );
}
