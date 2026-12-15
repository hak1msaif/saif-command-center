"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { PoolClient } from "pg";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import { ASSIGNEES, STATES, type ContentState } from "../../../lib/production";
import { driveUri, parseDriveFileLink } from "../../../lib/drive";
import { studioFromEnv } from "../../../../src/studio/client";
import { approveRender, cancelStudioJob, createStudioJob, requestRenderChanges, revokeRenderApproval } from "../../../../src/studio/jobs";
import { sendNow } from "../../../../src/studio/outbox";

const str = (f: FormData, k: string, max = 4000) => {
  const v = String(f.get(k) ?? "").trim().slice(0, max);
  return v || null;
};
const isRedirect = (e: unknown) => String((e as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT");

/** Database rule violations become a short message on the page; anything else is rethrown. */
function dbMessage(e: unknown): string | null {
  const err = e as { code?: string; message?: string };
  if (err?.code === "23514" || err?.code === "23001" || err?.code === "P0001") return err.message ?? "Not allowed";
  return null;
}

async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

async function contentId(c: PoolClient, code: string) {
  const r = (await c.query("SELECT id, lifecycle_state::text AS state, current_script_id AS script FROM master_contents WHERE master_code = $1 FOR UPDATE", [code])).rows[0];
  if (!r) throw Object.assign(new Error("Content not found"), { code: "P0001" });
  return r as { id: string; state: ContentState | null; script: string | null };
}

const audit = (c: PoolClient, user: string, action: string, id: string, detail: object) =>
  c.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'master_content', $3, $4)", [user, action, id, JSON.stringify(detail)]);

async function pillarId(c: PoolClient, name: string | null) {
  if (!name) return null;
  return (await c.query("INSERT INTO content_pillars (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id", [name.slice(0, 80)])).rows[0].id as string;
}

const BRIEF_FIELDS: Array<[string, string]> = [
  ["objective", "objective"], ["target_audience", "target_audience"], ["core_message", "core_message"], ["emotional_response", "emotional_response"],
  ["evidence", "evidence"], ["hook_direction", "hook_direction"], ["visual_direction", "visual_direction"], ["recording_location", "recording_location"],
  ["camera_direction", "camera_direction"], ["delivery_direction", "delivery_direction"], ["cta", "cta"], ["experiment_design", "experiment_design"],
  ["primary_metric", "primary_metric"], ["secondary_metrics", "secondary_metrics"], ["concept_summary", "concept_summary"],
];

function briefValues(f: FormData) {
  const workflow = String(f.get("workflow") ?? "short_form");
  const priority = String(f.get("priority") ?? "p2");
  const assigned = str(f, "assigned_to");
  const deadline = str(f, "deadline");
  const recordOn = str(f, "record_on");
  return {
    workflow: ["short_form", "trial_first", "long_form", "repurposed"].includes(workflow) ? workflow : "short_form",
    priority: ["p0", "p1", "p2", "p3"].includes(priority) ? priority : "p2",
    assigned: assigned && ASSIGNEES.some(([k]) => k === assigned) ? assigned : null,
    deadline: deadline && /^\d{4}-\d{2}-\d{2}$/.test(deadline) ? `${deadline}T23:59:00` : null,
    recordOn: recordOn && /^\d{4}-\d{2}-\d{2}$/.test(recordOn) ? recordOn : null,
    refs: (str(f, "reference_urls") ?? "").split(/\s+/).filter((u) => /^https:\/\/\S+$/.test(u)).slice(0, 10),
  };
}

export async function createContent(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const title = str(f, "title", 140);
  if (!title) redirect("/production?error=title_required#new");
  const v = briefValues(f);
  const code = await tx(async (c) => {
    const pid = await pillarId(c, str(f, "pillar", 80));
    const r = (await c.query(
      `INSERT INTO master_contents (working_title, pillar_id, workflow, priority, deadline_at, record_on, assigned_to, objective, target_audience, cta, created_by)
       VALUES ($1, $2, $3, $4, $5::timestamp AT TIME ZONE 'America/New_York', $6, $7, $8, $9, $10, $11) RETURNING id, master_code`,
      [title, pid, v.workflow, v.priority, v.deadline, v.recordOn, v.assigned, str(f, "objective"), str(f, "target_audience"), str(f, "cta"), user.id],
    )).rows[0];
    await c.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, 'idea_submitted', $2, 'Created in Production')", [r.id, user.id]);
    await audit(c, user.id, "content_created", r.id, { title });
    return r.master_code as string;
  });
  revalidatePath("/production");
  redirect(`/production/${code}?created=1`);
}

