"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";

const VARIABLES = ["hook", "first_frame", "caption", "duration", "edit", "audio", "thumbnail", "other"];

/** Group selected Trial Reels (and optionally their original) into an experiment. Owner/admin only; fully audited. Metrics are untouched. */
export async function createExperiment(form: FormData): Promise<void> {
  const user = await requireUser("admin");
  const ids = form.getAll("pid").map(String).filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 10);
  const title = String(form.get("title") ?? "").trim().slice(0, 140);
  const variable = String(form.get("variable") ?? "");
  const hypothesis = String(form.get("hypothesis") ?? "").trim().slice(0, 1000) || null;
  const original = String(form.get("original") ?? "").trim();
  if (ids.length < 1 || !title || !VARIABLES.includes(variable)) redirect("/trials?error=invalid#experiments");
  const client = await db().connect();
  let code = "";
  try {
    await client.query("BEGIN");
    const trials = (await client.query("SELECT id FROM publications WHERE id = ANY($1::uuid[]) AND is_trial_reel ORDER BY published_at", [ids])).rows.map((r) => r.id as string);
    const taken = (await client.query("SELECT count(*)::int AS n FROM trial_variations WHERE publication_id = ANY($1::uuid[])", [trials])).rows[0].n;
    if (!trials.length || taken) { await client.query("ROLLBACK"); redirect(`/trials?error=${taken ? "already_grouped" : "invalid"}#experiments`); }
    let originalId: string | null = null;
    if (original) {
      const m = original.match(/[0-9a-f-]{36}/);
      const o = m ? (await client.query("SELECT id FROM publications WHERE id = $1 AND NOT is_trial_reel", [m[0]])).rows[0] : null;
      if (!o) { await client.query("ROLLBACK"); redirect("/trials?error=original_not_found#experiments"); }
      originalId = o.id;
    }
    const mc = (await client.query("INSERT INTO master_contents (working_title, created_by) VALUES ($1, $2) RETURNING id, master_code", [title, user.id])).rows[0];
    const year = new Date().getUTCFullYear();
    const seq = (await client.query("SELECT count(*)::int + 1 AS n FROM trial_experiments WHERE experiment_code LIKE $1", [`EXP-${year}-%`])).rows[0].n;
    code = `EXP-${year}-${String(seq).padStart(4, "0")}`;
    const ex = (await client.query(
      "INSERT INTO trial_experiments (experiment_code, master_content_id, tested_variable, hypothesis, status) VALUES ($1, $2, $3, $4, 'running') RETURNING id",
      [code, mc.id, variable, hypothesis],
    )).rows[0];
    for (const [i, pid] of trials.entries()) {
      await client.query("INSERT INTO trial_variations (experiment_id, variation_code, publication_id, performance_status) VALUES ($1, $2, $3, 'collecting')", [ex.id, `V${i + 1}`, pid]);
    }
    await client.query("UPDATE publications SET master_content_id = $1, match_method = 'manual', match_confidence = 1 WHERE id = ANY($2::uuid[]) AND master_content_id IS NULL",
      [mc.id, originalId ? [...trials, originalId] : trials]);
    await client.query(
      "INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'trial_experiment_created', 'trial_experiment', $2, $3)",
      [user.id, ex.id, JSON.stringify({ code, masterCode: mc.master_code, variable, trials, original: originalId })],
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if ((e as { digest?: string }).digest?.startsWith("NEXT_REDIRECT")) throw e;
    throw e;
  } finally {
    client.release();
  }
  revalidatePath("/trials");
  redirect(`/trials?created=${code}#experiments`);
}
