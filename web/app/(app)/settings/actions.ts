"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import type { Goals } from "../../../lib/data/settings";
import { revokeConnection } from "../../../../src/mcp/oauth";
import { parseTargets, saveTargets } from "../../../../src/metrics/targets";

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

export async function disconnectChat(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const id = String(form.get("id") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) redirect("/settings#ai-chats");
  await revokeConnection(db(), user, id);
  await db().query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id) VALUES ($1, 'mcp_connection_disconnected', 'mcp_grant', $2)", [user.id, id]);
  revalidatePath("/settings");
  redirect("/settings?disconnected=1#ai-chats");
}

export async function saveTargetsAction(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const p = parseTargets(Object.fromEntries(["originalsPerDayMin", "originalsPerDayMax", "variantsPerOriginal", "youtubeLongPerWeek"].map((k) => [k, form.get(k)])));
  if (!p.ok) redirect(`/settings?error=${encodeURIComponent(p.error)}#targets`);
  await saveTargets(db(), user, p.targets);
  revalidatePath("/", "layout");
  redirect("/settings?targets=1#targets");
}
