"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, MessagesSquare, Send } from "lucide-react";
import { Badge, Card, CardHeader, buttonCls, cx } from "../../../components/ui";
import { areaCls, inputCls } from "../../../components/production";
import type { ThreadMessage, ThreadRow, ThreadWork } from "../../../lib/data/agents";
import { sendChat } from "./actions";

/**
 * Live conversations: new messages and agent replies appear without reloading the page. While an agent is working the view
 * checks every 3 seconds (15 seconds otherwise, and not at all while the tab is hidden); the server answers 204 when nothing
 * changed. Sending happens in place: your message shows at once, then each agent's "thinking…" line until its reply lands.
 */
export interface OrgAgentOption { slug: string; name: string; on: boolean }
type Pending = ThreadMessage & { failed?: string };

const usd = (n: number) => `$${n.toFixed(n > 0 && n < 0.1 ? 3 : 2)}`;
const FAST_MS = 3000;
const SLOW_MS = 15000;

export function Conversations({ initial, initialStamp, agents, isOwner, active }: {
  initial: ThreadRow[]; initialStamp: string; agents: OrgAgentOption[]; isOwner: boolean; active?: string;
}) {
  const router = useRouter();
  const [threads, setThreads] = useState(initial);
  const [open, setOpen] = useState<Record<string, boolean>>(() => {
    const o: Record<string, boolean> = {};
    if (initial[0]) o[initial[0].id] = true;
    if (active) o[active] = true;
    return o;
  });
  const [pending, setPending] = useState<Record<string, Pending[]>>({});
  const [newError, setNewError] = useState<string | null>(null);
  const [sendingNew, setSendingNew] = useState(false);
  const [offline, setOffline] = useState<string | null>(null);
  const stamp = useRef(initialStamp);
  const busy = useRef(0);
  const lastOpen = useRef(initial.reduce((n, t) => n + t.work.length, 0));

  const poll = useCallback(async () => {
    try {
      const r = await fetch(`/api/agents/conversations?v=${encodeURIComponent(stamp.current)}`, { cache: "no-store" });
      if (r.status === 204) { setOffline(null); return; }
      if (r.status === 401) { setOffline("You've been signed out. Reload the page to sign in again."); return; }
      if (!r.ok || !r.headers.get("content-type")?.includes("json")) { setOffline("Live updates paused: couldn't reach the server. Retrying…"); return; }
      const data = (await r.json()) as { v: string; threads: ThreadRow[] };
      stamp.current = data.v;
      setOffline(null);
      setThreads(data.threads);
      const work = data.threads.reduce((n, t) => n + t.work.length, 0);
      // Something finished: refresh the rest of the page (task list, spend) without touching this view's state.
      if (work < lastOpen.current) router.refresh();
      lastOpen.current = work;
    } catch {
      setOffline("Live updates paused: couldn't reach the server. Retrying…");
    }
  }, [router]);

  const working = threads.some((t) => t.work.some((w) => w.status === "running" || w.status === "ready" || w.status === "pending"));
  const sending = Object.values(pending).some((p) => p.some((m) => !m.failed)) || sendingNew;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const loop = async () => {
      if (!document.hidden) await poll();
      if (!stopped) timer = setTimeout(loop, working || sending ? FAST_MS : SLOW_MS);
    };
    timer = setTimeout(loop, working || sending ? FAST_MS : SLOW_MS);
    const onVisible = () => { if (!document.hidden) { clearTimeout(timer); void loop(); } };
    document.addEventListener("visibilitychange", onVisible);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [poll, working, sending]);

  async function send(threadId: string | null, to: string, body: string, extra: { title?: string; test?: boolean } = {}): Promise<{ ok: boolean; error?: string; threadId?: string }> {
    busy.current++;
    try {
      const r = await sendChat({ thread: threadId, to, body, ...extra });
      if (!r.ok) return { ok: false, error: r.error };
      await poll();
      return { ok: true, threadId: r.threadId };
    } catch {
      return { ok: false, error: "Couldn't send. Check your connection and try again." };
    } finally {
      busy.current--;
    }
  }

  async function reply(t: ThreadRow, to: string, body: string) {
    const toName = to === "all" ? "Everyone" : agents.find((a) => a.slug === to)?.name ?? to;
    const temp: Pending = { id: -Date.now(), type: "message", from: "You", fromAgent: false, to: toName, body, title: null, deliverable: null, deliverableTitle: null, taskCode: null, when: "Sending…" };
    setPending((p) => ({ ...p, [t.id]: [...(p[t.id] ?? []), temp] }));
    const r = await send(t.id, to, body);
    setPending((p) => ({
      ...p,
      [t.id]: r.ok ? (p[t.id] ?? []).filter((m) => m.id !== temp.id) : (p[t.id] ?? []).map((m) => (m.id === temp.id ? { ...m, failed: r.error, when: "Not sent" } : m)),
    }));
    return r.ok;
  }

  async function startNew(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const body = String(f.get("body") ?? "").trim();
    if (!body || sendingNew) return;
    setSendingNew(true);
    setNewError(null);
    const r = await send(null, String(f.get("to") ?? "creative_director"), body, { title: String(f.get("title") ?? ""), test: f.get("test") === "1" });
    setSendingNew(false);
    if (!r.ok) { setNewError(r.error ?? "Couldn't send."); return; }
    form.reset();
    if (r.threadId) setOpen((o) => ({ ...o, [r.threadId!]: true }));
  }

  const notOn = agents.filter((a) => !a.on).map((a) => a.name);
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><MessagesSquare className="size-4" /> Conversations <LiveDot paused={!!offline} fast={working || sending} /></span>}
        subtitle="Write to one agent or to the whole organization. Replies appear here as they arrive, no reload needed. The Chief Creative Director can hand focused pieces of work to the other two; their reports come back to it, and it sends you one combined answer. Agents advise only: nothing here creates content, assigns production work or publishes." />
      {offline && <p className="mb-2 rounded-lg bg-warn/10 px-3 py-2 text-xs text-warn ring-1 ring-inset ring-warn/25">{offline}</p>}
      {isOwner && (
        <form onSubmit={startNew} className="grid gap-2 sm:grid-cols-[14rem_1fr]">
          <label className="block text-xs text-muted">To
            <select name="to" defaultValue="creative_director" className={cx(inputCls, "mt-1")}>
              <option value="all">Everyone (each agent answers)</option>{agents.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
            </select></label>
          <label className="block text-xs text-muted">Conversation title (optional)
            <input name="title" maxLength={200} placeholder="e.g. Ideas for January" className={cx(inputCls, "mt-1")} /></label>
          <label className="block text-xs text-muted sm:col-span-2">Message
            <textarea name="body" required rows={3} maxLength={8000} onKeyDown={submitOnEnter} placeholder="Start a new conversation" className={cx(areaCls, "mt-1")} /></label>
          <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
            <button disabled={sendingNew} className={buttonCls("primary")}><Send className="size-4" /> {sendingNew ? "Sending…" : "Send"}</button>
            <label className="flex items-center gap-1 text-2xs text-faint"><input type="checkbox" name="test" value="1" /> Mark as a test (non-sensitive data)</label>
            <span className="text-2xs text-faint">Enter sends, Shift+Enter adds a line.</span>
            {notOn.length > 0 && <span className="text-2xs text-faint">Not running yet: {notOn.join(", ")}. Their part waits and says why.</span>}
            {newError && <span className="text-xs text-bad" role="alert">{newError}</span>}
          </div>
        </form>
      )}
      {threads.length === 0 ? <p className="mt-3 text-sm text-muted">No conversations yet.</p> : (
        <ul className="mt-3 space-y-2">
          {threads.map((t) => (
            <Thread key={t.id} t={t} open={!!open[t.id]} toggle={() => setOpen((o) => ({ ...o, [t.id]: !o[t.id] }))}
              pending={pending[t.id] ?? []} agents={agents} isOwner={isOwner} onReply={(to, body) => reply(t, to, body)}
              dismiss={(id) => setPending((p) => ({ ...p, [t.id]: (p[t.id] ?? []).filter((m) => m.id !== id) }))} />
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Enter sends the form; Shift+Enter (or IME composition) keeps typing. */
function submitOnEnter(e: KeyboardEvent<HTMLTextAreaElement>) {
  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
    e.preventDefault();
    e.currentTarget.form?.requestSubmit();
  }
}

function LiveDot({ paused, fast }: { paused: boolean; fast: boolean }) {
  return (
    <span className="inline-flex items-center gap-1 text-2xs font-normal text-faint" title={paused ? "Live updates paused" : fast ? "Checking every few seconds" : "Live"}>
      <span className={cx("size-1.5 rounded-full", paused ? "bg-warn" : "bg-good", !paused && fast && "animate-pulse")} />{paused ? "Paused" : "Live"}
    </span>
  );
}

function Thread({ t, open, toggle, pending, agents, isOwner, onReply, dismiss }: {
  t: ThreadRow; open: boolean; toggle: () => void; pending: Pending[]; agents: OrgAgentOption[]; isOwner: boolean;
  onReply: (to: string, body: string) => Promise<boolean>; dismiss: (id: number) => void;
}) {
  const scroller = useRef<HTMLOListElement>(null);
  const nearBottom = useRef(true);
  const count = t.messages.length + pending.length + t.work.length;
  // Replies go where the conversation started (one agent or everyone) unless you pick someone else.
  const [to, setTo] = useState(() => {
    const first = t.messages.find((m) => !m.fromAgent)?.to;
    return first === "Everyone" ? "all" : agents.find((a) => a.name === first)?.slug ?? "creative_director";
  });
  const [text, setText] = useState("");

  // Follow new messages like a chat, unless you've scrolled up to read something.
  useEffect(() => {
    const el = scroller.current;
    if (el && open && nearBottom.current) el.scrollTop = el.scrollHeight;
  }, [count, open]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const body = text.trim();
    if (!body) return;
    setText("");
    nearBottom.current = true;
    const ok = await onReply(to, body);
    if (!ok) setText((cur) => cur || body);
  }

  const thinking = t.work.filter((w) => w.status === "running").length;
  return (
    <li id={`t-${t.id}`} className="rounded-lg bg-white/[0.03] ring-1 ring-white/5">
      <button type="button" onClick={toggle} aria-expanded={open} className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left text-sm">
        <ChevronDown className={cx("size-4 shrink-0 text-faint transition-transform", !open && "-rotate-90")} />
        <span className="font-medium text-ink">{t.title}</span>
        {t.isTest && <Badge>Test</Badge>}
        {thinking > 0 ? <Badge tone="accent" dot>{thinking === 1 ? "1 agent thinking" : `${thinking} agents thinking`}</Badge>
          : t.open > 0 && <Badge tone="info" dot>{t.open} in progress</Badge>}
        <span className="text-2xs text-faint">{t.messages.length} messages · {usd(t.costUsd)} · {t.when}</span>
      </button>
      {open && (
        <>
          <ol ref={scroller} onScroll={(e) => { const el = e.currentTarget; nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120; }}
            className="max-h-[65vh] space-y-2 overflow-y-auto px-3 pb-3" aria-live="polite">
            {t.messages.map((m) => <Message key={m.id} m={m} />)}
            {pending.map((m) => (
              <li key={m.id} className="ml-auto max-w-[92%] sm:max-w-[80%]">
                <Bubble m={m} mine dim={!m.failed} />
                {m.failed && <p className="mt-1 text-right text-2xs text-bad">{m.failed} <button type="button" onClick={() => dismiss(m.id)} className="underline">Dismiss</button></p>}
              </li>
            ))}
            {t.work.map((w) => <WorkLine key={w.id} w={w} />)}
          </ol>
          {isOwner && (
            <form onSubmit={submit} className="flex flex-wrap items-end gap-2 border-t border-line px-3 py-2">
              <select value={to} onChange={(e) => setTo(e.target.value)} aria-label="Reply to" className={cx(inputCls, "w-full sm:w-auto")}>
                <option value="all">Everyone</option>{agents.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
              </select>
              <textarea value={text} onChange={(e) => setText(e.target.value)} onKeyDown={submitOnEnter} rows={Math.min(6, Math.max(1, text.split("\n").length))}
                maxLength={8000} aria-label="Reply" placeholder="Reply in this conversation" className={cx(areaCls, "min-w-0 flex-1")} />
              <button disabled={!text.trim()} className={buttonCls("primary")} aria-label="Send reply"><Send className="size-3.5" /> Send</button>
            </form>
          )}
        </>
      )}
    </li>
  );
}

function Message({ m }: { m: ThreadMessage }) {
  const mine = !m.fromAgent;
  return <li className={cx("max-w-[92%] sm:max-w-[80%]", mine && "ml-auto")}><Bubble m={m} mine={mine} /></li>;
}

function Bubble({ m, mine, dim }: { m: ThreadMessage; mine: boolean; dim?: boolean }) {
  return (
    <div className={cx("rounded-xl p-2.5 text-xs ring-1 ring-inset", mine ? "bg-accent/10 ring-accent/25" : "bg-black/25 ring-white/5", dim && "opacity-70")}>
      <p className="flex flex-wrap items-center gap-1.5 text-2xs text-faint">
        <span className="font-medium text-muted">{m.from}</span> to <span className="text-muted">{m.to}</span>
        {m.type !== "message" && m.type !== "report" && <Badge>{m.type}</Badge>}{m.taskCode && <span className="font-mono">{m.taskCode}</span>}<span>{m.when}</span>
      </p>
      {m.title && <p className="mt-1 font-medium text-ink">{m.title}</p>}
      <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-ink">{m.body}</p>
      {m.deliverable && (
        <details className="mt-1"><summary className="cursor-pointer text-muted hover:text-ink">{m.deliverableTitle ?? "Deliverable"}</summary>
          <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-black/30 p-2 font-sans text-xs leading-relaxed text-muted">{m.deliverable}</pre></details>
      )}
    </div>
  );
}

function WorkLine({ w }: { w: ThreadWork }) {
  const [text, tone] = workText(w);
  return (
    <li className={cx("flex max-w-[92%] items-start gap-2 rounded-xl px-2.5 py-2 text-xs sm:max-w-[80%]", tone)} data-work={w.status}>
      {w.status === "running" ? <Dots /> : <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-current opacity-70" />}
      <span>{text}</span>
    </li>
  );
}

function workText(w: ThreadWork): [string, string] {
  const who = w.agent;
  switch (w.status) {
    case "running": return [`${who} is thinking…`, "bg-black/25 text-muted"];
    case "ready": return [w.note ? `${who} is waiting: ${w.note}` : `${who} is up next…`, "bg-black/20 text-faint"];
    case "pending": return [w.kind === "org_synthesis" ? `${who} is waiting for the team's reports, then answers you` : `${who} is waiting on another task`, "bg-black/20 text-faint"];
    case "blocked": return [`${who} can't answer yet: ${w.note ?? "blocked"}`, "bg-warn/10 text-warn"];
    case "failed": return [`${who} couldn't answer: ${w.note ?? "failed"}. You can retry it in the task list below.`, "bg-bad/10 text-bad"];
    default: return [`${who}: ${w.status}`, "bg-black/20 text-faint"];
  }
}

function Dots() {
  return (
    <span className="mt-1 inline-flex shrink-0 gap-0.5" aria-hidden>
      {[0, 150, 300].map((d) => <span key={d} className="size-1.5 animate-bounce rounded-full bg-current" style={{ animationDelay: `${d}ms` }} />)}
    </span>
  );
}