export async function updateBrief(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const title = str(f, "title", 140);
  if (!title) redirect(`/production/${code}?error=${encodeURIComponent("A title is required")}#brief`);
  const v = briefValues(f);
  await tx(async (c) => {
    const { id } = await contentId(c, code);
    const pid = await pillarId(c, str(f, "pillar", 80));
    const vals = BRIEF_FIELDS.map(([k]) => str(f, k));
    await c.query(
      `UPDATE master_contents SET working_title = $2, pillar_id = $3, workflow = $4, priority = $5, deadline_at = $6::timestamp AT TIME ZONE 'America/New_York',
         record_on = $7, assigned_to = $8, reference_urls = $9, blocked_reason = $10, target_duration_s = $11,
         ${BRIEF_FIELDS.map(([, col], i) => `${col} = $${i + 12}`).join(", ")}
       WHERE id = $1`,
      [id, title, pid, v.workflow, v.priority, v.deadline, v.recordOn, v.assigned, v.refs, str(f, "blocked_reason", 300),
        Number(f.get("target_duration_s")) > 0 ? Math.round(Number(f.get("target_duration_s"))) : null, ...vals],
    );
    await audit(c, user.id, "brief_updated", id, { fields: Object.fromEntries(BRIEF_FIELDS.map(([k], i) => [k, vals[i]])) });
  }).catch((e) => {
    const m = dbMessage(e);
    if (m) redirect(`/production/${code}?error=${encodeURIComponent(m)}#brief`);
    throw e;
  });
  revalidatePath(`/production/${code}`);
  redirect(`/production/${code}?saved=brief#brief`);
}

/** Move to another lifecycle state. The database checks the workflow, approval gates and reasons. */
export async function moveContent(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const to = String(f.get("to") ?? "") as ContentState;
  const back = String(f.get("back") ?? `/production/${code}`);
  const safeBack = back.startsWith("/production") || back.startsWith("/recording") ? back : `/production/${code}`;
  if (!STATES.includes(to)) redirect(`${safeBack}?error=invalid_state`);
  try {
    await tx(async (c) => {
      const { id } = await contentId(c, code);
      await c.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, $2, $3, $4)", [id, to, user.id, str(f, "reason", 500)]);
    });
  } catch (e) {
    if (isRedirect(e)) throw e;
    const m = dbMessage(e);
    if (m) redirect(`${safeBack}${safeBack.includes("?") ? "&" : "?"}error=${encodeURIComponent(m)}`);
    throw e;
  }
  revalidatePath("/production");
  revalidatePath("/recording");
  redirect(`${safeBack}${safeBack.includes("?") ? "&" : "?"}moved=${to}`);
}

