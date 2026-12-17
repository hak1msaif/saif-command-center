import Link from "next/link";
import { notFound } from "next/navigation";
import { Check, Columns2, FilePen, History, MonitorPlay, Star, Video } from "lucide-react";
import { contentByCode, pillars } from "../../../../lib/data/production";
import { currentUser } from "../../../../lib/session";
import {
  ASSIGNEES, BACKWARD, GATES, PRIORITY_LABEL, STATES, STATE_LABEL, WORKFLOW_LABEL, type ContentState, type Workflow,
  estimateSeconds, idx, parseScript, stateAllowed,
} from "../../../../lib/production";
import { PLATFORM_LABEL, fmtDate, fmtDuration } from "../../../../lib/format";
import { Badge, Card, CardHeader, Notice, PageHeader, buttonCls, cx, type Tone } from "../../../../components/ui";
import { Field, PriorityBadge, StateBadge, areaCls, inputCls, isOverdue } from "../../../../components/production";
import { addComment, addTake, decideScript, endRecording, linkTakeFootage, moveContent, resolveComment, setPreferredTake, startRecording, updateBrief } from "../actions";
import { driveViewUrl } from "../../../../lib/drive";
import { storageConfigured } from "../../../../lib/storage";
import { FootageUpload } from "../../../../components/FootageUpload";
import { studioConfigured, studioForContent, type StudioJobView, type StudioRenderView } from "../../../../lib/data/studio";
import { approveStudioRender, cancelStudio, requestStudioChanges, revokeStudioApproval, sendToStudio } from "../actions";
import { TEMPLATES } from "../../../../../src/studio/jobs";
import { finalEdits, posts, type FinalEditView, type PostRow } from "../../../../lib/data/publishing";
import { approveFinalEditAction, revokeFinalEditAction } from "../../publishing/actions";

type Params = Promise<{ code: string }>;
type SP = Promise<Record<string, string | undefined>>;

export async function generateMetadata({ params }: { params: Params }) {
  return { title: (await params).code };
}

const RECORDING = new Set<ContentState>(["script_approved", "ready_to_record", "recording_underway", "raw_footage_uploaded"]);

