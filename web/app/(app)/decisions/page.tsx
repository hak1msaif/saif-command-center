import Link from "next/link";
import { CheckCheck, GitCompare, History, OctagonAlert, ScrollText } from "lucide-react";
import { recentDecisions, scriptsToReview, founderView, type ScriptReview } from "../../../lib/data/founder";
import { currentUser } from "../../../lib/session";
import { fmtDate, fmtDuration } from "../../../lib/format";
import { parseScript, STATE_LABEL, type ContentState } from "../../../lib/production";
import { Badge, Card, CardHeader, EmptyState, Notice, PageHeader, buttonCls, cx } from "../../../components/ui";
import { PriorityBadge, StateBadge, areaCls, isOverdue } from "../../../components/production";
import { approveScripts, decideScript } from "../production/actions";

export const metadata = { title: "Decision Center" };
type SP = Promise<Record<string, string | undefined>>;

const TYPE_LABEL: Record<string, string> = {
  script_version: "Script", final_asset: "Final edit", trial_experiment: "Trial variants", main_distribution: "Main publication",
  publish_job: "Publish job", trial_graduation: "Trial graduation", filming_concept: "Filming concept",
};

/** Founder decisions whose approval screen is not built yet, and what each one is waiting on. */
const NOT_YET: Partial<Record<ContentState, string>> = {
  edit_under_review: "Approve the exact render on the item's Editing card. Renders arrive there from SAIF Studio once it is connected.",
  trials_awaiting_approval: "Trial variant approval arrives with the Trial Reel Laboratory 2.0 milestone.",
  distribution_decision_pending: "The distribution decision arrives with the publishing milestone.",
};

