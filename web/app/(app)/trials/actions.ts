"use server";
import { revalidatePath } from "next/cache";
import { REEL_CLASSES, REEL_CLASS_LABEL, isOriginalSql, setReelClassification, type ReelClass } from "../../../../src/trials/classification";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import type { PoolClient } from "pg";
import { classifyReels, decideExperiment } from "../../../../src/trials/decisions";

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
      const o = m ? (await client.query(`SELECT p.id FROM publications p WHERE p.id = $1 AND ${isOriginalSql("p")}`, [m[0]])).rows[0] : null;
      if (!o) { await client.query("ROLLBACK"); redirect("/trials?error=original_not_found#experiments"); }
      originalId = o.id;
    }
    const mc = (await client.query("INSERT INTO master_contents (working_title, created_by, origin) VALUES ($1, $2, 'experiment') RETURNING id, master_code", [title, user.id])).rows[0];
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

// ---------------------------------------------------------------- owner decisions (experiments, Reel classification)

const isRedirect = (e: unknown) => String((e as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT");
const backOf = (f: FormData) => {
  const b = String(f.get("back") ?? "/trials");
  return b.startsWith("/trials") || b.startsWith("/decisions") ? b : "/trials";
};
const withParam = (back: string, k: string, v: string) => {
  const [path, hash] = back.split("#");
  return `${path}${path!.includes("?") ? "&" : "?"}${k}=${encodeURIComponent(v)}${hash ? `#${hash}` : ""}`;
};

async function tx<T>(back: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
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
    if (["P0001", "23514", "23505"].includes(err.code ?? "")) redirect(withParam(back, "error", err.message ?? "Not allowed"));
    throw e;
  } finally {
    c.release();
  }
}

const refresh = () => { revalidatePath("/trials"); revalidatePath("/decisions"); revalidatePath("/founder"); };

/** Owner decides an experiment: the winning variant or no winner, bound to the numbers shown (sha). */
export async function decideExperimentAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  const note = await tx(back, (c) => decideExperiment(c, user, String(f.get("id") ?? ""), String(f.get("choice") ?? ""), String(f.get("sha") ?? ""), String(f.get("note") ?? "")));
  refresh();
  redirect(withParam(back, "decided", note));
}

/** Owner classifies new Instagram Reels as Trial Reels or regular posts. */
export async function classifyReelsAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  const as = f.get("as") === "trial" ? "trial" : "regular";
  const n = await tx(back, (c) => classifyReels(c, user, f.getAll("pid").map(String), as));
  refresh();
  revalidatePath("/content");
  redirect(withParam(back, "decided", `Marked ${n} Reel${n === 1 ? "" : "s"} as ${as === "trial" ? "Trial Reels" : "regular posts"}.`));
}

/** Owner classifies, corrects, locks or unlocks Instagram Reels in bulk from the review screen. */
export async function setReelClassAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  const to = String(f.get("to") ?? "");
  const lock = String(f.get("lock") ?? "");
  const cls = (REEL_CLASSES as readonly string[]).includes(to) ? (to as ReelClass) : undefined;
  const r = await tx(back, (c) => setReelClassification(c, user, f.getAll("pid").map(String), {
    to: cls, lock: lock === "lock" ? true : lock === "unlock" ? false : undefined, note: String(f.get("note") ?? ""),
  }));
  refresh();
  revalidatePath("/content");
  revalidatePath("/trials/classify");
  const what = cls ? `marked ${REEL_CLASS_LABEL[cls]}` : lock === "lock" ? "locked" : "unlocked";
  redirect(withParam(back, "decided", `${r.changed} Reel${r.changed === 1 ? "" : "s"} ${what}.${r.skippedLocked ? ` ${r.skippedLocked} skipped because they are locked (unlock first).` : ""}${r.unchanged ? ` ${r.unchanged} already were.` : ""}`));
}
