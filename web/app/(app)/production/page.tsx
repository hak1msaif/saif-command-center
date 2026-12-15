import Link from "next/link";
import { Clapperboard, Plus } from "lucide-react";
import { productionItems, pillars } from "../../../lib/data/production";
import { currentUser } from "../../../lib/session";
import { ASSIGNEES, COLUMNS, NEEDS_FOUNDER, PRIORITY_LABEL, STATE_LABEL, WORKFLOW_LABEL, columnOf, type Workflow } from "../../../lib/production";
import { fmtDuration, fmtShortDate } from "../../../lib/format";
import { Badge, Card, EmptyState, Notice, PageHeader, Segmented, Stat, buttonCls, cx } from "../../../components/ui";
import { ContentCardView, Field, PriorityBadge, StateBadge, areaCls, inputCls, isOverdue } from "../../../components/production";
import { createContent } from "./actions";

export const metadata = { title: "Production Command Center" };
type SP = Promise<Record<string, string | undefined>>;

export default async function ProductionPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const view = sp.view === "table" ? "table" : "board";
  const user = await currentUser();
  const canEdit = !!user && (user.role === "owner" || user.role === "admin");
  const [all, pillarList] = await Promise.all([productionItems({ archived: sp.archived === "1" }), pillars()]);
  const q = (sp.q ?? "").trim().toLowerCase();
  const items = all.filter((c) =>
    (!q || c.title.toLowerCase().includes(q) || c.code.toLowerCase().includes(q) || (c.pillar ?? "").toLowerCase().includes(q)) &&
    (!sp.workflow || c.workflow === sp.workflow) && (!sp.priority || c.priority === sp.priority) &&
    (!sp.assigned || c.assignedTo === sp.assigned) &&
    (sp.focus !== "you" || NEEDS_FOUNDER.has(c.state)) && (sp.focus !== "overdue" || isOverdue(c.deadlineAt, c.state)) && (sp.focus !== "blocked" || !!c.blockedReason));
  const needsYou = all.filter((c) => NEEDS_FOUNDER.has(c.state));
  const overdue = all.filter((c) => isOverdue(c.deadlineAt, c.state));
  const blocked = all.filter((c) => c.blockedReason);
  const toRecord = all.filter((c) => ["script_approved", "ready_to_record", "recording_underway"].includes(c.state));
  const recordSecs = toRecord.reduce((s, c) => s + (c.scriptSeconds ?? 0), 0);
  const qs = (extra: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ view, q: sp.q, workflow: sp.workflow, priority: sp.priority, assigned: sp.assigned, focus: sp.focus, archived: sp.archived, ...extra })) if (v) p.set(k, v);
    return `/production?${p.toString()}`;
  };
  const sel = "h-8 rounded-lg border border-line bg-sidebar px-2 text-xs text-ink outline-none focus:border-accent";

  return (
    <div className="space-y-4">
      <PageHeader title="Production Command Center" subtitle="Every content item from idea to publication, with its script, recording, approvals and history."
        actions={canEdit ? <a href="#new" className={buttonCls("primary")}><Plus className="size-3.5" /> New content</a> : undefined} />
      {sp.error === "title_required" && <Notice tone="warn">Give the new content item a working title.</Notice>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Card><Stat label="In production" value={all.length} sub="not archived" /></Card>
        <Card><Link href={qs({ focus: "you" })}><Stat label="Waiting on you" value={needsYou.length} sub="recordings and approvals" /></Link></Card>
        <Card><Link href="/recording"><Stat label="To record" value={toRecord.length} sub={recordSecs ? `about ${fmtDuration(recordSecs)} of script` : "no approved scripts"} /></Link></Card>
        <Card><Link href={qs({ focus: "overdue" })}><Stat label="Overdue" value={<span className={overdue.length ? "text-warn" : undefined}>{overdue.length}</span>} sub="past deadline" /></Link></Card>
        <Card><Link href={qs({ focus: "blocked" })}><Stat label="Blocked" value={<span className={blocked.length ? "text-bad" : undefined}>{blocked.length}</span>} sub="with a reason set" /></Link></Card>
      </div>

      <form className="flex flex-wrap items-center gap-2" action="/production">
        <input type="hidden" name="view" value={view} />
        <input name="q" defaultValue={sp.q ?? ""} placeholder="Search title, ID or pillar" aria-label="Search production" className={cx(inputCls, "h-8 w-56 text-xs")} />
        <select name="workflow" defaultValue={sp.workflow ?? ""} aria-label="Workflow" className={sel}>
          <option value="">All workflows</option>{Object.entries(WORKFLOW_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select name="priority" defaultValue={sp.priority ?? ""} aria-label="Priority" className={sel}>
          <option value="">All priorities</option>{Object.entries(PRIORITY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select name="assigned" defaultValue={sp.assigned ?? ""} aria-label="Assigned to" className={sel}>
          <option value="">Anyone</option>{ASSIGNEES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select name="focus" defaultValue={sp.focus ?? ""} aria-label="Focus" className={sel}>
          <option value="">Everything</option><option value="you">Waiting on you</option><option value="overdue">Overdue</option><option value="blocked">Blocked</option>
        </select>
        <label className="flex items-center gap-1.5 text-xs text-muted"><input type="checkbox" name="archived" value="1" defaultChecked={sp.archived === "1"} /> Include archived</label>
        <button className={buttonCls("secondary")}>Apply</button>
        {(sp.q || sp.workflow || sp.priority || sp.assigned || sp.focus || sp.archived) && <Link href={`/production?view=${view}`} className="text-xs text-muted hover:text-ink">Clear</Link>}
        <div className="ml-auto"><Segmented label="View" active={view} items={[{ key: "board", label: "Board", href: qs({ view: "board" }) }, { key: "table", label: "Table", href: qs({ view: "table" }) }]} /></div>
      </form>

      {all.length === 0 ? (
        <Card><EmptyState icon={<Clapperboard className="size-5" />} title="No content in production yet">
          Create the first content item below. It gets a permanent ID, starts at Idea submitted, and every change of state is recorded with who made it and why.
        </EmptyState></Card>
      ) : view === "board" ? (
        <div className="scroll-area -mx-1 overflow-x-auto pb-2">
          <div className="flex min-w-max gap-3 px-1">
            {COLUMNS.map((col) => {
              const cards = items.filter((c) => columnOf(c.state) === col.key);
              return (
                <section key={col.key} aria-label={col.label} className="w-64 shrink-0 rounded-xl border border-line bg-sidebar/60 p-2">
                  <h2 className="mb-2 flex items-center justify-between px-1 text-xs font-semibold text-muted">
                    <span>{col.label}</span><span className="tabular-nums text-faint">{cards.length}</span>
                  </h2>
                  <div className="space-y-2">
                    {cards.map((c) => <ContentCardView key={c.id} c={c} />)}
                    {!cards.length && <p className="px-1 py-3 text-center text-2xs text-faint">Nothing here</p>}
                  </div>
                </section>
              );
            })}
            {sp.archived === "1" && (
              <section aria-label="Archived" className="w-64 shrink-0 rounded-xl border border-line bg-sidebar/60 p-2">
                <h2 className="mb-2 px-1 text-xs font-semibold text-muted">Archived</h2>
                <div className="space-y-2">{items.filter((c) => c.state === "repurpose_or_archived").map((c) => <ContentCardView key={c.id} c={c} compact />)}</div>
              </section>
            )}
          </div>
        </div>
      ) : (
        <Card pad={false} className="overflow-x-auto">
          <table className="data-table w-full min-w-[900px] text-sm">
            <thead><tr><th>ID</th><th>Title</th><th>State</th><th>Priority</th><th>Workflow</th><th>Pillar</th><th>Script</th><th>Record on</th><th>Deadline</th></tr></thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id}>
                  <td className="font-mono text-2xs text-faint">{c.code}</td>
                  <td><Link href={`/production/${c.code}`} className="font-medium text-ink hover:underline">{c.title}</Link>{c.blockedReason && <span className="ml-2"><Badge tone="bad">Blocked</Badge></span>}</td>
                  <td><StateBadge state={c.state} /></td>
                  <td><PriorityBadge p={c.priority} /></td>
                  <td className="text-xs text-muted">{WORKFLOW_LABEL[c.workflow]}</td>
                  <td className="text-xs text-muted">{c.pillar ?? "None"}</td>
                  <td className="text-xs text-muted">{c.scriptVersion != null ? `v${c.scriptVersion}${c.scriptSeconds ? ` · ${fmtDuration(c.scriptSeconds)}` : ""}` : "None"}</td>
                  <td className="text-xs text-muted">{c.recordOn ? fmtShortDate(`${c.recordOn}T12:00:00`) : "Not set"}</td>
                  <td className={cx("text-xs", isOverdue(c.deadlineAt, c.state) ? "font-medium text-warn" : "text-muted")}>{c.deadlineAt ? fmtShortDate(c.deadlineAt) : "Not set"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!items.length && <p className="p-6 text-center text-sm text-muted">No content matches these filters.</p>}
        </Card>
      )}

      {canEdit && (
        <Card>
          <h2 id="new" className="mb-1 text-sm font-semibold text-ink">New content</h2>
          <p className="mb-3 text-xs text-muted">Creates a permanent ID (SAIF-000123) and starts the item at {STATE_LABEL.idea_submitted}. You can fill in the full brief afterwards.</p>
          <form action={createContent} className="grid gap-3 md:grid-cols-3">
            <Field label="Working title" className="md:col-span-2"><input name="title" required maxLength={140} className={inputCls} placeholder="e.g. Why I sold my first car at 19" /></Field>
            <Field label="Workflow">
              <select name="workflow" className={inputCls} defaultValue="short_form">{Object.entries(WORKFLOW_LABEL).map(([k, v]) => <option key={k} value={k as Workflow}>{v}</option>)}</select>
            </Field>
            <Field label="Content pillar">
              <input name="pillar" list="pillars" className={inputCls} placeholder="Type or pick" maxLength={80} />
              <datalist id="pillars">{pillarList.map((p) => <option key={p} value={p} />)}</datalist>
            </Field>
            <Field label="Priority"><select name="priority" defaultValue="p2" className={inputCls}>{Object.entries(PRIORITY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
            <Field label="Assigned to"><select name="assigned_to" defaultValue="" className={inputCls}><option value="">Unassigned</option>{ASSIGNEES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
            <Field label="Record on" hint="The day it should appear in the recording queue"><input type="date" name="record_on" className={inputCls} /></Field>
            <Field label="Deadline" hint="End of day, Eastern time"><input type="date" name="deadline" className={inputCls} /></Field>
            <Field label="Target audience"><input name="target_audience" className={inputCls} maxLength={300} /></Field>
            <Field label="Objective" className="md:col-span-2"><textarea name="objective" rows={2} className={areaCls} /></Field>
            <Field label="Call to action"><textarea name="cta" rows={2} className={areaCls} /></Field>
            <div className="md:col-span-3"><button className={buttonCls("primary")}><Plus className="size-3.5" /> Create content item</button></div>
          </form>
        </Card>
      )}
    </div>
  );
}
