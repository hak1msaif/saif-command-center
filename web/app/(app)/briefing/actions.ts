"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import { cancelCycle, parseCycleSettings, saveCycleSettings, startCycle } from "../../../../src/cycle/daily";

const message = (e: unknown) => (e as { code?: string }).code === "P0001" ? (e as Error).message : null;
const isRedirect = (e: unknown) => String((e as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT");

/** Owner: run today's cycle now instead of waiting for the start time. */
export async function runCycleNow(): Promise<void> {
  const user = await requireUser("owner");
  try {
    await startCycle(db(), { trigger: "manual", userId: user.id });
  } catch (e) {
    if (isRedirect(e)) throw e;
    const m = message(e);
    if (m) redirect(`/briefing?error=${encodeURIComponent(m)}#cycle`);
    throw e;
  }
  revalidatePath("/briefing");
  redirect("/briefing?cycle=started#cycle");
}

export async function stopCycle(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  try {
    await cancelCycle(db(), user, String(form.get("id") ?? ""));
  } catch (e) {
    const m = message(e);
    if (m) redirect(`/briefing?error=${encodeURIComponent(m)}#cycle`);
    throw e;
  }
  revalidatePath("/briefing");
  redirect("/briefing?cycle=stopped#cycle");
}

export async function saveCycleSettingsAction(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const p = parseCycleSettings({ enabled: form.get("enabled"), startTime: form.get("startTime"), briefsPerDay: form.get("briefsPerDay"), research: form.get("research") });
  if (!p.ok) redirect(`/briefing?error=${encodeURIComponent(p.error)}#cycle`);
  await saveCycleSettings(db(), user, p.settings);
  revalidatePath("/briefing");
  redirect("/briefing?cycle=saved#cycle");
}
