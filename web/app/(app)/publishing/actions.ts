"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import {
  PublishError, approveFinalEdit, approvePublishJob, cancelPublishJob, createPublishJob, resolveUncertain, revokeFinalEdit,
  revokePublishJob, setPublishingPaused, setYoutubeUploads, updatePublishJob,
} from "../../../../src/publishing/queue";

const isRedirect = (e: unknown) => String((e as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT");
const s = (f: FormData, k: string, max = 5000) => String(f.get(k) ?? "").slice(0, max);
const on = (f: FormData, k: string) => f.get(k) === "on" || f.get(k) === "1" || f.get(k) === "true";

/** Runs an action; known refusals (rules, database guards) come back to `back` as a message. */
async function attempt<T>(back: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isRedirect(e)) throw e;
    const err = e as { code?: string; message?: string };
    if (e instanceof PublishError || ["P0001", "23514", "23505"].includes(err.code ?? "")) {
      redirect(`${back}${back.includes("?") ? "&" : "?"}error=${encodeURIComponent(err.message ?? "Not allowed")}`);
    }
    throw e;
  }
}

/** "2026-12-17T09:30" in New York time → the instant. */
async function nyLocal(v: string): Promise<Date> {
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) return new Date(NaN);
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (t: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - t;
  };
  let t = naive - offset(naive);
  t = naive - offset(t);
  return new Date(t);
}

async function fields(f: FormData) {
  const when = s(f, "when", 10) === "later" ? await nyLocal(s(f, "at", 20)) : new Date();
  const options: Record<string, unknown> = {
    // Instagram
    shareToFeed: on(f, "ig_share"), trial: s(f, "ig_trial", 20) || null,
    // TikTok
    privacy: s(f, "tt_privacy", 40) || s(f, "yt_privacy", 20) || null,
    allowComment: on(f, "tt_comment"), allowDuet: on(f, "tt_duet"), allowStitch: on(f, "tt_stitch"),
    commercial: on(f, "tt_commercial"), yourBrand: on(f, "tt_your_brand"), brandedContent: on(f, "tt_branded"), musicConsent: on(f, "tt_music"), aigc: on(f, "tt_aigc"),
    // YouTube
    title: s(f, "yt_title", 100), madeForKids: s(f, "yt_kids", 5) === "yes", syntheticMedia: on(f, "yt_synthetic"),
  };
  return { caption: s(f, "caption", 5000), scheduledFor: when, options };
}

export async function createPostAction(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = s(f, "code", 40);
  const back = `/publishing/new?code=${encodeURIComponent(code)}&account=${encodeURIComponent(s(f, "account", 40))}`;
  const r = await attempt(back, async () => createPublishJob(db(), user, code, { socialAccountId: s(f, "account", 40), ...(await fields(f)) }));
  revalidatePath("/publishing");
  redirect(`/publishing?created=${r.id}#post-${r.id}`);
}

export async function updatePostAction(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const id = s(f, "id", 40);
  const r = await attempt(`/publishing/new?id=${id}`, async () => updatePublishJob(db(), user, id, await fields(f)));
  revalidatePath("/publishing");
  redirect(`/publishing?${r.changed ? "edited" : "unchanged"}=${id}#post-${id}`);
}

export async function approvePostAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const id = s(f, "id", 40);
  await attempt("/publishing", () => approvePublishJob(db(), user, id, s(f, "hash", 64)));
  revalidatePath("/publishing");
  redirect(`/publishing?approved=${id}#post-${id}`);
}

export async function revokePostAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const id = s(f, "id", 40);
  await attempt("/publishing", () => revokePublishJob(db(), user, id, s(f, "reason", 500) || null));
  revalidatePath("/publishing");
  redirect(`/publishing?withdrawn=${id}#post-${id}`);
}

export async function cancelPostAction(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const id = s(f, "id", 40);
  await attempt("/publishing", () => cancelPublishJob(db(), user, id));
  revalidatePath("/publishing");
  redirect("/publishing?cancelled=1");
}

export async function resolvePostAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const id = s(f, "id", 40);
  const posted = s(f, "posted", 5) === "yes";
  await attempt("/publishing", () => resolveUncertain(db(), user, id, posted ? { posted: true, permalink: s(f, "permalink", 500) } : { posted: false }));
  revalidatePath("/publishing");
  redirect(`/publishing?checked=${id}#post-${id}`);
}

export async function pauseAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  await setPublishingPaused(db(), user, s(f, "paused", 5) === "1");
  revalidatePath("/publishing");
  redirect(`/publishing?${s(f, "paused", 5) === "1" ? "paused" : "resumed"}=1`);
}

export async function youtubeUploadsAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  await setYoutubeUploads(db(), user, s(f, "enabled", 5) === "1");
  revalidatePath("/publishing");
  redirect("/publishing?youtube=1");
}

export async function approveFinalEditAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const code = s(f, "code", 40);
  const back = `/production/${code}`;
  await attempt(`${back}#final-edit`, () => approveFinalEdit(db(), user, code, s(f, "asset", 40), s(f, "sha", 64)));
  revalidatePath(back);
  redirect(`${back}?final=approved#final-edit`);
}

export async function revokeFinalEditAction(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const code = s(f, "code", 40);
  const back = `/production/${code}`;
  await attempt(`${back}#final-edit`, () => revokeFinalEdit(db(), user, code, s(f, "reason", 500) || null));
  revalidatePath(back);
  revalidatePath("/publishing");
  redirect(`${back}?final=withdrawn#final-edit`);
}
