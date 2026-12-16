"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { PoolClient } from "pg";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import { type Audience, decideEntry, importDocument, retireEntry, writeVersion } from "../../../../src/brand/knowledge";

const isRedirect = (e: unknown) => String((e as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT");
const MAX_IMPORT = 1_500_000;

async function run<T>(back: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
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
    if (["P0001", "23514", "23001", "23505"].includes(err.code ?? "")) redirect(`${back}${back.includes("?") ? "&" : "?"}error=${encodeURIComponent(err.message ?? "Not allowed")}`);
    throw e;
  } finally {
    c.release();
  }
}

const backOf = (f: FormData) => {
  const b = String(f.get("back") ?? "/brand");
  return b.startsWith("/brand") ? b : "/brand";
};

export async function importBrandDocument(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const source = String(f.get("source") ?? "").trim().slice(0, 200);
  const file = f.get("file");
  let text = String(f.get("text") ?? "");
  if (file instanceof File && file.size > 0) {
    if (file.size > MAX_IMPORT) redirect(`/brand?error=${encodeURIComponent("That file is over 1.5 MB")}`);
    if (!/\.(txt|md|markdown)$/i.test(file.name)) redirect(`/brand?error=${encodeURIComponent("Upload a .txt or .md file")}`);
    text = await file.text();
  }
  if (!text.trim()) redirect(`/brand?error=${encodeURIComponent("Choose a file or paste the text")}`);
  const r = await run("/brand", (c) => importDocument(c, user.id, text.slice(0, MAX_IMPORT), source || (file instanceof File && file.name ? file.name : "")));
  revalidatePath("/brand");
  redirect(`/brand?view=review&imported=${r.created}&unchanged=${r.unchanged}&flagged=${r.flaggedPrivate}`);
}

export async function decideBrandEntry(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  const key = String(f.get("key") ?? ""), version = Number(f.get("version"));
  const choice = String(f.get("audience") ?? "");
  const agents = f.getAll("agents").map(String);
  const audience: Audience = choice === "all" ? { kind: "all" } : choice === "some" ? { kind: "some", agents } : { kind: "private" };
  await run(back, (c) => decideEntry(c, user, key, version, audience));
  revalidatePath("/brand");
  redirect(back);
}

/** Batch: the owner ticks drafts and approves them for every agent or keeps them private, one decision per exact version. */
export async function decideBrandBatch(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  const picks = f.getAll("pick").map(String).slice(0, 100);
  const audience: Audience = f.get("audience") === "all" ? { kind: "all" } : { kind: "private" };
  let done = 0;
  for (const p of picks) {
    const [key, v] = [p.slice(0, p.lastIndexOf("@")), Number(p.slice(p.lastIndexOf("@") + 1))];
    await run(back, (c) => decideEntry(c, user, key, v, audience));
    done++;
  }
  revalidatePath("/brand");
  redirect(`${back}${back.includes("?") ? "&" : "?"}decided=${done}`);
}

export async function editBrandEntry(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const back = backOf(f);
  const key = String(f.get("key") ?? "").trim();
  const isNew = !key;
  const k = isNew ? `manual/${Date.now().toString(36)}` : key;
  await run(back, (c) => writeVersion(c, user.id, k, {
    title: String(f.get("title") ?? "").slice(0, 200), category: String(f.get("category") ?? ""), body: String(f.get("body") ?? "").slice(0, 20000),
    sourceDoc: isNew ? `Written in the Command Center by ${user.displayName}` : undefined,
  }, isNew ? "brand_entry_created" : "brand_entry_edited"));
  revalidatePath("/brand");
  redirect(`/brand?view=review&saved=1`);
}

export async function retireBrandEntry(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const back = backOf(f);
  await run(back, (c) => retireEntry(c, user, String(f.get("key") ?? "")));
  revalidatePath("/brand");
  redirect(back);
}
