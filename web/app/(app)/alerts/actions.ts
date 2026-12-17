"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import { ALERT_KINDS, parsePrefs, pushToDevices, savePrefs } from "../../../../src/notify/center";
import { allowedEndpoint } from "../../../../src/notify/webpush";

export interface DeviceSub { endpoint: string; keys: { p256dh: string; auth: string } }

/** Saves this browser's push subscription for the signed-in owner or admin. */
export async function subscribeDevice(sub: DeviceSub, label: string): Promise<{ ok: boolean; error?: string }> {
  const user = await requireUser("admin");
  const b64 = /^[A-Za-z0-9_-]+={0,2}$/;
  if (!sub || typeof sub.endpoint !== "string" || !allowedEndpoint(sub.endpoint)) return { ok: false, error: "This browser's push service isn't supported." };
  if (!b64.test(sub.keys?.p256dh ?? "") || !b64.test(sub.keys?.auth ?? "")) return { ok: false, error: "The browser sent an invalid subscription." };
  await db().query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, label) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, label = EXCLUDED.label, failures = 0, last_error = NULL`,
    [user.id, sub.endpoint, sub.keys.p256dh.replace(/=+$/, ""), sub.keys.auth.replace(/=+$/, ""), String(label ?? "").slice(0, 120) || null]);
  await db().query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'push_device_added', 'push_subscription', $2, $3)",
    [user.id, new URL(sub.endpoint).hostname, JSON.stringify({ label })]);
  revalidatePath("/alerts");
  return { ok: true };
}

export async function unsubscribeDevice(endpoint: string): Promise<void> {
  const user = await requireUser("admin");
  await db().query("DELETE FROM push_subscriptions WHERE endpoint = $1 AND (user_id = $2 OR $3)", [endpoint, user.id, user.role === "owner"]);
  revalidatePath("/alerts");
}

export async function removeDeviceAction(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const id = String(form.get("id") ?? "");
  if (/^[0-9a-f-]{36}$/.test(id)) {
    await db().query("DELETE FROM push_subscriptions WHERE id = $1", [id]);
    await db().query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id) VALUES ($1, 'push_device_removed', 'push_subscription', $2)", [user.id, id]);
  }
  revalidatePath("/alerts");
  redirect("/alerts#devices");
}

/** Sends a test alert to every subscribed device now. */
export async function sendTestAction(): Promise<{ devices: number; sent: number; error?: string }> {
  await requireUser("admin");
  const r = await pushToDevices(db(), { title: "Test alert from SAIF Media OS", body: "Phone alerts work on this device.", link: "/alerts", tag: "test" });
  return { devices: r.devices, sent: r.sent, ...(r.errors[0] ? { error: r.errors[0] } : {}) };
}

export async function savePrefsAction(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const muted = Object.keys(ALERT_KINDS).filter((k) => form.get(`on_${k}`) !== "1");
  const p = parsePrefs({ quietStart: form.get("quietStart"), quietEnd: form.get("quietEnd"), digestHour: Number(form.get("digestHour")), muted });
  await savePrefs(db(), user, p);
  revalidatePath("/alerts");
  redirect("/alerts?saved=1#settings");
}

export async function markAllReadAction(): Promise<void> {
  await requireUser("admin");
  await db().query("UPDATE notifications SET read_at = now() WHERE read_at IS NULL");
  revalidatePath("/", "layout");
  redirect("/alerts");
}
