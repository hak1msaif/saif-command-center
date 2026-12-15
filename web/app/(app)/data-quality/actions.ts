"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";

/** Resolve or reopen a data quality issue. Only the issue record changes; observations are never edited or deleted. Every change is audited. */
export async function setIssueStatus(form: FormData): Promise<void> {
  const user = await requireUser("admin");
  const id = String(form.get("id") ?? "");
  const op = String(form.get("op") ?? "");
  const note = String(form.get("note") ?? "").trim().slice(0, 1000);
  if (!/^[0-9a-f-]{36}$/.test(id) || !["resolve", "reopen"].includes(op)) redirect("/data-quality?error=invalid");
  if (op === "resolve" && !note) redirect(`/data-quality?error=note_required#${id}`);
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    const before = (await client.query("SELECT resolved_at, resolution FROM data_quality_issues WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!before) { await client.query("ROLLBACK"); redirect("/data-quality?error=invalid"); }
    if (op === "resolve") await client.query("UPDATE data_quality_issues SET resolved_at = now(), resolution = $2 WHERE id = $1", [id, `${note} (by ${user.displayName})`]);
    else await client.query("UPDATE data_quality_issues SET resolved_at = NULL, resolution = NULL WHERE id = $1", [id]);
    await client.query(
      "INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'data_quality_issue', $3, $4)",
      [user.id, op === "resolve" ? "dq_issue_resolved" : "dq_issue_reopened", id, JSON.stringify({ note: note || null, previous: before })],
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  revalidatePath("/data-quality");
  redirect(`/data-quality?done=${op}#${id}`);
}
