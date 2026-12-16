import Link from "next/link";
import { Bot, Check, ListTodo, MessagesSquare, Power, RotateCcw, Send, X } from "lucide-react";
import { agentsOverview, agentTasks, agentThreads, draftableContent, PROVIDER_LABEL, taskCounts, type AgentRow, type TaskRow, type TaskView, type ThreadRow } from "../../../lib/data/agents";
import { currentUser } from "../../../lib/session";
import { fmtDate } from "../../../lib/format";
import { STATE_LABEL, type ContentState } from "../../../lib/production";
import { Badge, Card, CardHeader, EmptyState, Notice, PageHeader, buttonCls, cx, type Tone } from "../../../components/ui";
import { Field, areaCls, inputCls } from "../../../components/production";
import { MODEL_PRICES } from "../../../../src/agents/provider";
import { DEFAULT_INSTRUCTIONS } from "../../../../src/agents/handlers";
import { pendingProposals } from "../../../../src/mcp/tools";
import { clientApp } from "../../../../src/mcp/oauth";
import { db } from "../../../lib/db";
import { approveVersion, cancelAgentTask, decideAgentResult, decideChatDraft, requestScriptDraft, retryAgentTask, saveAgentVersion, sendMessage, toggleAgent } from "./actions";

export const metadata = { title: "AI War Room" };
type SP = Promise<Record<string, string | undefined>>;

const MONTHLY_CAP = Number(process.env.AI_MONTHLY_CAP_USD) || 25;
const usd = (n: number) => `$${n.toFixed(n > 0 && n < 0.1 ? 3 : 2)}`;
const STATUS: Record<string, [string, Tone]> = {
  pending: ["Waiting on another task", "neutral"], ready: ["Queued", "info"], running: ["Running", "accent"], blocked: ["Blocked", "warn"],
  awaiting_approval: ["Waiting for your decision", "accent"], failed: ["Failed", "bad"], completed: ["Done", "good"], cancelled: ["Cancelled", "neutral"],
};

function agentState(a: AgentRow): [string, Tone, string] {
  if (a.provider === "internal") return ["Not built yet", "neutral", "Publishing comes in a later milestone, and it will only ever publish content you approved."];
  if (!a.wired) return ["Not connected", "neutral", `The ${PROVIDER_LABEL[a.provider] ?? a.provider} connection isn't built yet, so this agent can't take tasks.`];
  if (!a.keyPresent) return ["No API key here", "warn", "This environment has no API key for it. Production has one; staging deliberately doesn't."];
  if (!a.active) return a.pending ? ["Waiting for your approval", "warn", "Read the instructions below and approve them to turn the agent on."] : ["Not set up", "neutral", "Write its instructions, model and budget, then approve them."];
  if (!a.enabled) return ["Off", "neutral", "Turned off. Its tasks wait until you turn it back on."];
  return ["On", "good", `Running version ${a.active.version}. Results always wait for your decision.`];
}