export default async function DecisionsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const [scripts, history, f, user] = await Promise.all([scriptsToReview(), recentDecisions(30), founderView(), currentUser()]);
  const isOwner = user?.role === "owner";
  const other = f.needsYou.filter((c) => c.state !== "script_ready_for_review");
  const total = scripts.length + other.length;

  return (
    <div className="space-y-4">
      <PageHeader title="Decision Center"
        subtitle={total ? `${total} decision${total === 1 ? "" : "s"} waiting on you` : "Nothing is waiting on you right now"}
        actions={<Link href="/founder" className={buttonCls("secondary")}>Founder Dashboard</Link>} />
      {sp.error && <Notice tone="warn">{sp.error}</Notice>}
      {sp.approved && <Notice tone="good">Approved {sp.approved} script{sp.approved === "1" ? "" : "s"}. They are now in your recording queue.</Notice>}
      {sp.skipped && <Notice tone="warn">Not approved because the script changed or was already decided: {sp.skipped}. Review them again below.</Notice>}
      {sp.decided === "approved" && <Notice tone="good">Script approved. It is now in your recording queue.</Notice>}
      {sp.decided === "changes_requested" && <Notice tone="info">Revision requested. The item went back to the writer.</Notice>}
      {!isOwner && <Notice tone="info">Only the owner can approve. You can read everything here.</Notice>}

      <Card>
        <CardHeader title={<span className="flex items-center gap-2"><ScrollText className="size-4" /> Scripts to approve</span>}
          subtitle="Each approval is tied to the exact version shown. If the script changes afterwards, it needs approving again."
          action={isOwner && scripts.length > 1 ? (
            <button form="batch" className={buttonCls("primary")}><CheckCheck className="size-4" /> Approve ticked scripts</button>
          ) : undefined} />
        {isOwner && scripts.length > 1 && <form id="batch" action={approveScripts} />}
        {scripts.length === 0 ? (
          <EmptyState compact icon={<ScrollText className="size-5" />} title="No scripts waiting">
            A script shows up here when its writer marks it ready for review in the <Link className="underline" href="/production">Production Command Center</Link>.
          </EmptyState>
        ) : (
          <div className="mt-3 space-y-4">{scripts.map((s) => <ScriptDecision key={s.scriptId} s={s} isOwner={isOwner} batch={scripts.length > 1} />)}</div>
        )}
      </Card>

      {other.length > 0 && (
        <Card>
          <CardHeader title="Other decisions waiting" subtitle="These steps need you, but their approval screens are not built yet. Nothing here can be approved by accident." />
          <ul className="mt-2 divide-y divide-line">
            {other.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0">
                  <p className="font-mono text-2xs text-faint">{c.code}</p>
                  <Link href={`/production/${c.code}${c.state === "edit_under_review" ? "#editing" : ""}`} className="text-sm font-medium text-ink hover:underline">{c.title}</Link>
                  <p className="text-xs text-muted">{NOT_YET[c.state]}</p>
                </div>
                <StateBadge state={c.state} />
              </li>
            ))}
          </ul>
        </Card>
      )}

      {f.blocked.length > 0 && (
        <Card>
          <CardHeader title={<span className="flex items-center gap-2"><OctagonAlert className="size-4 text-bad" /> Blocked items</span>} subtitle="Something is stopping these. Open one to see what it needs." />
          <ul className="mt-2 divide-y divide-line">
            {f.blocked.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0">
                  <Link href={`/production/${c.code}`} className="text-sm font-medium text-ink hover:underline">{c.title}</Link>
                  <p className="text-xs text-bad">{c.blockedReason}</p>
                </div>
                <StateBadge state={c.state} />
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <CardHeader title={<span className="flex items-center gap-2"><History className="size-4" /> Decision history</span>} subtitle="Permanent record. Decisions can't be edited or deleted; a new decision is added instead." />
        {history.length === 0 ? <p className="mt-2 text-sm text-muted">No decisions recorded yet.</p> : (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead><tr className="text-left text-2xs uppercase tracking-wide text-faint">
                <th className="py-1.5 pr-3 font-medium">When</th><th className="py-1.5 pr-3 font-medium">What</th><th className="py-1.5 pr-3 font-medium">Content</th>
                <th className="py-1.5 pr-3 font-medium">Decision</th><th className="py-1.5 font-medium">By</th>
              </tr></thead>
              <tbody className="divide-y divide-line">
                {history.map((h, i) => (
                  <tr key={i} className="align-top">
                    <td className="whitespace-nowrap py-2 pr-3 text-muted">{fmtDate(h.at, true)}</td>
                    <td className="py-2 pr-3">{TYPE_LABEL[h.type] ?? h.type}{h.version ? ` v${h.version}` : ""}</td>
                    <td className="py-2 pr-3">{h.code ? <Link href={`/production/${h.code}`} className="hover:underline">{h.title}</Link> : <span className="text-faint">n/a</span>}</td>
                    <td className="py-2 pr-3">
                      <Badge tone={h.decision === "approved" ? "good" : h.decision === "rejected" ? "bad" : "warn"}>{h.decision.replace(/_/g, " ")}</Badge>
                      {h.comment && <p className="mt-1 max-w-xs text-xs text-muted">{h.comment}</p>}
                    </td>
                    <td className="py-2 text-muted">{h.who}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

function ScriptDecision({ s, isOwner, batch }: { s: ScriptReview; isOwner: boolean; batch: boolean }) {
  const lines = parseScript(s.body);
  const brief: Array<[string, string | null]> = [["Purpose", s.objective], ["Audience", s.targetAudience], ["Core message", s.coreMessage], ["CTA", s.cta]];
  return (
    <article className="rounded-lg border border-accent/40 p-3" data-decision={s.code}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-mono text-2xs text-faint">{s.code}{s.pillar ? ` · ${s.pillar}` : ""}</p>
          <h3 className="text-base font-semibold leading-snug text-ink"><Link href={`/production/${s.code}`} className="hover:underline">{s.title}</Link></h3>
          <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted">
            <span>Script v{s.version}</span><span>About {fmtDuration(s.seconds)} spoken</span>
            {s.author && <span>By {s.author}</span>}
            {s.deadlineAt && <span className={cx(isOverdue(s.deadlineAt, "script_ready_for_review") && "font-medium text-warn")}>Due {fmtDate(s.deadlineAt)}</span>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <PriorityBadge p={s.priority} />
          {isOwner && batch && (
            <label className="flex cursor-pointer items-center gap-1.5 rounded-md border border-line px-2 py-1 text-xs text-muted hover:text-ink">
              <input type="checkbox" form="batch" name="pick" value={`${s.code}|${s.scriptId}|${s.sha}`} className="accent-[var(--color-accent)]" />
              Include in batch
            </label>
          )}
        </div>
      </div>

      <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
        {brief.filter(([, v]) => v).map(([k, v]) => (
          <div key={k} className="min-w-0"><dt className="inline text-faint">{k}: </dt><dd className="inline text-muted">{v}</dd></div>
        ))}
      </dl>

      {s.changeNote && <p className="mt-2 text-xs text-muted"><span className="text-faint">What changed: </span>{s.changeNote}</p>}
      {s.openComments > 0 && <Notice tone="warn">{s.openComments} open comment{s.openComments === 1 ? "" : "s"} on this item. <Link className="underline" href={`/production/${s.code}#script`}>Read them</Link> before approving.</Notice>}

      {s.hooks.length > 0 && (
        <div className="mt-2">
          <p className="text-2xs font-semibold uppercase tracking-wide text-faint">Alternative hooks</p>
          <ul className="mt-1 space-y-0.5 text-sm">{s.hooks.map((h) => <li key={h.label}><span className="font-mono text-xs text-faint">{h.label}</span> {h.text}</li>)}</ul>
        </div>
      )}

      <div className="mt-2 max-h-80 overflow-y-auto rounded-md border border-line bg-sidebar p-3 text-sm leading-relaxed" aria-label={`Script v${s.version} for ${s.title}`}>
        {lines.map((l) => l.kind === "heading" ? <p key={l.n} className="mt-2 text-2xs font-semibold uppercase tracking-wide text-faint first:mt-0">{l.text}</p>
          : l.kind === "direction" ? <p key={l.n} className="text-xs italic text-warn">[{l.text}]</p>
          : l.kind === "blank" ? <div key={l.n} className="h-2" />
          : <p key={l.n} className="text-ink">{l.text}</p>)}
      </div>

      <div className="mt-3 flex flex-wrap items-start gap-2">
        {s.previousVersion && (
          <Link href={`/production/${s.code}/compare?a=${s.previousVersion}&b=${s.version}`} className={buttonCls("ghost")}><GitCompare className="size-4" /> Compare with v{s.previousVersion}</Link>
        )}
        {isOwner && (
          <>
            <form action={decideScript}>
              <input type="hidden" name="code" value={s.code} /><input type="hidden" name="script" value={s.scriptId} />
              <input type="hidden" name="decision" value="approved" /><input type="hidden" name="back" value="decisions" />
              <button className={buttonCls("primary")}>Approve v{s.version}</button>
            </form>
            <details className="min-w-0 flex-1 basis-64">
              <summary className={cx(buttonCls("secondary"), "cursor-pointer list-none")}>Request changes</summary>
              <form action={decideScript} className="mt-2 space-y-2">
                <input type="hidden" name="code" value={s.code} /><input type="hidden" name="script" value={s.scriptId} />
                <input type="hidden" name="decision" value="changes_requested" /><input type="hidden" name="back" value="decisions" />
                <textarea name="comment" required rows={3} className={areaCls} placeholder="What should change?" aria-label="What should change" />
                <button className={buttonCls("secondary")}>Send back to writer</button>
              </form>
            </details>
          </>
        )}
      </div>
      <p className="mt-1 text-2xs text-faint">{STATE_LABEL.script_ready_for_review} · version hash {s.sha.slice(0, 12)}</p>
    </article>
  );
}
