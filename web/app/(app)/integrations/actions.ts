"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";

const JOBS = ["instagram:hourly", "instagram:daily", "instagram:catalog", "tiktok", "youtube"];

/** "Sync now": records a request the worker picks up on its next tick (within about a minute). Never calls platform APIs from the web process. */
export async function requestSync(form: FormData): Promise<void> {
  const user = await requireUser("admin");
  const job = String(form.get("job") ?? "");
  if (!JOBS.includes(job)) redirect("/integrations?error=unknown_job");
  const recent = await db().query(
    "SELECT 1 FROM system_logs WHERE service='web' AND message='sync requested' AND context->>'job'=$1 AND created_at > now() - interval '2 minutes'", [job],
  );
  if (!recent.rowCount) {
    await db().query("INSERT INTO system_logs (service, level, message, context) VALUES ('web', 'info', 'sync requested', $1)", [JSON.stringify({ job, by: user.id })]);
    await db().query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'sync_requested', 'worker_job', $2, '{}')", [user.id, job]);
  }
  revalidatePath("/integrations");
  redirect(`/integrations?requested=${encodeURIComponent(job)}`);
}