export default async function ContentRecordPage({ params, searchParams }: { params: Params; searchParams: SP }) {
  const { code } = await params;
  const sp = await searchParams;
  const [data, user, pillarList] = await Promise.all([contentByCode(code), currentUser(), pillars()]);
  if (!data) notFound();
  const [studio, finals, postList] = await Promise.all([studioForContent(data.mc.id), finalEdits(data.mc.id), posts({ code })]);
  const { mc, scripts, transitions, comments, sessions, takes, publications, approvals } = data;
  const canEdit = !!user && (user.role === "owner" || user.role === "admin");
  const isOwner = user?.role === "owner";
  const state = mc.state as ContentState | null;
  // Footage links can change only until editing starts.
  const linkOpen = !state || idx(state) <= idx("raw_footage_uploaded");
  const uploads = storageConfigured();
  const workflow = mc.workflow as Workflow;
  const current = scripts.find((s) => s.id === mc.current_script_id) ?? null;
  const currentApproved = !!current && current.decision === "approved";
  const lines = current ? parseScript(current.body) : [];
  const lineComments = (n: number) => comments.filter((c) => c.subjectId === current?.id && c.anchor?.line === n);
  const generalComments = comments.filter((c) => c.subjectId === current?.id && !c.anchor?.line);
  const openSession = sessions.find((s) => !s.endedAt);
  const locked = !!state && idx(state) > idx("script_revisions_requested");

  // Moves offered in the UI. The database re-checks every one of them.
  const forward = state ? STATES.filter((s) => idx(s) > idx(state) && s !== "repurpose_or_archived" && stateAllowed(workflow, s)).slice(0, 3) : [];
  const backward = state ? BACKWARD.filter(([f]) => f === state).map(([, t]) => t) : [];
  const gateNote = (s: ContentState) => {
    const crossed = STATES.filter((x) => state && idx(x) > idx(state) && idx(x) <= idx(s) && GATES[x] && stateAllowed(workflow, x));
    if (!crossed.length) return null;
    if (crossed.length === 1 && crossed[0] === "script_approved" && currentApproved) return null;
    return `Needs ${crossed.map((x) => GATES[x]!.label).join(" and ")}`;
  };

  const notice = sp.error ? <Notice tone="warn">{sp.error.replace(/^approval gate: /, "Approval needed: ")}</Notice>
    : sp.moved ? <Notice tone="good">Moved to {STATE_LABEL[sp.moved as ContentState] ?? sp.moved}. The change is in the history below.</Notice>
    : sp.decided === "approved" ? <Notice tone="good">Script approved. The approval is tied to this exact version; any edit needs a new approval.</Notice>
    : sp.decided ? <Notice tone="info">Changes requested. The script is back with the writer.</Notice>
    : sp.saved === "script" ? <Notice tone="good">Saved script version {sp.v}.</Notice>
    : sp.saved === "brief" ? <Notice tone="good">Brief saved.</Notice>
    : sp.created ? <Notice tone="good">Created {code}. Fill in the brief, then request a script.</Notice>
    : sp.recording === "started" ? <Notice tone="good">Recording session started on script version {current?.version ?? "none"}.</Notice>
    : sp.recording === "ended" ? <Notice tone="info">Recording session ended. Link each take&apos;s file from Google Drive, then move the item to Raw footage uploaded.</Notice>
    : sp.studio ? <Notice tone={sp.delivery === "refused" ? "bad" : sp.delivery === "sent" ? "good" : "warn"}>{STUDIO_DONE[sp.studio] ?? "Saved."} {sp.delivery === "sent" ? "SAIF Studio received it." : sp.delivery === "refused" ? "SAIF Studio refused it; see the reason below." : "It will be sent to SAIF Studio as soon as it can be reached."}</Notice>
    : sp.final === "approved" ? <Notice tone="good">Finished edit approved. It is tied to this exact file; you can now publish it.</Notice>
    : sp.final === "withdrawn" ? <Notice tone="info">Finished edit approval withdrawn. Approved posts of it were withdrawn too.</Notice>
    : sp.footage === "linked" ? <Notice tone="good">Footage linked from Google Drive.</Notice>
    : null;

  return (
    <div className="space-y-4">
      <PageHeader crumbs={[{ href: "/production", label: "Production" }, { href: `/production/${code}`, label: code }]}
        title={<span className="flex flex-wrap items-center gap-2"><span>{mc.working_title}</span></span>}
        subtitle={<span className="flex flex-wrap items-center gap-2">
          <span className="font-mono">{code}</span>
          {state ? <StateBadge state={state} /> : <Badge>Not in the production pipeline</Badge>}
          <Badge>{WORKFLOW_LABEL[workflow]}</Badge><PriorityBadge p={mc.priority} />
          {mc.pillar && <Badge>{mc.pillar}</Badge>}
          {mc.deadline_at && <span className={cx(isOverdue(mc.deadline_at, state ?? "idea_submitted") && "font-medium text-warn")}>Due {fmtDate(mc.deadline_at)}</span>}
        </span>}
        actions={<>
          {current && <Link href={`/production/${code}/teleprompter`} className={buttonCls("secondary")}><MonitorPlay className="size-3.5" /> Teleprompter</Link>}
          {canEdit && !locked && <Link href={`/production/${code}/script`} className={buttonCls(current ? "secondary" : "primary")}><FilePen className="size-3.5" /> {current ? "New script version" : "Write script"}</Link>}
        </>} />
      {notice}
      {mc.blocked_reason && <Notice tone="bad">Blocked: {mc.blocked_reason}</Notice>}

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="min-w-0 space-y-4 xl:col-span-2">
          {canEdit && state && (
            <Card>
              <CardHeader title="Next step" subtitle={`Currently: ${STATE_LABEL[state]}. Every move is recorded with your name, the time and the reason.`} />
              <div className="flex flex-wrap gap-2">
                {forward.map((s) => {
                  const note = gateNote(s);
                  return (
                    <form key={s} action={moveContent}>
                      <input type="hidden" name="code" value={code} /><input type="hidden" name="to" value={s} />
                      <button className={buttonCls(s === forward[0] ? "primary" : "secondary")} title={note ?? undefined}>{STATE_LABEL[s]}{note ? " (needs approval)" : ""}</button>
                    </form>
                  );
                })}
              </div>
              <form action={moveContent} className="mt-3 grid gap-2 md:grid-cols-[1fr_2fr_auto] md:items-end">
                <input type="hidden" name="code" value={code} />
                <Field label="Move to another state">
                  <select name="to" className={inputCls} defaultValue="">
                    <option value="" disabled>Choose a state</option>
                    {backward.length > 0 && <optgroup label="Send back">{backward.map((s) => <option key={s} value={s}>{STATE_LABEL[s]}</option>)}</optgroup>}
                    <optgroup label="Forward">{STATES.filter((s) => idx(s) > idx(state) && stateAllowed(workflow, s) && s !== "repurpose_or_archived").map((s) => <option key={s} value={s}>{STATE_LABEL[s]}</option>)}</optgroup>
                    <optgroup label="Other"><option value="repurpose_or_archived">{STATE_LABEL.repurpose_or_archived}</option></optgroup>
                  </select>
                </Field>
                <Field label="Reason" hint="Required when sending back or archiving"><input name="reason" maxLength={500} className={inputCls} /></Field>
                <button className={buttonCls("secondary")}>Move</button>
              </form>
            </Card>
          )}

          <Card>
            <CardHeader title={<span id="script">Script</span>} subtitle={current ? `Version ${current.version} of ${scripts.length} · about ${fmtDuration(estimateSeconds(current.body, current.estimatedSeconds))} spoken${current.estimatedSeconds ? "" : " (estimated at 150 words a minute)"}` : "No script yet"}
              action={current && scripts.length > 1 ? <Link href={`/production/${code}/compare?a=${scripts[1]!.version}&b=${current.version}`} className={buttonCls("ghost")}><Columns2 className="size-3.5" /> Compare</Link> : undefined} />
            {!current ? (
              <p className="text-sm text-muted">{canEdit ? <>No script has been written. <Link className="text-ink underline" href={`/production/${code}/script`}>Write the first version</Link>.</> : "No script has been written."}</p>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {current.decision === "approved" ? <Badge tone="good"><Check className="size-3" /> Approved by {current.decidedBy} {fmtDate(current.decidedAt, true)}</Badge>
                    : current.decision === "changes_requested" ? <Badge tone="warn">Changes requested by {current.decidedBy}</Badge>
                    : current.decision === "revoked" ? <Badge tone="bad">Approval revoked</Badge>
                    : <Badge tone="accent">Not approved yet</Badge>}
                  <span className="text-faint">Fingerprint {current.sha.slice(0, 12)}</span>
                  {locked && <span className="text-faint">Locked: approved scripts change only after a revision is requested.</span>}
                </div>
                {current.hooks.length > 0 && (
                  <div>
                    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-faint">Alternative hooks</h3>
                    <ul className="space-y-1 text-sm">{current.hooks.map((h) => <li key={h.label}><span className="mr-2 font-mono text-2xs text-faint">{h.label}</span>{h.text}</li>)}</ul>
                  </div>
                )}
                <ol className="rounded-lg border border-line bg-sidebar/50 py-2">
                  {lines.map((l) => (
                    <li key={l.n} className="group px-3">
                      <div className="flex gap-3">
                        <span className="w-6 shrink-0 select-none pt-0.5 text-right font-mono text-2xs text-faint">{l.n}</span>
                        <div className={cx("min-w-0 flex-1 text-sm leading-relaxed",
                          l.kind === "heading" && "pt-2 text-xs font-semibold uppercase tracking-wide text-red-300",
                          l.kind === "direction" && "italic text-warn", l.kind === "spoken" && "text-ink")}>
                          {l.kind === "direction" ? `[${l.text}]` : l.text || " "}
                        </div>
                      </div>
                      {lineComments(l.n).map((c) => <CommentRow key={c.id} c={c} code={code} canEdit={canEdit} />)}
                    </li>
                  ))}
                </ol>
                <dl className="grid gap-3 text-sm md:grid-cols-2">
                  {([["Visual hook", current.visualHook], ["Delivery notes", current.deliveryNotes], ["Suggested B-roll", current.broll], ["On-screen text", current.onScreenText],
                    ["CTA", current.cta], ["Trial Reel variation instructions", current.trialInstructions]] as Array<[string, string | null]>).filter(([, v]) => v).map(([k, v]) => (
                    <div key={k}><dt className="text-xs text-faint">{k}</dt><dd className="whitespace-pre-wrap text-ink">{v}</dd></div>
                  ))}
                  {Object.entries(current.captions).map(([p, v]) => <div key={p}><dt className="text-xs text-faint">{PLATFORM_LABEL[p] ?? p} caption</dt><dd className="whitespace-pre-wrap text-ink">{v}</dd></div>)}
                </dl>
                {generalComments.map((c) => <CommentRow key={c.id} c={c} code={code} canEdit={canEdit} />)}
                {canEdit && (
                  <form action={addComment} className="grid gap-2 md:grid-cols-[7rem_1fr_auto] md:items-end">
                    <input type="hidden" name="code" value={code} /><input type="hidden" name="script" value={current.id} />
                    <Field label="Line"><input name="line" type="number" min={0} max={lines.length} placeholder="All" className={inputCls} /></Field>
                    <Field label="Comment on this version"><input name="body" maxLength={2000} className={inputCls} placeholder="e.g. Hook needs a sharper first line" /></Field>
                    <button className={buttonCls("secondary")}>Add comment</button>
                  </form>
                )}
                {isOwner && current.decision !== "approved" && (
                  <div className="rounded-lg border border-accent/30 bg-accent/5 p-3">
                    <h3 className="text-sm font-semibold text-ink">Your decision on version {current.version}</h3>
                    <p className="mb-2 text-xs text-muted">Approval applies to this exact text (fingerprint {current.sha.slice(0, 12)}). It moves the item to Script approved and into your recording queue.</p>
                    <div className="flex flex-wrap items-end gap-2">
                      <form action={decideScript}>
                        <input type="hidden" name="code" value={code} /><input type="hidden" name="script" value={current.id} /><input type="hidden" name="decision" value="approved" />
                        <button className={buttonCls("primary")}><Check className="size-3.5" /> Approve script</button>
                      </form>
                      <form action={decideScript} className="flex min-w-0 flex-1 flex-wrap items-end gap-2">
                        <input type="hidden" name="code" value={code} /><input type="hidden" name="script" value={current.id} /><input type="hidden" name="decision" value="changes_requested" />
                        <input name="comment" required maxLength={1000} placeholder="What should change" aria-label="What should change" className={cx(inputCls, "min-w-48 flex-1")} />
                        <button className={buttonCls("secondary")}>Request changes</button>
                      </form>
                    </div>
                  </div>
                )}
                {scripts.length > 1 && (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-xs text-muted hover:text-ink">All {scripts.length} versions</summary>
                    <div className="mt-2 overflow-x-auto"><table className="data-table w-full min-w-[560px] text-xs">
                      <thead><tr><th>Version</th><th>Saved</th><th>By</th><th>Note</th><th>Decision</th><th /></tr></thead>
                      <tbody>{scripts.map((s) => (
                        <tr key={s.id}>
                          <td>v{s.version}{s.id === current.id && <span className="ml-1 text-faint">(current)</span>}</td>
                          <td>{fmtDate(s.createdAt, true)}</td><td>{s.author ?? "Unknown"}</td><td className="max-w-64 truncate">{s.changeNote ?? ""}</td>
                          <td>{s.decision ? s.decision.replace("_", " ") : "None"}</td>
                          <td>{s.id !== current.id && <Link className="underline" href={`/production/${code}/compare?a=${s.version}&b=${current.version}`}>Compare with current</Link>}</td>
                        </tr>
                      ))}</tbody>
                    </table></div>
                  </details>
                )}
              </div>
            )}
          </Card>

          <Card>
            <CardHeader title={<span id="recording">Recording</span>} subtitle={`${sessions.length} session${sessions.length === 1 ? "" : "s"} · ${takes.length} take${takes.length === 1 ? "" : "s"}`} />
            {uploads
              ? <Notice tone="info">Upload each take&apos;s file here, from your phone or computer (MOV, MP4, M4V, M4A, WAV, JPG or PNG, up to 50 GB). It goes straight to the private footage bucket; if the connection drops, pick the same file again and it carries on. The server then reads the stored copy back to check it. You can still paste a Google Drive link instead. Once a take has a file, the item can move to Raw footage uploaded.</Notice>
              : <Notice tone="info">Footage stays in the shared Google Drive folder; nothing is uploaded here. Paste each take&apos;s Drive file link. Links are stored as given and aren&apos;t checked yet: SAIF Studio confirms the file when it reads it. Once a take has a link, the item can move to Raw footage uploaded.</Notice>}
            <div className="mt-3 flex flex-wrap gap-2">
              {canEdit && state && RECORDING.has(state) && !openSession && (
                <form action={startRecording} className="flex flex-wrap items-end gap-2">
                  <input type="hidden" name="code" value={code} />
                  <input name="location" maxLength={200} placeholder={mc.recording_location ?? "Location (optional)"} aria-label="Recording location" className={cx(inputCls, "w-56")} />
                  <button className={buttonCls("primary")} disabled={!currentApproved}><Video className="size-3.5" /> Start recording session</button>
                </form>
              )}
              {canEdit && openSession && (
                <form action={endRecording} className="flex flex-wrap items-end gap-2">
                  <input type="hidden" name="code" value={code} />
                  <input name="notes" maxLength={1000} placeholder="Session notes (optional)" aria-label="Session notes" className={cx(inputCls, "w-64")} />
                  <button className={buttonCls("secondary")}>Mark recording complete</button>
                </form>
              )}
            </div>
            {sessions.length > 0 && (
              <ul className="mt-3 space-y-1 text-xs text-muted">
                {sessions.map((s) => <li key={s.id}>{fmtDate(s.startedAt, true)}{s.endedAt ? ` to ${fmtDate(s.endedAt, true)}` : " · in progress"} · script v{s.scriptVersion ?? "?"}{s.location ? ` · ${s.location}` : ""}{s.notes ? ` · ${s.notes}` : ""}</li>)}
              </ul>
            )}
            {takes.length > 0 && (
              <div className="mt-3 overflow-x-auto"><table className="data-table w-full min-w-[480px] text-xs">
                <thead><tr><th>Take</th><th>Kind</th><th>File</th><th>Notes</th><th>Preferred</th></tr></thead>
                <tbody>{takes.map((t) => (
                  <tr key={t.id}>
                    <td className="font-medium text-ink">{t.name}</td><td>{t.kind === "broll" ? "B-roll" : t.kind}</td>
                    <td><TakeFile t={t} code={code} canEdit={canEdit && linkOpen} canUpload={canEdit && linkOpen && uploads} /></td><td className="max-w-64 truncate">{t.notes ?? ""}</td>
                    <td>{canEdit ? (
                      <form action={setPreferredTake}><input type="hidden" name="code" value={code} /><input type="hidden" name="id" value={t.id} /><input type="hidden" name="on" value={t.preferred ? "0" : "1"} />
                        <button className={cx("inline-flex items-center gap-1", t.preferred ? "text-warn" : "text-faint hover:text-muted")} aria-pressed={t.preferred}><Star className={cx("size-3.5", t.preferred && "fill-current")} />{t.preferred ? "Preferred" : "Mark"}</button>
                      </form>) : t.preferred ? "Yes" : ""}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
            {canEdit && (
              <form action={addTake} className="mt-3 grid gap-2 md:grid-cols-[1fr_9rem_2fr_auto] md:items-end">
                <input type="hidden" name="code" value={code} />
                <Field label="Take name"><input name="name" required maxLength={80} placeholder={`Take ${takes.length + 1}`} className={inputCls} /></Field>
                <Field label="Kind"><select name="kind" className={inputCls}><option value="main">Main</option><option value="broll">B-roll</option><option value="supplemental">Supplemental</option></select></Field>
                <Field label="Notes"><input name="notes" maxLength={1000} className={inputCls} /></Field>
                <button className={buttonCls("secondary")}>Log take</button>
                {linkOpen && <Field label="Google Drive file link (optional)" className="md:col-span-3"><input name="link" type="url" maxLength={2000} placeholder="https://drive.google.com/file/d/…/view" className={inputCls} /></Field>}
              </form>
            )}
          </Card>

          <StudioCard code={code} state={state} jobs={studio.jobs} renders={studio.renders} canEdit={canEdit} isOwner={user?.role === "owner"} configured={studioConfigured()} />

          <FinalEditCard code={code} state={state} view={finals} posts={postList} canEdit={canEdit} isOwner={isOwner} uploads={uploads} />

          <Card>
            <CardHeader title={<span id="brief">Creative brief</span>} subtitle="What this piece is for. Edits are recorded in the audit log." />
            <form action={updateBrief} className="grid gap-3 md:grid-cols-3">
              <fieldset disabled={!canEdit} className="contents">
                <input type="hidden" name="code" value={code} />
                <Field label="Working title" className="md:col-span-2"><input name="title" required maxLength={140} defaultValue={mc.working_title} className={inputCls} /></Field>
                <Field label="Workflow"><select name="workflow" defaultValue={workflow} className={inputCls}>{Object.entries(WORKFLOW_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
                <Field label="Content pillar"><input name="pillar" list="pillars" defaultValue={mc.pillar ?? ""} className={inputCls} /><datalist id="pillars">{pillarList.map((p) => <option key={p} value={p} />)}</datalist></Field>
                <Field label="Priority"><select name="priority" defaultValue={mc.priority} className={inputCls}>{Object.entries(PRIORITY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
                <Field label="Assigned to"><select name="assigned_to" defaultValue={mc.assigned_to ?? ""} className={inputCls}><option value="">Unassigned</option>{ASSIGNEES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
                <Field label="Record on"><input type="date" name="record_on" defaultValue={mc.record_on_text ?? ""} className={inputCls} /></Field>
                <Field label="Deadline"><input type="date" name="deadline" defaultValue={mc.deadline_at ? new Date(mc.deadline_at).toLocaleDateString("en-CA", { timeZone: "America/New_York" }) : ""} className={inputCls} /></Field>
                <Field label="Recommended duration (seconds)"><input type="number" min={1} name="target_duration_s" defaultValue={mc.target_duration_s ?? ""} className={inputCls} /></Field>
                {([["objective", "Objective"], ["target_audience", "Target audience"], ["core_message", "Core message"], ["emotional_response", "Intended emotional response"],
                  ["evidence", "Supporting evidence"], ["hook_direction", "Hook direction"], ["visual_direction", "Visual direction"], ["recording_location", "Filming location"],
                  ["camera_direction", "Camera and framing"], ["delivery_direction", "Emotional delivery"], ["cta", "Call to action"], ["experiment_design", "Experiment design"],
                  ["primary_metric", "Primary success metric"], ["secondary_metrics", "Secondary metrics"], ["concept_summary", "Notes"]] as Array<[string, string]>).map(([k, label]) => (
                  <Field key={k} label={label}><textarea name={k} rows={2} defaultValue={mc[k] ?? ""} className={areaCls} /></Field>
                ))}
                <Field label="Reference videos" hint="https links, separated by spaces or lines" className="md:col-span-2"><textarea name="reference_urls" rows={2} defaultValue={(mc.reference_urls ?? []).join("\n")} className={areaCls} /></Field>
                <Field label="Blocked reason" hint="Leave empty when nothing is blocking"><input name="blocked_reason" maxLength={300} defaultValue={mc.blocked_reason ?? ""} className={inputCls} /></Field>
                {canEdit && <div className="md:col-span-3"><button className={buttonCls("primary")}>Save brief</button></div>}
              </fieldset>
            </form>
            {(mc.reference_urls ?? []).length > 0 && (
              <ul className="mt-3 space-y-1 text-xs">{mc.reference_urls.map((u: string) => <li key={u}><a href={u} target="_blank" rel="noreferrer noopener" className="break-all text-info underline">{u}</a></li>)}</ul>
            )}
          </Card>
        </div>

        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader title="Approvals" subtitle="Permanent record; a change of mind is a new entry." />
            {approvals.length ? (
              <ul className="space-y-2 text-xs">{approvals.map((a, i) => (
                <li key={i} className="flex flex-col gap-0.5">
                  <span className="text-ink">{a.type.replace("_", " ")}: <span className={a.decision === "approved" ? "text-good" : "text-warn"}>{a.decision.replace("_", " ")}</span></span>
                  <span className="text-faint">{a.who} · {fmtDate(a.at, true)}{a.comment ? ` · ${a.comment}` : ""}</span>
                </li>
              ))}</ul>
            ) : <p className="text-xs text-muted">No decisions yet.</p>}
          </Card>
          {publications.length > 0 && (
            <Card>
              <CardHeader title="Publications" subtitle="Posts linked to this content" />
              <ul className="space-y-1.5 text-xs">{publications.map((p) => (
                <li key={p.id}><Link href={`/content/${p.id}`} className="text-ink hover:underline">{PLATFORM_LABEL[p.platform]}{p.isTrialReel ? " Trial Reel" : ""} · {fmtDate(p.publishedAt)}</Link></li>
              ))}</ul>
            </Card>
          )}
          <Card>
            <CardHeader title={<span className="inline-flex items-center gap-1.5"><History className="size-4" /> History</span>} subtitle="Every state change, newest first" />
            {transitions.length ? (
              <ol className="relative space-y-3 border-l border-line pl-4 text-xs">
                {transitions.map((t, i) => (
                  <li key={i}>
                    <span className="absolute -left-[5px] mt-1 size-2.5 rounded-full border border-line-2 bg-card" aria-hidden />
                    <p className="text-ink">{STATE_LABEL[t.to as ContentState]}</p>
                    <p className="text-faint">{t.who} · {fmtDate(t.at, true)}{t.from ? ` · from ${STATE_LABEL[t.from as ContentState]}` : ""}</p>
                    {t.reason && <p className="text-muted">{t.reason}</p>}
                  </li>
                ))}
              </ol>
            ) : <p className="text-xs text-muted">This item isn&apos;t tracked in the production pipeline.</p>}
          </Card>
        </div>
      </div>
    </div>
  );
}

function CommentRow({ c, code, canEdit }: { c: { id: string; body: string; who: string | null; at: Date; resolvedAt: Date | null }; code: string; canEdit: boolean }) {
  return (
    <div className={cx("my-1 ml-9 flex items-start justify-between gap-2 rounded-md border px-2 py-1.5 text-xs", c.resolvedAt ? "border-line text-faint" : "border-warn/30 bg-warn/5 text-ink")}>
      <span className="min-w-0"><span className="font-medium">{c.who ?? "Someone"}</span>: {c.body}<span className="ml-1 text-faint">{fmtDate(c.at, true)}</span></span>
      {canEdit && (
        <form action={resolveComment} className="shrink-0">
          <input type="hidden" name="code" value={code} /><input type="hidden" name="id" value={c.id} />{c.resolvedAt && <input type="hidden" name="reopen" value="1" />}
          <button className="text-2xs text-muted underline hover:text-ink">{c.resolvedAt ? "Reopen" : "Resolve"}</button>
        </form>
      )}
    </div>
  );
}

type TakeRow = { id: string; name: string; assetId: string | null; storageUri: string | null; sha256: string | null; assetVersion: number | null; purgedAt?: Date | null };

/** A take's footage: its uploaded file or Drive link (and whether it was checked), or a way to add one. */
function TakeFile({ t, code, canEdit, canUpload }: { t: TakeRow; code: string; canEdit: boolean; canUpload: boolean }) {
  const url = driveViewUrl(t.storageUri);
  const stored = !!t.storageUri?.startsWith("s3://");
  const form = (label: string) => (
    <form action={linkTakeFootage} className="flex items-center gap-1">
      <input type="hidden" name="code" value={code} /><input type="hidden" name="id" value={t.id} />
      <input name="link" type="url" required maxLength={2000} placeholder="Drive file link" aria-label={`Google Drive link for ${t.name}`} className={cx(inputCls, "h-7 w-44 text-xs")} />
      <button className={buttonCls("secondary")}>{label}</button>
    </form>
  );
  if (!t.assetId) {
    if (!canEdit) return <span className="text-faint">No file yet</span>;
    if (!canUpload) return form("Attach");
    return (
      <div className="flex flex-col gap-1">
        <FootageUpload code={code} takeId={t.id} takeName={t.name} />
        <details><summary className="cursor-pointer text-faint hover:text-muted">Or link from Google Drive</summary><div className="mt-1">{form("Attach")}</div></details>
      </div>
    );
  }
  if (t.purgedAt) return <span className="text-faint" title={`Deleted ${fmtDate(t.purgedAt)}`}>Raw file deleted 90 days after publishing</span>;
  return (
    <div className="flex flex-col gap-1">
      <span className="flex flex-wrap items-center gap-1.5">
        {stored ? <a href={`/api/media/footage/${t.assetId}`} className="text-accent hover:underline">Download file</a>
          : url ? <a href={url} target="_blank" rel="noreferrer noopener" className="text-accent hover:underline">Drive file</a> : <span>Stored file</span>}
        {t.sha256 ? <Badge tone="good">Checked</Badge> : <Badge tone="neutral">Not checked yet</Badge>}
      </span>
      {canEdit && (
        <details><summary className="cursor-pointer text-faint hover:text-muted">Replace file</summary>
          <div className="mt-1 flex flex-col gap-1">{canUpload && <FootageUpload code={code} takeId={t.id} takeName={t.name} label="Upload a new file" />}{form("Replace link")}</div>
        </details>
      )}
    </div>
  );
}

const STUDIO_DONE: Record<string, string> = {
  job: "Editing job saved.", approved: "Approval of this exact render saved.", revoked: "Approval withdrawn.",
  changes: "Change notes saved.", cancel: "Cancel request saved.",
};
const JOB_STATUS: Record<string, [string, "good" | "bad" | "warn" | "info" | "neutral"]> = {
  queued_to_send: ["Waiting to send", "warn"], sent: ["Sent", "info"], accepted: ["Accepted", "info"], media_validated: ["Footage checked", "info"],
  transcribed: ["Transcribed", "info"], editing: ["Editing", "info"], rendering: ["Rendering", "info"], review_required: ["Ready for review", "warn"],
  changes_requested: ["Changes requested", "warn"], approved: ["Approved", "good"], rejected: ["Rejected", "bad"], blocked: ["Blocked", "bad"],
  failed: ["Failed", "bad"], cancelled: ["Cancelled", "neutral"],
};
const SEND_STATES = new Set<ContentState>(["raw_footage_uploaded", "editing_queued", "edit_revisions_requested"]);
const CLOSED = new Set(["approved", "rejected", "failed", "cancelled"]);

const VERIFY: Record<string, [string, Tone]> = {
  pending: ["Checking the file", "info"], verified: ["Checked", "good"], mismatch: ["File doesn't match; upload again", "bad"], missing: ["File missing; upload again", "bad"],
};
const POST_STATUS: Record<string, string> = {
  awaiting_approval: "waiting for approval", approved: "approved", queued: "approved", uploading: "going out", processing: "going out",
  published: "posted", failed: "failed", manual_required: "check the platform", cancelled: "cancelled",
};
const fmtSize = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`;

/** The finished edit you upload yourself (from any editor), its approval bound to the file's fingerprint, and its posts. */
function FinalEditCard({ code, state, view, posts: list, canEdit, isOwner, uploads }: {
  code: string; state: ContentState | null; view: FinalEditView; posts: PostRow[]; canEdit: boolean; isOwner: boolean; uploads: boolean;
}) {
  const latest = view.versions[0] ?? null;
  const open = !state || idx(state) < idx("published");
  const live = list.filter((p) => p.status !== "cancelled");
  return (
    <Card>
      <CardHeader title={<span id="final-edit" className="scroll-mt-20">Finished edit and publishing</span>}
        subtitle={view.approved ? `Approved: v${view.approved.version} (${view.approved.sha256.slice(0, 8)})` : latest ? `${view.versions.length} version${view.versions.length === 1 ? "" : "s"} uploaded, none approved` : "Upload the finished video, approve it, then publish it"}
        info="The approval is tied to the file's SHA-256 fingerprint, checked by the server after upload. A new upload needs a new approval. Posts always send the approved file." />
      {view.versions.length > 0 && (
        <ul className="divide-y divide-line text-sm">
          {view.versions.map((v) => {
            const [label, tone] = VERIFY[v.verify ?? (v.sha256 ? "verified" : "pending")] ?? ["Unknown", "neutral" as Tone];
            const isApproved = view.approved?.assetId === v.id;
            return (
              <li key={v.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="font-medium">v{v.version}</span>
                <span className="min-w-0 truncate text-xs text-muted">{v.fileName ?? "file"} · {fmtSize(v.bytes)} · {fmtDate(v.createdAt, true)}</span>
                {isApproved ? <Badge tone="good">Approved</Badge> : <Badge tone={tone}>{label}</Badge>}
                {v.sha256 && <span className="font-mono text-2xs text-faint" title={v.sha256}>{v.sha256.slice(0, 8)}</span>}
                <span className="flex-1" />
                <a href={`/api/media/footage/${v.id}`} className={buttonCls("ghost")}>Watch</a>
                {isOwner && open && v.id === latest?.id && v.sha256 && !isApproved && (
                  <form action={approveFinalEditAction}>
                    <input type="hidden" name="code" value={code} /><input type="hidden" name="asset" value={v.id} /><input type="hidden" name="sha" value={v.sha256} />
                    <button className={buttonCls("primary")} title="Approve exactly this file"><Check className="size-3.5" /> Approve this edit</button>
                  </form>
                )}
                {isOwner && isApproved && open && (
                  <form action={revokeFinalEditAction}><input type="hidden" name="code" value={code} /><button className={buttonCls("ghost")}>Withdraw approval</button></form>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {canEdit && open && (
        uploads
          ? <div className="mt-3"><FootageUpload code={code} takeName="finished edit" purpose="final_edit" label={latest ? "Upload a new version" : "Upload the finished edit"} /></div>
          : <p className="mt-3 text-xs text-muted">Uploads aren&apos;t configured on this server.</p>
      )}
      {(view.approved || live.length > 0) && (
        <div className="mt-4 space-y-2 border-t border-line pt-3">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-muted">Posts</span>
            <span className="flex-1" />
            {canEdit && view.approved && open && <Link href={`/publishing/new?code=${encodeURIComponent(code)}`} className={buttonCls("primary")}>Publish</Link>}
          </div>
          {live.length === 0 ? <p className="text-xs text-muted">No posts yet.</p> : (
            <ul className="space-y-1 text-xs">{live.map((p) => (
              <li key={p.id}><Link href={`/publishing#post-${p.id}`} className="text-ink hover:underline">{PLATFORM_LABEL[p.platform]} @{p.handle.replace(/^@/, "")}</Link>
                <span className="text-muted"> · {POST_STATUS[p.status] ?? p.status}{p.status === "published" ? ` ${fmtDate(p.publishedAt, true)}` : ""}</span></li>
            ))}</ul>
          )}
        </div>
      )}
    </Card>
  );
}

/** Editing with SAIF Studio: send a job, follow its progress, and decide on each exact render. */
function StudioCard({ code, state, jobs, renders, canEdit, isOwner, configured }: {
  code: string; state: ContentState | null; jobs: StudioJobView[]; renders: StudioRenderView[]; canEdit: boolean; isOwner: boolean; configured: boolean;
}) {
  const open = jobs.find((j) => !CLOSED.has(j.status));
  const canSend = canEdit && !!state && SEND_STATES.has(state) && !open;
  return (
    <Card>
      <CardHeader title={<span id="editing">Editing (SAIF Studio)</span>} subtitle={jobs.length ? `${jobs.length} job${jobs.length === 1 ? "" : "s"} · ${renders.length} render${renders.length === 1 ? "" : "s"}` : "Studio edits the footage; you approve the exact file here"} />
      {!configured && <Notice tone="info">SAIF Studio isn&apos;t connected yet. Sending jobs turns on once Studio is running and its address and secrets are set on the server. Nothing is sent or simulated until then.</Notice>}
      {canSend && (
        <form action={sendToStudio} className="mt-3 grid gap-2 md:grid-cols-[12rem_1fr_auto] md:items-end">
          <input type="hidden" name="code" value={code} />
          <Field label="Template"><select name="template" className={inputCls} disabled={!configured}>{TEMPLATES.map((t) => <option key={t} value={t}>{t.replace(/_/g, " ")}</option>)}</select></Field>
          <Field label="Notes for the editor (optional)"><input name="notes" maxLength={2000} className={inputCls} disabled={!configured} /></Field>
          <button className={buttonCls("primary")} disabled={!configured}>Send to SAIF Studio</button>
          <p className="text-2xs text-faint md:col-span-3">Sends the approved script and every take linked from Google Drive. Studio returns versions for review; nothing is published.</p>
        </form>
      )}
      {jobs.length > 0 && (
        <ul className="mt-3 space-y-2 text-xs">
          {jobs.map((j) => {
            const [label, tone] = JOB_STATUS[j.status] ?? [j.status, "neutral"];
            return (
              <li key={j.jobId} className="rounded-lg bg-white/[0.03] px-3 py-2 ring-1 ring-white/5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-ink">{j.jobId}</span><Badge tone={tone}>{label}</Badge>
                  {j.atRisk && <Badge tone="warn">Deadline at risk</Badge>}
                  <span className="text-faint">{j.template.replace(/_/g, " ")} · sent by {j.who ?? "?"} · updated {fmtDate(j.updatedAt, true)}{j.latestVersion ? ` · v${j.latestVersion}` : ""}{j.eta && !CLOSED.has(j.status) ? ` · Studio estimates ${fmtDate(j.eta, true)}` : ""}</span>
                  {canEdit && !CLOSED.has(j.status) && configured && (
                    <form action={cancelStudio} className="ml-auto"><input type="hidden" name="code" value={code} /><input type="hidden" name="job" value={j.jobId} /><button className="text-faint hover:text-bad">Cancel job</button></form>
                  )}
                </div>
                {(j.blockedReason || j.message) && <p className="mt-1 text-muted">{j.blockedReason ? `${j.blockedReason.replace(/_/g, " ")}: ` : ""}{j.message}</p>}
                {j.outbox.map((o, i) => (
                  <p key={i} className={cx("mt-1", o.status === "rejected" ? "text-bad" : "text-warn")}>
                    {o.kind === "job" ? "The job" : `The ${o.kind}`} {o.status === "rejected" ? `was refused by Studio (${o.lastHttp})` : o.status === "gave_up" ? "could not be delivered; retries stopped" : `is waiting to be sent (${o.attempts} attempt${o.attempts === 1 ? "" : "s"}${o.lastError ? `, last: ${o.lastError}` : ""})`}
                  </p>
                ))}
              </li>
            );
          })}
        </ul>
      )}
      {renders.length > 0 && (
        <div className="mt-3 overflow-x-auto"><table className="data-table w-full min-w-[560px] text-xs">
          <thead><tr><th>Version</th><th>Render</th><th>Fingerprint</th><th>Length</th><th>Decision</th></tr></thead>
          <tbody>{renders.map((r) => <RenderRow key={r.renderId} r={r} code={code} canEdit={canEdit} isOwner={isOwner} />)}</tbody>
        </table></div>
      )}
    </Card>
  );
}

function RenderRow({ r, code, canEdit, isOwner }: { r: StudioRenderView; code: string; canEdit: boolean; isOwner: boolean }) {
  const d = r.decision;
  const live = d && d.decision === "approved" && !d.revoked;
  return (
    <tr>
      <td className="font-medium text-ink">v{r.version}{r.kind === "trial_variant" ? " (trial)" : ""}</td>
      <td className="whitespace-nowrap font-mono">{r.renderId}</td>
      <td className="font-mono text-faint" title={r.sha256}>{r.sha256.slice(0, 12)}…</td>
      <td>{r.durationMs ? fmtDuration(Math.round(r.durationMs / 1000)) : "—"}</td>
      <td className="min-w-64">
        {live && (
          <div className="space-y-1">
            <span className="flex flex-wrap items-center gap-1.5"><Badge tone={d.confirmed ? "good" : d.studioRefused ? "bad" : "warn"}>{d.confirmed ? "Approved, confirmed by Studio" : d.studioRefused ? `Studio refused: ${d.studioRefused.replace(/_/g, " ")}` : "Approved, waiting for Studio to confirm"}</Badge><span className="text-faint">{d.who} · {fmtDate(d.at, true)}</span></span>
            {isOwner && (
              <details><summary className="cursor-pointer text-faint hover:text-muted">Withdraw approval</summary>
                <form action={revokeStudioApproval} className="mt-1 flex gap-1"><input type="hidden" name="code" value={code} /><input type="hidden" name="approval" value={d.approvalId} />
                  <input name="reason" maxLength={1000} placeholder="Why (optional)" aria-label="Reason for withdrawing" className={cx(inputCls, "h-7 text-xs")} /><button className={buttonCls("secondary")}>Withdraw</button></form>
              </details>
            )}
          </div>
        )}
        {d && !live && <span className="text-muted">{d.revoked ? "Approval withdrawn" : d.decision === "changes_requested" ? "Changes requested" : d.decision} · {d.who} · {fmtDate(d.at, true)}</span>}
        {!live && r.latestForJob && canEdit && (
          <div className="mt-1 flex flex-col gap-1">
            {isOwner && (
              <form action={approveStudioRender} className="flex gap-1"><input type="hidden" name="code" value={code} /><input type="hidden" name="render" value={r.renderId} /><input type="hidden" name="sha" value={r.sha256} />
                <input name="comment" maxLength={1000} placeholder="Comment (optional)" aria-label={`Approval comment for ${r.renderId}`} className={cx(inputCls, "h-7 text-xs")} />
                <button className={buttonCls("primary")}><Check className="size-3.5" /> Approve this exact file</button></form>
            )}
            <details><summary className="cursor-pointer text-faint hover:text-muted">Request changes</summary>
              <form action={requestStudioChanges} className="mt-1 flex flex-col gap-1"><input type="hidden" name="code" value={code} /><input type="hidden" name="render" value={r.renderId} />
                <textarea name="notes" required rows={3} maxLength={4000} placeholder={"0:03 cut the pause\n0:12 punch in on the line"} aria-label={`Change notes for ${r.renderId}`} className={cx(inputCls, "text-xs")} />
                <button className={buttonCls("secondary")}>Send notes</button></form>
            </details>
          </div>
        )}
        {!d && !r.latestForJob && <span className="text-faint">Superseded by a newer version</span>}
      </td>
    </tr>
  );
}
