"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import type { Goals } from "../../../lib/data/settings";

export async function saveGoals(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const goals: Goals = {};
  for (const k of ["combined", "instagram", "tiktok", "youtube"] as const) {
    const target = Number(String(form.get(`${k}_target`) ?? "").replace(/[, ]/g, ""));
    const by = String(form.get(`${k}_by`) ?? "");
    if (Number.isFinite(target) && target > 0 && target < 1e10) goals[k] = { target: Math.round(target), by: /^\d{4}-\d{2}-\d{2}$/.test(by) ? by : null };
  }
  await db().query(
    "INSERT INTO app_settings (key, value, updated_at) VALUES ('follower_goals', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    [JSON.stringify(goals)],
  );
  await db().query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'settings_updated', 'app_settings', 'follower_goals', $2)", [user.id, JSON.stringify(goals)]);
  revalidatePath("/", "layout");
  redirect("/settings?saved=1#goals");
}
