import Link from "next/link";
import { Check, X } from "lucide-react";
import { Badge, Card, CardHeader, Notice, buttonCls } from "./ui";
import { fmtDate } from "../lib/format";
import { clientApp } from "../../src/mcp/oauth";
import type { ChatDraft } from "../lib/data/decisions";
import type { TaskRow } from "../lib/data/agents";
import { BRIEF_LABELS } from "../../src/agents/brief";
import { decideAgentResult, decideChatDraft } from "../app/(app)/agents/actions";

const AGENT_NAME: Record<string, string> = { all: "everyone", creative_director: "the Chief Creative Director", editorial_director: "the Editorial Director", intelligence_director: "the Chief Intelligence Officer" };

/** Drafts from Hakim's own AI chats (MCP connector). Nothing happens until he accepts one. */
export function ChatDrafts({ drafts, back, title = true, bare = false }: { drafts: ChatDraft[]; back: string; title?: boolean; bare?: boolean }) {
  const list = (
    <ul className="space-y-3">
      {drafts.map((d) => (
        <li key={d.id} className="rounded-lg border border-line p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="accent">{d.kind === "war_room_message" ? `Message to ${AGENT_NAME[d.payload.to] ?? d.payload.to}` : d.kind === "creative_assignment" ? "Creative assignment" : `Script draft for ${d.payload.code}`}</Badge>
            <span className="text-faint">from {clientApp(d.redirectUris)} · {fmtDate(d.createdAt, true)}</span>
          </div>
          {d.kind === "script_draft" && <div className="mt-2 font-medium text-ink">{d.payload.title}</div>}
          {d.kind === "creative_assignment" ? <BriefView b={d.payload} open /> : <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-sidebar p-2 font-sans text-ink">{d.payload.body}</pre>}
          {d.kind === "script_draft" && d.payload.hooks?.length > 0 && (
            <ul className="mt-2 list-disc pl-4 text-muted">{(d.payload.hooks as string[]).map((h, i) => <li key={i}>{h}</li>)}</ul>
          )}
          {d.kind !== "creative_assignment" && d.payload.notes && <p className="mt-2 text-muted">Notes: {d.payload.notes}</p>}
          <form action={decideChatDraft} className="mt-3 flex gap-2">
            <input type="hidden" name="id" value={d.id} /><input type="hidden" name="back" value={back} />
            <button name="answer" value="approve" className={buttonCls("primary")}><Check className="size-3.5" />{d.kind === "war_room_message" ? "Send it" : d.kind === "creative_assignment" ? "Accept: create the content and request the script" : "Save as a new script version"}</button>
            <button name="answer" value="reject" className={buttonCls("secondary")}><X className="size-3.5" />Reject</button>
          </form>
        </li>
      ))}
    </ul>
  );
  if (bare) return list;
  return (
    <Card>
      <div id="chat-drafts" />
      {title && <CardHeader title="Drafts from your AI chats" subtitle="Your connected Claude or ChatGPT chats sent these. Nothing is sent or saved until you accept it." />}
      {list}
    </Card>
  );
}

export function DraftView({ d, open }: { d: Record<string, unknown>; open: boolean }) {
  const hooks = Array.isArray(d.hooks) ? (d.hooks as Array<{ label: string; text: string }>) : [];
  const captions = (d.captions ?? {}) as Record<string, string>;
  const row = (k: string, v: unknown) => (v ? <div><dt className="text-faint">{k}</dt><dd className="whitespace-pre-wrap text-muted">{String(v)}</dd></div> : null);
  return (
    <details className="mt-2" open={open}>
      <summary className="cursor-pointer text-xs text-muted hover:text-ink">Draft: {String(d.title ?? "")}{d.estimated_seconds ? ` (~${d.estimated_seconds}s)` : ""}</summary>
      <div className="mt-2 space-y-2 rounded-lg bg-black/30 p-3 text-xs">
        {d.notes_for_owner ? <Notice tone="warn">{String(d.notes_for_owner)}</Notice> : null}
        <div><p className="text-faint">Hooks</p><ul className="mt-0.5 space-y-0.5">{hooks.map((h) => <li key={h.label} className="text-ink"><span className="font-mono text-faint">{h.label}</span> {h.text}</li>)}</ul></div>
        <div><p className="text-faint">Script</p><pre className="mt-0.5 whitespace-pre-wrap font-sans leading-relaxed text-ink">{String(d.body ?? "")}</pre></div>
        <dl className="grid gap-2 sm:grid-cols-2">
          {row("Visual hook", d.visual_hook)}{row("On-screen text", d.on_screen_text)}{row("B-roll", d.broll)}{row("Delivery", d.delivery_notes)}{row("Call to action", d.cta)}
          {row("Instagram caption", captions.instagram)}{row("TikTok caption", captions.tiktok)}{row("YouTube caption", captions.youtube)}
        </dl>
      </div>
    </details>
  );
}

/** A finished agent result (today: a script draft) waiting for the owner. Using it saves a new script version, which
 *  still needs the normal script approval before recording. */
export function AgentResult({ t, back }: { t: TaskRow; back: string }) {
  return (
    <li className="rounded-lg border border-line p-3 text-xs">
      <p className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-2xs text-faint">{t.code}</span><span className="text-sm font-medium text-ink">{t.title}</span>
      </p>
      <p className="mt-0.5 text-2xs text-faint">
        {t.agent} · {t.contentCode ? <Link href={`/production/${t.contentCode}`} className="underline hover:text-ink">{t.contentCode}</Link> : "no content"} · finished {t.finishedAt ? fmtDate(t.finishedAt, true) : "recently"}
      </p>
      {t.output && (t.kind === "creative_brief" ? <BriefView b={t.output} open={false} /> : <DraftView d={t.output} open={false} />)}
      <form action={decideAgentResult} className="mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-2">
        <input type="hidden" name="id" value={t.id} /><input type="hidden" name="sha" value={t.outputSha ?? ""} /><input type="hidden" name="back" value={back} />
        <button name="decision" value="accept" className={buttonCls("primary")}><Check className="size-4" /> {t.kind === "creative_brief" ? "Accept: create the content and request the script" : "Use as a new script version"}</button>
        <button name="decision" value="discard" className={buttonCls("secondary")}><X className="size-3.5" /> Discard</button>
        <span className="text-2xs text-faint">{t.kind === "creative_brief" ? "Creates the content item with this brief and queues the Editorial Director's script draft. The script still needs your approval." : "The script still needs your normal approval before recording."}</span>
      </form>
    </li>
  );
}

/** A structured creative assignment: every field the directive lists, in its order. */
export function BriefView({ b, open }: { b: Record<string, unknown>; open: boolean }) {
  const v = (x: unknown) => (Array.isArray(x) ? x.join(", ") : x == null ? "" : String(x));
  return (
    <details className="mt-2" open={open}>
      <summary className="cursor-pointer text-xs text-muted hover:text-ink">Brief: {v(b.working_title)}</summary>
      <div className="mt-2 space-y-2 rounded-lg bg-black/30 p-3 text-xs">
        {b.notes_for_owner ? <Notice tone="warn">{v(b.notes_for_owner)}</Notice> : null}
        <dl className="grid gap-2 sm:grid-cols-2">
          {BRIEF_LABELS.map(([k, label]) => (
            <div key={k} className={k === "evidence" || k === "experiment_design" ? "sm:col-span-2" : undefined}>
              <dt className="text-faint">{label}</dt>
              <dd className={v(b[k]) ? "whitespace-pre-wrap text-ink" : "text-faint"}>{v(b[k]) || "Not given"}</dd>
            </div>
          ))}
        </dl>
        <p className="text-2xs text-faint">Content ID is assigned when you accept. Assigned agent: the Editorial Director. Approval: yours here, then your normal script approval.</p>
      </div>
    </details>
  );
}
