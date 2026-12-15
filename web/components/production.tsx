import Link from "next/link";
import type { ReactNode } from "react";
import { AlertTriangle, Clock, Film, FileText, MessageSquare } from "lucide-react";
import { Badge, cx, type Tone } from "./ui";
import { Thumb } from "./thumb";
import { type ContentState, NEEDS_FOUNDER, PRIORITY_LABEL, STATE_LABEL, WORKFLOW_LABEL, type Workflow } from "../lib/production";
import { fmtDuration, fmtShortDate } from "../lib/format";

export const inputCls = "h-9 w-full rounded-lg border border-line bg-sidebar px-2.5 text-sm text-ink outline-none placeholder:text-faint focus:border-accent disabled:opacity-60";
export const areaCls = "w-full rounded-lg border border-line bg-sidebar px-2.5 py-2 text-sm leading-relaxed text-ink outline-none placeholder:text-faint focus:border-accent disabled:opacity-60";

export function Field({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <label className={cx("block min-w-0", className)}>
      <span className="mb-1 block text-xs font-medium text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-2xs text-faint">{hint}</span>}
    </label>
  );
}

export function stateTone(s: ContentState): Tone {
  if (NEEDS_FOUNDER.has(s)) return "accent";
  if (s === "published" || s === "performance_monitored" || s === "analysis_complete" || s === "scheduled" || s === "main_publication_approved") return "good";
  if (s.includes("revisions")) return "warn";
  return "neutral";
}

export function StateBadge({ state }: { state: ContentState }) {
  return <Badge tone={stateTone(state)} dot={NEEDS_FOUNDER.has(state)} title={NEEDS_FOUNDER.has(state) ? "Waiting on you" : undefined}>{STATE_LABEL[state]}</Badge>;
}

export function PriorityBadge({ p }: { p: string }) {
  return <Badge tone={p === "p0" ? "bad" : p === "p1" ? "warn" : "neutral"}>{PRIORITY_LABEL[p]?.split(" ")[0] ?? p}</Badge>;
}

export const isOverdue = (d: Date | string | null, state: ContentState) =>
  !!d && new Date(d).getTime() < Date.now() && !["published", "performance_monitored", "analysis_complete", "repurpose_or_archived"].includes(state);

export interface CardData {
  id: string; code: string; title: string; workflow: Workflow; state: ContentState; priority: string; deadlineAt: Date | null; recordOn: string | null;
  pillar: string | null; blockedReason: string | null; scriptVersion: number | null; scriptSeconds: number | null; takes: number; uploadedTakes: number;
  thumbPublicationId: string | null; thumbnailUrl: string | null; thumbPlatform: string | null; openComments: number;
}

export function ContentCardView({ c, compact }: { c: CardData; compact?: boolean }) {
  const overdue = isOverdue(c.deadlineAt, c.state);
  return (
    <Link href={`/production/${c.code}`} className={cx(
      "block min-w-0 rounded-lg border bg-card p-2.5 transition-colors hover:border-line-2 focus-visible:border-accent",
      c.blockedReason ? "border-bad/50" : NEEDS_FOUNDER.has(c.state) ? "border-accent/40" : "border-line",
    )}>
      {!compact && c.thumbPublicationId && (
        <Thumb id={c.thumbPublicationId} src={c.thumbnailUrl} platform={c.thumbPlatform ?? "instagram"} ratio="16/9" className="mb-2" />
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-2xs text-faint">{c.code}</span>
        <PriorityBadge p={c.priority} />
      </div>
      <p className="mt-1 line-clamp-2 text-sm font-medium leading-snug text-ink">{c.title}</p>
      <div className="mt-1.5 flex flex-wrap gap-1">
        <StateBadge state={c.state} />
        {c.workflow !== "short_form" && <Badge>{WORKFLOW_LABEL[c.workflow]}</Badge>}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted">
        {c.pillar && <span className="truncate">{c.pillar}</span>}
        {c.scriptVersion != null && <span className="inline-flex items-center gap-1"><FileText className="size-3" aria-hidden />v{c.scriptVersion}{c.scriptSeconds ? ` · ${fmtDuration(c.scriptSeconds)}` : ""}</span>}
        {c.takes > 0 && <span className="inline-flex items-center gap-1"><Film className="size-3" aria-hidden />{c.uploadedTakes}/{c.takes} with footage</span>}
        {c.openComments > 0 && <span className="inline-flex items-center gap-1"><MessageSquare className="size-3" aria-hidden />{c.openComments}</span>}
        {c.deadlineAt && <span className={cx("inline-flex items-center gap-1", overdue && "font-medium text-warn")}><Clock className="size-3" aria-hidden />{overdue ? "Overdue " : "Due "}{fmtShortDate(c.deadlineAt)}</span>}
      </div>
      {c.blockedReason && <p className="mt-1.5 flex items-start gap-1 text-2xs text-bad"><AlertTriangle className="mt-px size-3 shrink-0" aria-hidden /><span className="line-clamp-2">Blocked: {c.blockedReason}</span></p>}
    </Link>
  );
}
