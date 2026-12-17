"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "../../../../lib/db";
import { requireUser } from "../../../../lib/session";
import { confirmHighConfidence, decideCandidate, unlinkPublication } from "../../../../../src/matching/candidates";

const back = (form: FormData) => {
  const b = String(form.get("back") ?? "");
  return b.startsWith("/content/matches") ? b : "/content/matches";
};
const withMsg = (url: string, k: "decided" | "error", msg: string) => `${url}${url.includes("?") ? "&" : "?"}${k}=${encodeURIComponent(msg)}`;

/** Owner confirms or rejects one candidate pair. Confirming links both posts to one master creative; nothing else changes. */
export async function decideMatchAction(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const id = String(form.get("id") ?? "");
  const decision = String(form.get("decision") ?? "");
  if (!/^\d+$/.test(id) || (decision !== "confirm" && decision !== "reject")) redirect(withMsg(back(form), "error", "Invalid request"));
  const client = await db().connect();
  let msg = "";
  try {
    const r = await decideCandidate(client, user, id, decision as "confirm" | "reject");
    msg = r.status === "confirmed" ? `Linked to ${r.master}` : "Marked as not the same video";
  } catch (e) {
    const m = (e as { code?: string; message: string }).code === "P0001" ? (e as Error).message : "Couldn't save that";
    redirect(withMsg(back(form), "error", m));
  } finally {
    client.release();
  }
  revalidatePath("/content/matches");
  redirect(withMsg(back(form), "decided", msg));
}

export async function unlinkMatchAction(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  const id = String(form.get("pid") ?? "");
  if (!/^[0-9a-f-]{36}$/.test(id)) redirect(withMsg(back(form), "error", "Invalid request"));
  const client = await db().connect();
  let msg = "";
  try {
    const r = await unlinkPublication(client, user, id);
    msg = r.masterRemoved ? `Unlinked; ${r.master} had no other posts and was removed` : `Unlinked from ${r.master}`;
  } catch (e) {
    const m = (e as { code?: string; message: string }).code === "P0001" ? (e as Error).message : "Couldn't save that";
    redirect(withMsg(back(form), "error", m));
  } finally {
    client.release();
  }
  revalidatePath("/content/matches");
  redirect(withMsg(back(form), "decided", msg));
}

/** Owner links every pending high-confidence cross-post in one go (each pair still checked and audited on its own). */
export async function confirmHighAction(form: FormData): Promise<void> {
  const user = await requireUser("owner");
  let msg = "";
  try {
    const r = await confirmHighConfidence(db(), user);
    msg = `Linked ${r.confirmed} high-confidence pair${r.confirmed === 1 ? "" : "s"}${r.skipped ? `; ${r.skipped} skipped (already linked or two different masters)` : ""}`;
  } catch (e) {
    const m = (e as { code?: string; message: string }).code === "P0001" ? (e as Error).message : "Couldn't save that";
    redirect(withMsg(back(form), "error", m));
  }
  revalidatePath("/content/matches");
  redirect(withMsg(back(form), "decided", msg));
}