/** Save a new script version (versions are immutable) and make it current. */
export async function saveScript(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const body = String(f.get("body") ?? "").replace(/\r\n/g, "\n").trim().slice(0, 50_000);
  if (!body) redirect(`/production/${code}/script?error=${encodeURIComponent("The script body is empty")}`);
  const hooks = String(f.get("hooks") ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 10)
    .map((l, i) => { const m = l.match(/^([A-Z0-9]{1,3})[:.)]\s*(.+)$/); return m ? { label: m[1], text: m[2] } : { label: String.fromCharCode(65 + i), text: l }; });
  const captions: Record<string, string> = {};
  for (const p of ["instagram", "tiktok", "youtube"]) { const v = str(f, `caption_${p}`, 2200); if (v) captions[p] = v; }
  const secs = Number(f.get("estimated_seconds"));
  let version = 0;
  try {
    version = await tx(async (c) => {
      const mc = await contentId(c, code);
      const n = (await c.query("SELECT coalesce(max(version), 0) + 1 AS n FROM scripts WHERE master_content_id = $1", [mc.id])).rows[0].n as number;
      const s = (await c.query(
        `INSERT INTO scripts (master_content_id, version, title, body, hooks, visual_hook, delivery_notes, broll, on_screen_text, cta, captions, trial_instructions, change_note, estimated_seconds, author_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
        [mc.id, n, str(f, "title", 140), body, JSON.stringify(hooks), str(f, "visual_hook"), str(f, "delivery_notes"), str(f, "broll"), str(f, "on_screen_text"),
          str(f, "cta"), JSON.stringify(captions), str(f, "trial_instructions"), str(f, "change_note", 500), secs > 0 ? Math.round(secs) : null, user.id],
      )).rows[0];
      await c.query("UPDATE master_contents SET current_script_id = $1 WHERE id = $2", [s.id, mc.id]);
      await audit(c, user.id, "script_version_saved", mc.id, { version: n });
      return n;
    });
  } catch (e) {
    if (isRedirect(e)) throw e;
    const m = dbMessage(e);
    if (m) redirect(`/production/${code}/script?error=${encodeURIComponent(m)}`);
    throw e;
  }
  revalidatePath(`/production/${code}`);
  redirect(`/production/${code}?saved=script&v=${version}#script`);
}

/** Owner decision on the current script version: approve (bound to its hash) or request changes. */
export async function decideScript(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const code = String(f.get("code") ?? "");
  const decision = String(f.get("decision") ?? "");
  const scriptId = String(f.get("script") ?? "");
  const comment = str(f, "comment", 1000);
  const backKey = String(f.get("back") ?? "");
  const back = backKey === "recording" ? "/recording" : backKey === "decisions" ? "/decisions" : `/production/${code}`;
  if (!["approved", "changes_requested"].includes(decision)) redirect(`${back}?error=invalid_decision`);
  if (decision === "changes_requested" && !comment) redirect(`${back}?error=${encodeURIComponent("Say what should change in the script")}#script`);
  try {
    await tx((c) => recordScriptDecision(c, user.id, code, scriptId, decision as "approved" | "changes_requested", comment));
  } catch (e) {
    if (isRedirect(e)) throw e;
    const m = dbMessage(e);
    if (m) redirect(`${back}?error=${encodeURIComponent(m)}`);
    throw e;
  }
  revalidatePath("/production");
  revalidatePath("/recording");
  revalidatePath("/decisions");
  revalidatePath("/founder");
  redirect(`${back}?decided=${decision}`);
}

export async function addComment(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const scriptId = String(f.get("script") ?? "");
  const line = Number(f.get("line"));
  const body = str(f, "body", 2000);
  if (!body) redirect(`/production/${code}#script`);
  await tx(async (c) => {
    const mc = await contentId(c, code);
    const ok = (await c.query("SELECT 1 FROM scripts WHERE id = $1 AND master_content_id = $2", [scriptId, mc.id])).rowCount;
    if (!ok) return;
    await c.query("INSERT INTO review_comments (master_content_id, subject_type, subject_id, anchor, body, author_user_id) VALUES ($1, 'script_version', $2, $3, $4, $5)",
      [mc.id, scriptId, JSON.stringify(line > 0 ? { line } : {}), body, user.id]);
  });
  revalidatePath(`/production/${code}`);
  redirect(`/production/${code}#script`);
}

export async function resolveComment(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const id = String(f.get("id") ?? "");
  const reopen = f.get("reopen") === "1";
  await db().query(
    `UPDATE review_comments c SET resolved_at = ${reopen ? "NULL" : "now()"}, resolved_by = ${reopen ? "NULL" : "$3"}
     FROM master_contents mc WHERE c.id = $1 AND mc.id = c.master_content_id AND mc.master_code = $2`,
    reopen ? [id, code] : [id, code, user.id],
  );
  revalidatePath(`/production/${code}`);
  redirect(`/production/${code}#script`);
}

/** Start a recording session on the current script version (moves to Recording underway). */
export async function startRecording(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const back = String(f.get("back") ?? "") === "recording" ? "/recording" : `/production/${code}`;
  try {
    await tx(async (c) => {
      const mc = await contentId(c, code);
      const open = (await c.query("SELECT 1 FROM recording_sessions WHERE master_content_id = $1 AND ended_at IS NULL", [mc.id])).rowCount;
      if (!open) {
        await c.query("INSERT INTO recording_sessions (master_content_id, script_id, started_by, location) VALUES ($1, $2, $3, $4)", [mc.id, mc.script, user.id, str(f, "location", 200)]);
      }
      if (mc.state !== "recording_underway") {
        await c.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, 'recording_underway', $2, 'Recording session started')", [mc.id, user.id]);
      }
    });
  } catch (e) {
    if (isRedirect(e)) throw e;
    const m = dbMessage(e);
    if (m) redirect(`${back}?error=${encodeURIComponent(m)}`);
    throw e;
  }
  revalidatePath("/recording");
  revalidatePath(`/production/${code}`);
  redirect(`/production/${code}?recording=started#recording`);
}

/** Record a Drive file as a take's footage: a new raw_footage asset version (older rows are kept) and an audit entry. */
async function attachDriveFile(c: PoolClient, userId: string, mcId: string, take: { id: string; name: string; asset_id: string | null }, fileId: string) {
  const uri = driveUri(fileId);
  if (take.asset_id) {
    const cur = (await c.query("SELECT storage_uri FROM creative_assets WHERE id = $1", [take.asset_id])).rows[0];
    if (cur?.storage_uri === uri) return;
  }
  const asset = (await c.query(
    `INSERT INTO creative_assets (master_content_id, kind, version, storage_uri, uploaded_by, notes)
     VALUES ($1, 'raw_footage', (SELECT coalesce(max(version), 0) + 1 FROM creative_assets WHERE master_content_id = $1 AND kind = 'raw_footage'), $2, $3, $4)
     RETURNING id, version`,
    [mcId, uri, userId, `Take "${take.name}", linked from Google Drive (not checked yet)`],
  )).rows[0];
  await c.query("UPDATE takes SET asset_id = $2 WHERE id = $1", [take.id, asset.id]);
  await audit(c, userId, take.asset_id ? "take_footage_relinked" : "take_footage_linked", mcId,
    { take: take.name, asset_id: asset.id, version: asset.version, storage_uri: uri, previous_asset_id: take.asset_id ?? null });
}

/** Record a take's details (name, kind, notes), optionally with its Google Drive file link. */
export async function addTake(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const name = str(f, "name", 80);
  const kind = String(f.get("kind") ?? "main");
  if (!name || !["main", "broll", "supplemental"].includes(kind)) redirect(`/production/${code}?error=${encodeURIComponent("Give the take a name")}#recording`);
  const link = str(f, "link", 2000);
  const parsed = link ? parseDriveFileLink(link) : null;
  if (parsed && !parsed.ok) redirect(`/production/${code}?error=${encodeURIComponent(parsed.reason)}#recording`);
  try {
    await tx(async (c) => {
      const mc = await contentId(c, code);
      const session = (await c.query("SELECT id FROM recording_sessions WHERE master_content_id = $1 ORDER BY ended_at IS NULL DESC, started_at DESC LIMIT 1", [mc.id])).rows[0];
      const take = (await c.query(
        "INSERT INTO takes (master_content_id, recording_session_id, name, kind, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, asset_id",
        [mc.id, session?.id ?? null, name, kind, str(f, "notes", 1000), user.id])).rows[0];
      if (parsed?.ok) {
        if (mc.state && STATES.indexOf(mc.state) > STATES.indexOf("raw_footage_uploaded")) {
          throw Object.assign(new Error("Editing has started, so footage links can't change any more"), { code: "P0001" });
        }
        await attachDriveFile(c, user.id, mc.id, take, parsed.fileId);
      }
    });
  } catch (e) {
    if (isRedirect(e)) throw e;
    if ((e as { code?: string }).code === "23505") redirect(`/production/${code}?error=${encodeURIComponent(`A take named "${name}" already exists`)}#recording`);
    const m = dbMessage(e);
    if (m) redirect(`/production/${code}?error=${encodeURIComponent(m)}#recording`);
    throw e;
  }
  revalidatePath("/recording");
  revalidatePath(`/production/${code}`);
  redirect(`/production/${code}#recording`);
}

/**
 * Point a take at its footage file in the shared Google Drive folder. Nothing is uploaded: a new raw_footage asset row records the
 * Drive file id (gdrive://...), with no sha256 until the file is checked. Re-linking adds a new asset version and keeps the old row.
 * Links can change only until editing starts, so the footage an editor works from doesn't move under them.
 */
export async function linkTakeFootage(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const takeId = String(f.get("id") ?? "");
  const back = `/production/${code}`;
  const parsed = parseDriveFileLink(String(f.get("link") ?? ""));
  if (!parsed.ok) redirect(`${back}?error=${encodeURIComponent(parsed.reason)}#recording`);
  try {
    await tx(async (c) => {
      const mc = await contentId(c, code);
      if (mc.state && STATES.indexOf(mc.state) > STATES.indexOf("raw_footage_uploaded")) {
        throw Object.assign(new Error("Editing has started, so footage links can't change any more"), { code: "P0001" });
      }
      const take = (await c.query("SELECT id, name, asset_id FROM takes WHERE id = $1 AND master_content_id = $2 FOR UPDATE", [takeId, mc.id])).rows[0];
      if (!take) throw Object.assign(new Error("Take not found"), { code: "P0001" });
      await attachDriveFile(c, user.id, mc.id, take, parsed.fileId);
    });
  } catch (e) {
    if (isRedirect(e)) throw e;
    const m = dbMessage(e);
    if (m) redirect(`${back}?error=${encodeURIComponent(m)}#recording`);
    throw e;
  }
  revalidatePath("/recording");
  revalidatePath(back);
  redirect(`${back}?footage=linked#recording`);
}

export async function setPreferredTake(f: FormData): Promise<void> {
  await requireUser("admin");
  const code = String(f.get("code") ?? "");
  const id = String(f.get("id") ?? "");
  const on = f.get("on") === "1";
  await db().query(
    "UPDATE takes k SET preferred = $3 FROM master_contents mc WHERE k.id = $1 AND mc.id = k.master_content_id AND mc.master_code = $2", [id, code, on]);
  revalidatePath(`/production/${code}`);
  redirect(`/production/${code}#recording`);
}

/** End the open recording session. The state stays "Recording underway" until footage is uploaded. */
export async function endRecording(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  await tx(async (c) => {
    const mc = await contentId(c, code);
    await c.query("UPDATE recording_sessions SET ended_at = now(), notes = coalesce($2, notes) WHERE master_content_id = $1 AND ended_at IS NULL", [mc.id, str(f, "notes", 1000)]);
    await audit(c, user.id, "recording_session_ended", mc.id, {});
  });
  revalidatePath("/recording");
  revalidatePath(`/production/${code}`);
  redirect(`/production/${code}?recording=ended#recording`);
}

/**
 * One owner decision on a script version, inside a transaction. The version must still be the content's current script and,
 * when expectSha is given, still have exactly the text the owner reviewed; otherwise nothing is recorded.
 */
async function recordScriptDecision(c: PoolClient, userId: string, code: string, scriptId: string, decision: "approved" | "changes_requested",
  comment: string | null, expectSha?: string, via?: string) {
  const mc = await contentId(c, code);
  if (mc.script !== scriptId) throw Object.assign(new Error("That is no longer the current script version; reload and review the latest one"), { code: "P0001" });
  const sha = (await c.query("SELECT content_sha256 FROM scripts WHERE id = $1", [scriptId])).rows[0].content_sha256 as string;
  if (expectSha && expectSha !== sha) throw Object.assign(new Error("The script changed after you reviewed it"), { code: "P0001" });
  await c.query(
    "INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, comment, master_content_id) VALUES ('script_version', $1, $2, $3, $4, $5, $6)",
    [scriptId, sha, decision, userId, comment, mc.id],
  );
  if (decision === "approved") {
    if (mc.state && STATES.indexOf(mc.state) < STATES.indexOf("script_approved")) {
      await c.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, 'script_approved', $2, $3)",
        [mc.id, userId, via ? `Script approved (${via})` : "Script approved"]);
    }
  } else if (mc.state && mc.state !== "script_revisions_requested") {
    await c.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, 'script_revisions_requested', $2, $3)", [mc.id, userId, comment]);
  }
  await audit(c, userId, `script_${decision}`, mc.id, { script: scriptId, sha, comment, ...(via ? { via } : {}) });
}

