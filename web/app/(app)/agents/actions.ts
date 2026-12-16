"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { PoolClient } from "pg";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import {
  approveAgentVersion, cancelTask, createAgentVersion, createTask, decideTask, EFFORTS, retryTask, setAgentEnabled,
} from "../../../../src/agents/queue";
import type { Effort } from "../../../../src/agents/provider";
import { ORG_AGENTS, sendOrgMessage, type OrgAgent } from "../../../../src/agents/org";
import { decideProposal } from "../../../../src/mcp/tools";

const isRedirect = (e: unknown) => String((e as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT");
const backOf = (f: FormData) => {
  const b = String(f.get("back") ?? "/agents");
  return b.startsWith("/agents") || b.startsWith("/production/") || b.startsWith("/decisions") ? b : "/agents";
};
const withParam = (back: string, k: string, v: string) => {
  const [path, hash] = back.split("#");
  return `${path}${path!.includes("?") ? "&" : "?"}${k}=${encodeURIComponent(v)}${hash ? `#${hash}` : ""}`;
};

async function run<T>(back: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    if (isRedirect(e)) throw e;
    const err = e as { code?: string; message?: string };
    if (["P0001", "23514", "23001", "23505"].includes(err.code ?? "")) redirect(withParam(back, "error", err.message ?? "Not allowed"));
    throw e;
  } finally {
    c.release();
  }
}

/** Asks the worker to look at the queue now instead of at its next idle check (same mechanism as "Sync now"). */
const nudgeWorker = (c: PoolClient) =>
  c.query("INSERT INTO system_logs (service, level, message, context) VALUES ('web', 'info', 'sync requested', $1)", [JSON.stringify({ job: "agents" })]);

const done = (back: string, k: string, v: string) => {
  revalidatePath("/agents");
  revalidatePath("/founder");
  redirect(withParam(back, k, v));
};

export async function saveAgentVersion(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  const effort = String(f.get("effort") ?? "medium") as Effort;
  const v = await run(back, (c) => createAgentVersion(c, user.id, String(f.get("slug") ?? ""), {
    instructions: String(f.get("instructions") ?? "").replace(/\r\n/g, "\n").trim(),
    model: String(f.get("model") ?? ""),
    effort: EFFORTS.includes(effort) ? effort : "medium",
    dailyBudgetUsd: Math.round(Number(f.get("budget")) * 100) / 100,
    maxTokensPerRun: Math.round(Number(f.get("max_tokens"))),
  }));
  done(back, "version", String(v.version));
}

export async function approveVersion(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  await run(back, async (c) => { await approveAgentVersion(c, user, String(f.get("id") ?? ""), String(f.get("hash") ?? "")); await nudgeWorker(c); });
  done(back, "approved", "1");
}

export async function toggleAgent(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  const on = f.get("on") === "1";
  await run(back, async (c) => { await setAgentEnabled(c, user, String(f.get("slug") ?? ""), on); if (on) await nudgeWorker(c); });
  done(back, "toggled", on ? "on" : "off");
}

export async function requestScriptDraft(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const back = backOf(f);
  const priority = String(f.get("priority") ?? "p2");
  const t = await run(back, async (c) => {
    const r = await createTask(c, user.id, {
      kind: "script_draft",
      args: { master_code: String(f.get("code") ?? ""), notes: String(f.get("notes") ?? "").slice(0, 4000) },
      priority: (["p0", "p1", "p2", "p3"].includes(priority) ? priority : "p2") as "p0" | "p1" | "p2" | "p3",
    });
    await nudgeWorker(c);
    return r;
  });
  done(back, "created", t.task_code);
}

/** Hakim asks the Chief Creative Director for one structured creative assignment. The brief comes back for his decision. */
export async function requestCreativeBrief(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const back = backOf(f);
  const priority = String(f.get("priority") ?? "p2");
  const t = await run(back, async (c) => {
    const r = await createTask(c, user.id, {
      kind: "creative_brief",
      args: { request: String(f.get("request") ?? "").slice(0, 4000) },
      priority: (["p0", "p1", "p2", "p3"].includes(priority) ? priority : "p2") as "p0" | "p1" | "p2" | "p3",
    });
    await nudgeWorker(c);
    return r;
  });
  done(back, "created", t.task_code);
}

export async function cancelAgentTask(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const back = backOf(f);
  await run(back, (c) => cancelTask(c, user.id, String(f.get("id") ?? "")));
  done(back, "cancelled", "1");
}

export async function retryAgentTask(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const back = backOf(f);
  await run(back, async (c) => { await retryTask(c, user.id, String(f.get("id") ?? "")); await nudgeWorker(c); });
  done(back, "retried", "1");
}

export async function decideAgentResult(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  const decision = f.get("decision") === "accept" ? "accept" : "discard";
  const note = await run(back, (c) => decideTask(c, user, String(f.get("id") ?? ""), decision, String(f.get("sha") ?? "")));
  revalidatePath("/production");
  revalidatePath("/scripts");
  revalidatePath("/decisions");
  done(back, "decided", note);
}

export type ChatResult = { ok: true; threadId: string; sent: number } | { ok: false; error: string };

/** Hakim writes to one agent or to the whole organization, in a new or an existing conversation. Called from the live
 *  conversation view without a page reload; the worker picks the message up within seconds. */
export async function sendChat(input: { thread?: string | null; to: string; body: string; title?: string | null; test?: boolean }): Promise<ChatResult> {
  const user = await requireUser("owner");
  const body = String(input.body ?? "").replace(/\r\n/g, "\n").trim().slice(0, 8000);
  if (!body) return { ok: false, error: "Write a message first." };
  const thread = String(input.thread ?? "");
  if (thread && !/^[0-9a-f-]{36}$/i.test(thread)) return { ok: false, error: "Conversation not found." };
  const to = String(input.to ?? "");
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    const out = await sendOrgMessage(c, user, {
      threadId: thread || null,
      title: String(input.title ?? "").trim().slice(0, 200) || null,
      to: to === "all" ? "all" : (ORG_AGENTS.includes(to as OrgAgent) ? to as OrgAgent : "all"),
      body,
      isTest: !!input.test,
    });
    await nudgeWorker(c);
    await c.query("COMMIT");
    return { ok: true, threadId: out.threadId, sent: out.tasks.length };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    const err = e as { code?: string; message?: string };
    if (["P0001", "23514", "23001", "23505", "22P02"].includes(err.code ?? "")) return { ok: false, error: err.message ?? "Not allowed" };
    console.error("sendChat failed", e);
    return { ok: false, error: "Couldn't send. Try again in a moment." };
  } finally {
    c.release();
  }
}

/** Hakim accepts or rejects a draft one of his AI chats submitted through the connector. */
export async function decideChatDraft(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const id = String(f.get("id") ?? "");
  const approve = f.get("answer") === "approve";
  const back = backOf(f);
  const note = await run(back, async (c) => {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw Object.assign(new Error("Draft not found"), { code: "P0001" });
    const n = await decideProposal(c, user, id, approve);
    if (approve) await nudgeWorker(c);
    return n;
  });
  revalidatePath("/agents");
  revalidatePath("/decisions");
  redirect(`${withParam(back, "decided", note)}#chat-drafts`);
}
