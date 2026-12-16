"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { PoolClient } from "pg";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import { addCompetitor, setCompetitorActive } from "../../../../src/competitors/tracking";
import { createTask } from "../../../../src/agents/queue";

const isRedirect = (e: unknown) => String((e as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT");

async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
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
    if (["P0001", "23514", "23505"].includes(err.code ?? "")) redirect(`/competitors?error=${encodeURIComponent(err.message ?? "Not allowed")}`);
    throw e;
  } finally {
    c.release();
  }
}

const requestSync = (c: PoolClient, userId: string) =>
  c.query("INSERT INTO system_logs (service, level, message, context) VALUES ('web', 'info', 'sync requested', $1)", [JSON.stringify({ job: "competitors", by: userId })]);

/** Owner adds an account to track. The worker reads it on its next pass (asked for right away). */
export async function addCompetitorAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const r = await tx(async (c) => {
    const out = await addCompetitor(c, user, { name: String(f.get("name") ?? ""), platform: String(f.get("platform") ?? ""), handle: String(f.get("handle") ?? ""), notes: String(f.get("notes") ?? "") });
    await requestSync(c, user.id);
    return out;
  });
  revalidatePath("/competitors");
  redirect(`/competitors?added=${encodeURIComponent(r.handle)}`);
}

export async function toggleCompetitorAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  await tx((c) => setCompetitorActive(c, user, String(f.get("id") ?? ""), f.get("on") === "1"));
  revalidatePath("/competitors");
  redirect("/competitors");
}

export async function syncCompetitorsAction(): Promise<void> {
  const user = await requireUser("admin");
  const recent = await db().query("SELECT 1 FROM system_logs WHERE service='web' AND message='sync requested' AND context->>'job'='competitors' AND created_at > now() - interval '2 minutes'");
  if (!recent.rowCount) {
    await tx(async (c) => {
      await requestSync(c, user.id);
      await c.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'sync_requested', 'worker_job', 'competitors', '{}')", [user.id]);
    });
  }
  revalidatePath("/competitors");
  redirect("/competitors?requested=1");
}

/** Asks the Chief Intelligence Officer (Grok) for a report on the stored competitor data. One request, never recurring. */
export async function requestCompetitorReport(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const t = await tx(async (c) => {
    const task = await createTask(c, user.id, { kind: "competitor_report", args: { focus: String(f.get("focus") ?? "") } });
    await c.query("INSERT INTO system_logs (service, level, message, context) VALUES ('web', 'info', 'sync requested', $1)", [JSON.stringify({ job: "agents" })]);
    return task;
  });
  revalidatePath("/competitors");
  redirect(`/competitors?report=${encodeURIComponent(t.task_code)}#reports`);
}