/**
 * Batch approval from the Decision Center. Only the scripts the owner ticked are approved, each bound to the exact version and
 * hash shown on the page. Each is its own transaction, so one stale item does not block the rest; skipped items are reported.
 */
export async function approveScripts(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const picks = f.getAll("pick").map(String).slice(0, 50);
  if (!picks.length) redirect(`/decisions?error=${encodeURIComponent("Tick at least one script to approve")}`);
  let ok = 0;
  const skipped: string[] = [];
  for (const p of picks) {
    const [code, scriptId, sha] = p.split("|");
    if (!code || !scriptId || !sha || !/^[0-9a-f]{64}$/.test(sha)) { skipped.push(code || "?"); continue; }
    try {
      await tx((c) => recordScriptDecision(c, user.id, code, scriptId, "approved", null, sha, "batch approval"));
      ok++;
    } catch (e) {
      if (!dbMessage(e)) throw e;
      skipped.push(code);
    }
  }
  revalidatePath("/production");
  revalidatePath("/recording");
  revalidatePath("/decisions");
  revalidatePath("/founder");
  redirect(`/decisions?approved=${ok}${skipped.length ? `&skipped=${encodeURIComponent(skipped.join(","))}` : ""}`);
}

// ---------------------------------------------------------------- SAIF Studio
// Each decision is saved with its outgoing call in one transaction; the call is then sent right away, and the worker
// retries it if Studio couldn't be reached. Nothing here becomes public: Studio never publishes.