export default async function AgentsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const view: TaskView = sp.view === "done" ? "done" : "open";
  const [user, overview, tasks, counts, contents, threads] = await Promise.all([currentUser(), agentsOverview(), agentTasks(view), taskCounts(), draftableContent(), agentThreads()]);
  const isOwner = user?.role === "owner";
  const chatDrafts = isOwner ? await pendingProposals(db()) : [];
  const canAssign = isOwner || user?.role === "admin";
  const editorial = overview.agents.find((a) => a.slug === "editorial_director");
  const back = `/agents${view === "done" ? "?view=done" : ""}`;

  return (
    <div className="space-y-4">
      <PageHeader title="AI War Room" subtitle="Assign work to the AI team and decide on what it produces. Nothing an agent writes is used or published until you accept it." />
      {sp.error && <Notice tone="bad">{sp.error}</Notice>}
      {sp.created && <Notice tone="good">Task {sp.created} is queued. The worker picks it up within about a minute.</Notice>}
      {sp.version && <Notice tone="good">Saved as version {sp.version}. It does nothing until you approve it.</Notice>}
      {sp.approved && <Notice tone="good">Approved and turned on.</Notice>}
      {sp.toggled && <Notice tone="good">Agent turned {sp.toggled}.</Notice>}
      {sp.decided && <Notice tone="good">{sp.decided}.</Notice>}
      {sp.retried && <Notice tone="good">Queued again with a fresh set of attempts.</Notice>}
      {sp.cancelled && <Notice tone="good">Task cancelled.</Notice>}
      {sp.sent && <Notice tone="good">Message sent to {sp.sent === "1" ? "the agent" : `${sp.sent} agents`}. Replies appear in the conversation within a few minutes.</Notice>}

      <ul className="grid gap-3 lg:grid-cols-2">
        {overview.agents.map((a) => <AgentCard key={a.slug} a={a} isOwner={isOwner} month={overview.monthByProvider[a.provider] ?? 0} back={back} />)}
      </ul>

      {chatDrafts.length > 0 && <ChatDrafts drafts={chatDrafts} />}

      <Conversations threads={threads} agents={overview.agents} isOwner={isOwner} active={sp.thread} />

      {canAssign && editorial && (
        <Card>
          <CardHeader title="Ask for a script draft" subtitle="The Editorial Director gets the content's brief, your notes, the current script and your requested changes, and the brand knowledge you approved for it. The draft comes back here for your decision." />
          {contents.length === 0 ? <p className="text-sm text-muted">No content is at the idea, brief or script stage. Create one in <Link href="/production" className="underline">Production</Link>.</p> : (
            <form action={requestScriptDraft} className="grid gap-2 md:grid-cols-[1fr_10rem]">
              <input type="hidden" name="back" value={back} />
              <Field label="Content"><select name="code" required className={inputCls}>{contents.map((c) => <option key={c.code} value={c.code}>{c.code} · {c.title}{c.state ? ` (${STATE_LABEL[c.state as ContentState] ?? c.state})` : ""}</option>)}</select></Field>
              <Field label="Priority"><select name="priority" defaultValue="p2" className={inputCls}><option value="p1">High</option><option value="p2">Normal</option><option value="p3">Low</option></select></Field>
              <Field label="Notes for this draft (optional)" className="md:col-span-2"><textarea name="notes" rows={2} maxLength={4000} placeholder="Angle, length, what to avoid…" className={areaCls} /></Field>
              <div className="md:col-span-2 flex flex-wrap items-center gap-2">
                <button className={buttonCls("primary")}>Queue the draft</button>
                <span className="text-2xs text-faint">{agentState(editorial)[0] === "On" ? "The agent is on." : `The agent is not running yet (${agentState(editorial)[0].toLowerCase()}); the task will wait and say why.`}</span>
              </div>
            </form>
          )}
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {(["open", "done"] as const).map((v) => (
          <Link key={v} href={v === "open" ? "/agents" : "/agents?view=done"} className={cx("rounded-lg px-3 py-1.5 text-sm ring-1 ring-inset", v === view ? "bg-white/10 text-ink ring-white/20" : "text-muted ring-line hover:text-ink")}>
            {v === "open" ? "Open tasks" : "Finished"} <span className="tabular-nums text-faint">{counts[v]}</span>
          </Link>
        ))}
      </div>
      {tasks.length === 0 ? (
        <EmptyState icon={<ListTodo className="size-5" />} title={view === "open" ? "No open tasks" : "Nothing finished yet"} />
      ) : (
        <ul className="space-y-2">{tasks.map((t) => <TaskCard key={t.id} t={t} isOwner={isOwner} canAct={canAssign} back={back} />)}</ul>
      )}
    </div>
  );
}

function AgentCard({ a, isOwner, month, back }: { a: AgentRow; isOwner: boolean; month: number; back: string }) {
  const [label, tone, why] = agentState(a);
  const models = Object.entries(MODEL_PRICES).filter(([, p]) => p.provider === a.provider);
  const base = a.pending ?? a.active;
  return (
    <li className="rounded-xl border border-line bg-card p-3" data-agent={a.slug}>
      <div className="flex flex-wrap items-start gap-2">
        <Bot className="mt-0.5 size-4 text-muted" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-1.5"><span className="font-medium text-ink">{a.name}</span><Badge>{PROVIDER_LABEL[a.provider] ?? a.provider}</Badge><Badge tone={tone} dot>{label}</Badge></p>
          <p className="mt-0.5 text-xs text-muted">{a.role}</p>
          <p className="mt-1 text-2xs text-faint">{why}</p>
        </div>
      </div>
      {a.wired && (
        <dl className="mt-2 grid grid-cols-3 gap-2 text-xs">
          <div><dt className="text-faint">Today</dt><dd className="tabular-nums text-ink">{usd(a.spentToday)}{a.active ? ` of ${usd(a.active.dailyBudgetUsd)}` : ""}</dd></div>
          <div><dt className="text-faint">This month ({PROVIDER_LABEL[a.provider]?.split(" ")[0]})</dt><dd className="tabular-nums text-ink">{usd(month)} of {usd(MONTHLY_CAP)}</dd></div>
          <div><dt className="text-faint">Open tasks</dt><dd className="tabular-nums text-ink">{a.openTasks}</dd></div>
        </dl>
      )}
      {a.active && <p className="mt-2 text-2xs text-faint">Version {a.active.version}: {MODEL_PRICES[a.active.model]?.label ?? a.active.model}, {a.active.effort} effort, up to {a.active.maxTokens.toLocaleString()} tokens a run, approved {fmtDate(a.active.approvedAt, true)}</p>}

      {isOwner && a.wired && (
        <div className="mt-2 space-y-2 border-t border-line pt-2 text-xs">
          {a.pending && (
            <div className="rounded-lg bg-white/[0.03] p-2 ring-1 ring-white/5">
              <p className="text-muted">Version {a.pending.version} waits for your approval: {MODEL_PRICES[a.pending.model]?.label ?? a.pending.model}, {a.pending.effort} effort, {usd(a.pending.dailyBudgetUsd)} a day, up to {a.pending.maxTokens.toLocaleString()} tokens a run.</p>
              <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-black/30 p-2 font-sans text-xs text-muted">{a.pending.instructions}</pre>
              <form action={approveVersion} className="mt-2"><input type="hidden" name="id" value={a.pending.id} /><input type="hidden" name="hash" value={a.pending.hash} /><input type="hidden" name="back" value={back} />
                <button className={buttonCls("primary")}><Check className="size-4" /> Approve version {a.pending.version} and turn on</button></form>
            </div>
          )}
          {a.active && (
            <form action={toggleAgent}><input type="hidden" name="slug" value={a.slug} /><input type="hidden" name="on" value={a.enabled ? "0" : "1"} /><input type="hidden" name="back" value={back} />
              <button className={buttonCls("secondary")}><Power className="size-3.5" /> {a.enabled ? "Turn off" : "Turn on"}</button></form>
          )}
          {models.length > 0 && (
            <details open={!a.active && !a.pending}><summary className="cursor-pointer text-muted hover:text-ink">{a.active || a.pending ? "Change instructions, model or budget" : "Set up this agent"}</summary>
              <form action={saveAgentVersion} className="mt-2 grid gap-2 sm:grid-cols-2">
                <input type="hidden" name="slug" value={a.slug} /><input type="hidden" name="back" value={back} />
                <Field label="Instructions" className="sm:col-span-2"><textarea name="instructions" required rows={8} maxLength={20000} defaultValue={base?.instructions ?? DEFAULT_INSTRUCTIONS[a.slug] ?? ""} className={areaCls} /></Field>
                <Field label="Model"><select name="model" defaultValue={base?.model ?? models[0]![0]} className={inputCls}>{models.map(([id, p]) => <option key={id} value={id}>{p.label} (${p.input}/${p.output} per M tokens)</option>)}</select></Field>
                <Field label="Effort"><select name="effort" defaultValue={base?.effort ?? "medium"} className={inputCls}>{["low", "medium", "high", "xhigh", "max"].map((e) => <option key={e} value={e}>{e}</option>)}</select></Field>
                <Field label="Daily budget (USD)"><input name="budget" type="number" min="0.01" max="25" step="0.01" defaultValue={base?.dailyBudgetUsd ?? 2} className={inputCls} /></Field>
                <Field label="Max tokens per run"><input name="max_tokens" type="number" min="1000" max="32000" step="500" defaultValue={base?.maxTokens ?? 16000} className={inputCls} /></Field>
                <div className="sm:col-span-2 flex flex-wrap items-center gap-2"><button className={buttonCls("primary")}>Save as a new version</button><span className="text-2xs text-faint">Saved versions can't be edited. A new version runs only after you approve it.</span></div>
              </form>
            </details>
          )}
        </div>
      )}
    </li>
  );
}

function TaskCard({ t, isOwner, canAct, back }: { t: TaskRow; isOwner: boolean; canAct: boolean; back: string }) {
  const [label, tone] = STATUS[t.status] ?? [t.status, "neutral"];
  const reason = t.status === "blocked" ? t.blockedReason : t.status === "failed" ? t.lastError : t.status === "ready" && t.lastError ? `${t.lastError} (next try ${fmtDate(t.nextAttemptAt, true)})` : null;
  return (
    <li className="rounded-xl border border-line bg-card p-3" data-task={t.code}>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-1.5"><span className="font-mono text-2xs text-faint">{t.code}</span><span className="font-medium text-ink">{t.title}</span><Badge tone={tone} dot>{label}</Badge></p>
          <p className="mt-0.5 text-2xs text-faint">
            {t.agent} · {t.contentCode ? <Link href={`/production/${t.contentCode}`} className="underline hover:text-ink">{t.contentCode}</Link> : "no content"} · asked by {t.createdBy ?? "?"} {fmtDate(t.createdAt, true)}
            {t.attempts > 0 && ` · attempt ${t.attempts} of ${t.maxAttempts}`}{t.costUsd > 0 && ` · ${usd(t.costUsd)} (${(t.inputTokens + t.outputTokens).toLocaleString()} tokens)`}
            {t.decidedBy && ` · decided by ${t.decidedBy}`}
          </p>
          {reason && <p className={cx("mt-1 text-xs", t.status === "failed" ? "text-bad" : "text-warn")}>{reason}</p>}
          {t.statusNote && ["completed", "cancelled"].includes(t.status) && <p className="mt-1 text-xs text-muted">{t.statusNote}</p>}
        </div>
        {canAct && (
          <div className="flex gap-2 text-xs">
            {["failed", "blocked"].includes(t.status) && <form action={retryAgentTask}><input type="hidden" name="id" value={t.id} /><input type="hidden" name="back" value={back} /><button className={buttonCls("secondary")}><RotateCcw className="size-3.5" /> Retry</button></form>}
            {!["completed", "cancelled", "awaiting_approval"].includes(t.status) && <form action={cancelAgentTask}><input type="hidden" name="id" value={t.id} /><input type="hidden" name="back" value={back} /><button className="text-faint hover:text-bad">Cancel</button></form>}
          </div>
        )}
      </div>
      {t.output && t.kind === "script_draft" && <DraftView d={t.output} open={t.status === "awaiting_approval"} />}
      {t.status === "awaiting_approval" && t.kind === "script_draft" && (
        isOwner ? (
          <form action={decideAgentResult} className="mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-2 text-xs">
            <input type="hidden" name="id" value={t.id} /><input type="hidden" name="sha" value={t.outputSha ?? ""} /><input type="hidden" name="back" value={back} />
            <button name="decision" value="accept" className={buttonCls("primary")}><Check className="size-4" /> Use as a new script version</button>
            <button name="decision" value="discard" className={buttonCls("secondary")}><X className="size-3.5" /> Discard</button>
            <span className="text-2xs text-faint">Using it saves a new script version for {t.contentCode}; the script still needs your normal approval before recording.</span>
          </form>
        ) : <p className="mt-2 text-2xs text-faint">Waiting for the owner's decision.</p>
      )}
    </li>
  );
}

function DraftView({ d, open }: { d: Record<string, unknown>; open: boolean }) {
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

const ORG = ["creative_director", "editorial_director", "intelligence_director"];

function Conversations({ threads, agents, isOwner, active }: { threads: ThreadRow[]; agents: AgentRow[]; isOwner: boolean; active?: string }) {
  const org = agents.filter((a) => ORG.includes(a.slug));
  const notOn = org.filter((a) => agentState(a)[0] !== "On").map((a) => a.name);
  return (
    <Card>
      <CardHeader title={<span className="flex items-center gap-2"><MessagesSquare className="size-4" /> Conversations</span>}
        subtitle="Write to one agent or to the whole organization. The Chief Creative Director can hand focused pieces of work to the other two; their reports come back to it, and it sends you one combined answer. Agents advise only: nothing here creates content, assigns production work or publishes." />
      {isOwner && (
        <form action={sendMessage} className="grid gap-2 sm:grid-cols-[14rem_1fr]">
          <input type="hidden" name="back" value="/agents" />
          <Field label="To"><select name="to" defaultValue="creative_director" className={inputCls}>
            <option value="all">Everyone (each agent answers)</option>{org.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
          </select></Field>
          <Field label="Conversation title (optional)"><input name="title" maxLength={200} placeholder="e.g. Ideas for January" className={inputCls} /></Field>
          <Field label="Message" className="sm:col-span-2"><textarea name="body" required rows={3} maxLength={8000} className={areaCls} /></Field>
          <div className="sm:col-span-2 flex flex-wrap items-center gap-3">
            <button className={buttonCls("primary")}><Send className="size-4" /> Send</button>
            <label className="flex items-center gap-1 text-2xs text-faint"><input type="checkbox" name="test" value="1" /> Mark as a test (non-sensitive data)</label>
            {notOn.length > 0 && <span className="text-2xs text-faint">Not running yet: {notOn.join(", ")}. Their part waits and says why.</span>}
          </div>
        </form>
      )}
      {threads.length === 0 ? <p className="mt-3 text-sm text-muted">No conversations yet.</p> : (
        <ul className="mt-3 space-y-2">
          {threads.map((t) => (
            <li key={t.id} id={`t-${t.id}`} className="rounded-lg bg-white/[0.03] ring-1 ring-white/5">
              <details open={active === t.id || threads[0]?.id === t.id}>
                <summary className="flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2 text-sm">
                  <span className="font-medium text-ink">{t.title}</span>
                  {t.isTest && <Badge>Test</Badge>}
                  {t.open > 0 && <Badge tone="info" dot>{t.open} in progress</Badge>}
                  <span className="text-2xs text-faint">{t.messages.length} messages · {usd(t.costUsd)} · {fmtDate(t.createdAt, true)}</span>
                </summary>
                <ol className="space-y-2 px-3 pb-3">
                  {t.messages.map((m) => (
                    <li key={m.id} className={cx("rounded-lg p-2 text-xs ring-1 ring-inset", m.fromAgent ? "bg-black/20 ring-white/5" : "bg-accent/5 ring-accent/20")}>
                      <p className="flex flex-wrap items-center gap-1.5 text-2xs text-faint">
                        <span className="font-medium text-muted">{m.from}</span> to <span className="text-muted">{m.to}</span>
                        <Badge>{m.type}</Badge>{m.taskCode && <span className="font-mono">{m.taskCode}</span>}<span>{fmtDate(m.createdAt, true)}</span>
                      </p>
                      {m.title && <p className="mt-1 font-medium text-ink">{m.title}</p>}
                      <p className="mt-1 whitespace-pre-wrap leading-relaxed text-ink">{m.body}</p>
                      {m.deliverable && (
                        <details className="mt-1"><summary className="cursor-pointer text-muted hover:text-ink">{m.deliverableTitle ?? "Deliverable"}</summary>
                          <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap rounded bg-black/30 p-2 font-sans text-xs leading-relaxed text-muted">{m.deliverable}</pre></details>
                      )}
                    </li>
                  ))}
                </ol>
                {isOwner && (
                  <form action={sendMessage} className="flex flex-wrap items-end gap-2 border-t border-line px-3 py-2">
                    <input type="hidden" name="back" value="/agents" /><input type="hidden" name="thread" value={t.id} />
                    <select name="to" defaultValue="creative_director" aria-label="Reply to" className={cx(inputCls, "w-auto")}>
                      <option value="all">Everyone</option>{org.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
                    </select>
                    <textarea name="body" required rows={1} maxLength={8000} aria-label="Reply" placeholder="Reply in this conversation" className={cx(areaCls, "min-w-0 flex-1")} />
                    <button className={buttonCls("secondary")}><Send className="size-3.5" /> Send</button>
                  </form>
                )}
              </details>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const AGENT_NAME: Record<string, string> = { all: "everyone", creative_director: "the Chief Creative Director", editorial_director: "the Editorial Director", intelligence_director: "the Chief Intelligence Officer" };

/** Drafts from Hakim's own AI chats (MCP connector). Nothing happens until he accepts one. */
function ChatDrafts({ drafts }: { drafts: Awaited<ReturnType<typeof pendingProposals>> }) {
  return (
    <Card>
      <div id="chat-drafts" />
      <CardHeader title="Drafts from your AI chats" subtitle="Your connected Claude or ChatGPT chats sent these. Nothing is sent or saved until you accept it." />
      <ul className="space-y-3">
        {drafts.map((d) => (
          <li key={d.id} className="rounded-lg border border-line p-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="accent">{d.kind === "war_room_message" ? `Message to ${AGENT_NAME[d.payload.to] ?? d.payload.to}` : `Script draft for ${d.payload.code}`}</Badge>
              <span className="text-faint">from {clientApp(d.redirectUris)} · {fmtDate(d.createdAt, true)}</span>
            </div>
            {d.kind === "script_draft" && <div className="mt-2 font-medium text-ink">{d.payload.title}</div>}
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-sidebar p-2 font-sans text-ink">{d.payload.body}</pre>
            {d.kind === "script_draft" && d.payload.hooks?.length > 0 && (
              <ul className="mt-2 list-disc pl-4 text-muted">{(d.payload.hooks as string[]).map((h, i) => <li key={i}>{h}</li>)}</ul>
            )}
            {d.payload.notes && <p className="mt-2 text-muted">Notes: {d.payload.notes}</p>}
            <form action={decideChatDraft} className="mt-3 flex gap-2">
              <input type="hidden" name="id" value={d.id} />
              <button name="answer" value="approve" className={buttonCls("primary")}><Check className="size-3.5" />{d.kind === "war_room_message" ? "Send it" : "Save as a new script version"}</button>
              <button name="answer" value="reject" className={buttonCls("secondary")}><X className="size-3.5" />Reject</button>
            </form>
          </li>
        ))}
      </ul>
    </Card>
  );
}
