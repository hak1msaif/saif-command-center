import Link from "next/link";
import { Fragment } from "react";
import { CalendarClock, ExternalLink, FileText, MonitorPlay, Upload, Video } from "lucide-react";
import { recordingQueue, type QueueItem } from "../../../lib/data/production";
import { currentUser } from "../../../lib/session";
import { fmtDate, fmtDuration } from "../../../lib/format";
import { Badge, Card, EmptyState, Notice, PageHeader, buttonCls, cx } from "../../../components/ui";
import { PriorityBadge, StateBadge, inputCls, isOverdue } from "../../../components/production";
import { decideScript, endRecording, startRecording } from "../production/actions";
import { storageConfigured } from "../../../lib/storage";

export const metadata = { title: "Recording Studio" };
type SP = Promise<Record<string, string | undefined>>;

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

export default async function RecordingPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const [queue, user] = await Promise.all([recordingQueue(), currentUser()]);
  const canEdit = !!user && (user.role === "owner" || user.role === "admin");
  const isOwner = user?.role === "owner";
  const uploads = storageConfigured() && canEdit;
  const t = today();
  const now = queue.filter((q) => !q.recordOn || q.recordOn <= t || q.state === "recording_underway");
  const later = queue.filter((q) => !now.includes(q));
  const secs = now.reduce((s, q) => s + (q.scriptSeconds ?? 0), 0);

  return (
    <div className="space-y-4">
      <PageHeader title="Today's Recording Queue"
        subtitle={now.length ? `${now.length} to record · about ${fmtDuration(secs)} of spoken script (estimated, before retakes)` : "Approved scripts appear here, ready to record"}
        actions={<Link href="/production" className={buttonCls("secondary")}>Production board</Link>} />
      {sp.error && <Notice tone="warn">{sp.error}</Notice>}
      {sp.decided === "changes_requested" && <Notice tone="info">Revision requested. The item left your queue and is back with the writer.</Notice>}
      {queue.length === 0 ? (
        <Card><EmptyState icon={<Video className="size-5" />} title="Nothing to record yet">
          A content item appears here when its script is approved. Write and approve scripts in the <Link className="underline" href="/production">Production Command Center</Link>.
        </EmptyState></Card>
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">{now.map((q) => <QueueCard key={q.id} q={q} canEdit={canEdit} isOwner={isOwner} uploads={uploads} />)}</div>
          {later.length > 0 && (
            <section>
              <h2 className="mb-2 mt-6 flex items-center gap-1.5 text-sm font-semibold text-muted"><CalendarClock className="size-4" /> Scheduled for later days</h2>
              <div className="grid gap-4 lg:grid-cols-2">{later.map((q) => <QueueCard key={q.id} q={q} canEdit={canEdit} isOwner={isOwner} uploads={uploads} />)}</div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function QueueCard({ q, canEdit, isOwner, uploads }: { q: QueueItem; canEdit: boolean; isOwner: boolean; uploads: boolean }) {
  const rows: Array<[string, string | null]> = [
    ["Purpose", q.objective], ["Audience", q.targetAudience], ["Location", q.recordingLocation], ["Camera and framing", q.cameraDirection],
    ["Delivery", q.deliveryDirection], ["Evidence", q.evidence], ["CTA", q.cta],
  ];
  return (
    <Card className={cx(q.state === "recording_underway" && "border-accent/50")}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-2xs text-faint">{q.code}{q.pillar ? ` · ${q.pillar}` : ""}</p>
          <h2 className="mt-0.5 text-base font-semibold leading-snug text-ink"><Link href={`/production/${q.code}`} className="hover:underline">{q.title}</Link></h2>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1"><PriorityBadge p={q.priority} /><StateBadge state={q.state} /></div>
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        <span className="inline-flex items-center gap-1"><FileText className="size-3.5" />Script v{q.scriptVersion}{q.scriptApproved ? " approved" : <Badge tone="warn" className="ml-1">not approved</Badge>}</span>
        {q.scriptSeconds != null && <span>About {fmtDuration(q.scriptSeconds)} spoken</span>}
        {q.deadlineAt && <span className={cx(isOverdue(q.deadlineAt, q.state) && "font-medium text-warn")}>Due {fmtDate(q.deadlineAt)}</span>}
        {q.takes > 0 && <span>{q.takes} take{q.takes === 1 ? "" : "s"} logged</span>}
      </div>
      {q.hook && <blockquote className="mt-3 border-l-2 border-accent pl-3 text-sm italic text-ink">{q.hook}</blockquote>}
      <dl className="mt-3 grid grid-cols-[8.5rem_1fr] gap-x-3 gap-y-1 text-xs">
        {rows.filter(([, v]) => v).map(([k, v]) => <Fragment key={k}><dt className="text-faint">{k}</dt><dd className="whitespace-pre-wrap text-ink">{v}</dd></Fragment>)}
        {q.referenceUrls.length > 0 && <><dt className="text-faint">References</dt><dd className="space-y-0.5">{q.referenceUrls.map((u) => <a key={u} href={u} target="_blank" rel="noreferrer noopener" className="flex items-center gap-1 truncate text-info underline"><ExternalLink className="size-3 shrink-0" />{u.replace(/^https:\/\//, "")}</a>)}</dd></>}
      </dl>
      {rows.every(([, v]) => !v) && <p className="mt-2 text-xs text-faint">No brief details yet. <Link href={`/production/${q.code}#brief`} className="underline">Add them</Link>.</p>}
      <div className="mt-4 flex flex-wrap gap-2">
        <Link href={`/production/${q.code}#brief`} className={buttonCls("ghost")}>View brief</Link>
        <Link href={`/production/${q.code}/teleprompter`} className={buttonCls("secondary")}><MonitorPlay className="size-3.5" /> Open teleprompter</Link>
        {canEdit && !q.openSession && (
          <form action={startRecording}><input type="hidden" name="code" value={q.code} /><input type="hidden" name="back" value="recording" />
            <button className={buttonCls("primary")} disabled={!q.scriptApproved}><Video className="size-3.5" /> Start recording session</button></form>
        )}
        {canEdit && q.openSession && (
          <form action={endRecording}><input type="hidden" name="code" value={q.code} /><button className={buttonCls("primary")}>Mark recording complete</button></form>
        )}
        {uploads
          ? <Link href={`/production/${q.code}#recording`} className={buttonCls("secondary")}><Upload className="size-3.5" /> Upload footage</Link>
          : <button className={buttonCls("secondary")} disabled title="Footage storage isn't connected yet"><Upload className="size-3.5" /> Upload footage</button>}
      </div>
      {isOwner && q.scriptId && (
        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-muted hover:text-ink">Request script revision</summary>
          <form action={decideScript} className="mt-2 flex flex-wrap gap-2">
            <input type="hidden" name="code" value={q.code} /><input type="hidden" name="script" value={q.scriptId} /><input type="hidden" name="decision" value="changes_requested" /><input type="hidden" name="back" value="recording" />
            <input name="comment" required maxLength={1000} placeholder="What should change" aria-label="What should change" className={cx(inputCls, "min-w-48 flex-1")} />
            <button className={buttonCls("secondary")}>Send back to writing</button>
          </form>
        </details>
      )}
    </Card>
  );
}