const callbackUrl = () => `${(process.env.PUBLIC_BASE_URL || "https://app.closingsaif.com").replace(/\/$/, "")}/api/studio/events`;

async function studioStep(code: string, run: (c: PoolClient) => Promise<{ outboxId: string }>, done: string): Promise<void> {
  const back = `/production/${code}`;
  let outboxId: string;
  try {
    outboxId = (await tx(run)).outboxId;
  } catch (e) {
    if (isRedirect(e)) throw e;
    const m = dbMessage(e);
    if (m) redirect(`${back}?error=${encodeURIComponent(m)}#editing`);
    throw e;
  }
  const c = await db().connect();
  let sent = "queued";
  try {
    const r = await sendNow(c, studioFromEnv(), outboxId);
    sent = r?.status === "sent" ? "sent" : r?.status === "rejected" ? "refused" : "queued";
  } finally {
    c.release();
  }
  revalidatePath(back);
  revalidatePath("/decisions");
  revalidatePath("/founder");
  redirect(`${back}?studio=${done}&delivery=${sent}#editing`);
}

export async function sendToStudio(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  if (!studioFromEnv()) redirect(`/production/${code}?error=${encodeURIComponent("SAIF Studio isn't connected yet")}#editing`);
  await studioStep(code, (c) => createStudioJob(c, user.id, code, { template: String(f.get("template") ?? ""), callbackUrl: callbackUrl(), notes: str(f, "notes", 2000) }), "job");
}

export async function approveStudioRender(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const code = String(f.get("code") ?? "");
  await studioStep(code, (c) => approveRender(c, user, code, String(f.get("render") ?? ""), String(f.get("sha") ?? ""), str(f, "comment", 1000)), "approved");
}

export async function revokeStudioApproval(f: FormData): Promise<void> {
  const user = await requireUser("owner");
  const code = String(f.get("code") ?? "");
  await studioStep(code, (c) => revokeRenderApproval(c, user, code, String(f.get("approval") ?? ""), str(f, "reason", 1000)), "revoked");
}

export async function requestStudioChanges(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  await studioStep(code, (c) => requestRenderChanges(c, user, code, String(f.get("render") ?? ""), String(f.get("notes") ?? "").slice(0, 4000)), "changes");
}

export async function cancelStudio(f: FormData): Promise<void> {
  const user = await requireUser("admin");
  const code = String(f.get("code") ?? "");
  await studioStep(code, (c) => cancelStudioJob(c, user, code, String(f.get("job") ?? "")), "cancel");
}
