"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import { saveCostSettings, type Credit, type FixedCost } from "../../../../src/notify/center";

/** Owner saves provider credits (with expiry) and fixed monthly costs. Blank rows are ignored. */
export async function saveCostsAction(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const credits: Credit[] = [];
  const fixed: FixedCost[] = [];
  for (let i = 0; i < 20; i++) {
    const label = String(form.get(`c${i}_label`) ?? "").trim();
    const expiresOn = String(form.get(`c${i}_expires`) ?? "");
    if (label && /^\d{4}-\d{2}-\d{2}$/.test(expiresOn)) {
      const amt = String(form.get(`c${i}_amount`) ?? "").replace(/[$, ]/g, "");
      credits.push({ label, provider: String(form.get(`c${i}_provider`) ?? ""), amountUsd: amt === "" || !Number.isFinite(Number(amt)) ? null : Number(amt),
        expiresOn, verified: form.get(`c${i}_verified`) === "1" });
    }
    const fl = String(form.get(`f${i}_label`) ?? "").trim();
    const fu = Number(String(form.get(`f${i}_usd`) ?? "").replace(/[$, ]/g, ""));
    if (fl && Number.isFinite(fu) && fu >= 0) fixed.push({ label: fl, usdPerMonth: fu });
  }
  await saveCostSettings(db(), user, { credits, fixed });
  revalidatePath("/costs");
  redirect("/costs?saved=1");
}
