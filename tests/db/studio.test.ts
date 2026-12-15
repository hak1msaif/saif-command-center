import http from "node:http";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStudioMock } from "../../scripts/studio-mock.ts";
import { StudioClient } from "../../src/studio/client.ts";
import { applyStudioEvent } from "../../src/studio/events.ts";
import { approveRender, cancelStudioJob, createStudioJob, parseNotes, requestRenderChanges, revokeRenderApproval } from "../../src/studio/jobs.ts";
import { drainOutbox, reconcileJobs, sendNow } from "../../src/studio/outbox.ts";
import { signedHeaders, verifySigned } from "../../src/studio/signing.ts";
import { expectDbError, freshDb } from "./helpers.ts";

// The whole Command Center side of contract v1.0, against the stand-in Studio:
// job out (signed, idempotent) -> signed events in -> render recorded -> exact-file approval out -> Studio confirms -> gate opens.

const OUT = "cc-to-studio-secret-0123456789", IN = "studio-to-cc-secret-9876543210";
let db: pg.Client;
let owner: { id: string; email: string; role: string }, admin: { id: string; email: string; role: string };
let receiver: http.Server, callbackUrl: string;
let mock: Awaited<ReturnType<typeof startStudioMock>>;
let client: StudioClient;
const responses: number[] = [];

const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
const state = async (code: string) => (await one("SELECT lifecycle_state FROM master_contents WHERE master_code = $1", [code])).lifecycle_state;
const tx = async <T>(fn: () => Promise<T>) => {
  await db.query("BEGIN");
  try { const r = await fn(); await db.query("COMMIT"); return r; } catch (e) { await db.query("ROLLBACK"); throw e; }
};

/** Same steps as web/app/api/studio/events/route.ts, on the test connection. */
function startReceiver() {
  let queue = Promise.resolve();
  receiver = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const v = verifySigned({ get: (k) => (req.headers[k.toLowerCase()] as string | undefined) ?? null }, raw, [IN]);
    if (!v.ok) { responses.push(v.status); res.writeHead(v.status).end(); return; }
    queue = queue.then(async () => { await tx(() => applyStudioEvent(db, v.deliveryId, JSON.parse(raw))); });
    await queue;
    responses.push(200);
    res.writeHead(200).end("{}");
  });
  return new Promise<void>((r) => receiver.listen(0, "127.0.0.1", () => { callbackUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/api/studio/events`; r(); }));
}

/** A content item at Raw footage uploaded: approved script + one take linked from Drive. */
async function readyContent(): Promise<string> {
  const mc = await one("INSERT INTO master_contents (working_title) VALUES ('Studio test') RETURNING id, master_code");
  const move = (to: string) => db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id) VALUES ($1, $2, $3)", [mc.id, to, owner.id]);
  await move("idea_submitted");
  const s = await one("INSERT INTO scripts (master_content_id, version, body) VALUES ($1, 1, 'Say the thing') RETURNING id, content_sha256", [mc.id]);
  await db.query("UPDATE master_contents SET current_script_id = $1 WHERE id = $2", [s.id, mc.id]);
  await db.query("INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, master_content_id) VALUES ('script_version', $1, $2, 'approved', $3, $4)", [s.id, s.content_sha256, owner.id, mc.id]);
  const a = await one("INSERT INTO creative_assets (master_content_id, kind, storage_uri) VALUES ($1, 'raw_footage', 'gdrive://1AbCdEfGhIjKlMnOpQrStUvWxYz_0123-') RETURNING id", [mc.id]);
  await db.query("INSERT INTO takes (master_content_id, name, asset_id, preferred) VALUES ($1, 'Take 1', $2, true)", [mc.id, a.id]);
  await move("raw_footage_uploaded");
  return mc.master_code;
}

async function sendJob(code: string) {
  const { jobId, outboxId } = await tx(() => createStudioJob(db, admin.id, code, { template: "talking_head", callbackUrl }));
  const r = await sendNow(db, client, outboxId);
  await mock.idle();
  return { jobId, send: r };
}

beforeAll(async () => {
  db = await freshDb();
  owner = { ...(await one("INSERT INTO app_users (email, display_name, role) VALUES ('owner@example.com', 'Owner', 'owner') RETURNING id")), email: "owner@example.com", role: "owner" };
  admin = { ...(await one("INSERT INTO app_users (email, display_name, role) VALUES ('ops@example.com', 'Ops', 'admin') RETURNING id")), email: "ops@example.com", role: "admin" };
  await startReceiver();
  mock = await startStudioMock({ verifySecret: OUT, signSecret: IN });
  client = new StudioClient({ baseUrl: mock.url, secret: OUT, timeoutMs: 5000 });
});
afterAll(async () => {
  await mock?.close();
  await new Promise((r) => receiver?.close(r));
  await db?.end();
});

describe("signing", () => {
  it("accepts its own signature, the previous secret during rotation, and nothing stale or altered", () => {
    const body = '{"type":"job.accepted"}';
    const h = signedHeaders(IN, body, new Date(), "11111111-2222-3333-4444-555555555555");
    const get = (x: Record<string, string>) => ({ get: (k: string) => Object.entries(x).find(([n]) => n.toLowerCase() === k)?.[1] ?? null });
    expect(verifySigned(get(h), body, [IN])).toEqual({ ok: true, deliveryId: "11111111-2222-3333-4444-555555555555" });
    expect(verifySigned(get(h), body, ["a-brand-new-secret-value", IN]).ok).toBe(true);
    expect(verifySigned(get(h), body + " ", [IN]).ok).toBe(false);
    expect(verifySigned(get(h), body, [OUT]).ok).toBe(false);
    expect(verifySigned(get(h), body, []).ok).toBe(false);
    const old = signedHeaders(IN, body, new Date(Date.now() - 301_000));
    expect(verifySigned(get(old), body, [IN])).toMatchObject({ ok: false, status: 401 });
  });
});

describe("SAIF Studio round trip (stand-in)", () => {
  it("refuses to send a job before footage and an approved script exist", async () => {
    const mc = await one("INSERT INTO master_contents (working_title) VALUES ('Too early') RETURNING id, master_code");
    await db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id) VALUES ($1, 'idea_submitted', $2)", [mc.id, owner.id]);
    await expectDbError(tx(() => createStudioJob(db, admin.id, mc.master_code, { template: "talking_head", callbackUrl })), /Raw footage uploaded/);
    const code = await readyContent();
    await expectDbError(tx(() => createStudioJob(db, admin.id, code, { template: "not_a_template", callbackUrl })), /template/);
  });

  it("sends a signed job, receives every event, records the render, and moves the item to review", async () => {
    const code = await readyContent();
    const { jobId, send } = await sendJob(code);
    expect(send?.status).toBe("sent");
    expect(jobId).toMatch(/^JOB-\d{4}-\d{6}$/);
    const req = (await one("SELECT request FROM studio_jobs WHERE job_id = $1", [jobId])).request;
    expect(req).toMatchObject({ content_id: code, format_template: "talking_head", job_type: "short_form", callback_url: callbackUrl });
    expect(req.sources).toEqual([{ role: "a_roll", drive_file_id: "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123-", label: "Take 1", preferred: true }]);
    expect(req.script.approved_by).toBe("owner@example.com");

    expect(mock.delivered.filter((d) => d.status !== 200)).toEqual([]);
    const job = await one("SELECT status, last_seq, latest_version FROM studio_jobs WHERE job_id = $1", [jobId]);
    expect(job).toMatchObject({ status: "review_required", last_seq: 7, latest_version: 1 });
    expect(Number((await one("SELECT count(*) FROM studio_deliveries WHERE job_id = $1", [jobId])).count)).toBe(7);
    const render = await one("SELECT r.render_id, r.sha256, a.kind, a.storage_uri FROM studio_renders r JOIN creative_assets a ON a.id = r.asset_id WHERE r.job_id = $1", [jobId]);
    expect(render.kind).toBe("first_draft");
    expect(render.storage_uri).toBe(`studio://render/${render.render_id}`);
    expect(await state(code)).toBe("edit_under_review");

    // Resending the same job is a no-op on both sides.
    const again = await client.post("/v1/jobs", req, jobId);
    expect(again.status).toBe(202);
    await mock.idle();
    expect(Number((await one("SELECT count(*) FROM studio_deliveries WHERE job_id = $1", [jobId])).count)).toBe(7);
  });

  it("ignores repeated deliveries, refuses bad signatures, and keeps out-of-order events from moving status back", async () => {
    const code = await readyContent();
    const { jobId } = await sendJob(code);
    const first = mock.jobs.get(jobId)!.events[0]!;
    const { delivery_id, ...payload } = first;
    const raw = JSON.stringify(payload);
    // Same delivery id again: stored once.
    const dup = await fetch(callbackUrl, { method: "POST", headers: signedHeaders(IN, raw, new Date(), delivery_id), body: raw });
    expect(dup.status).toBe(200);
    expect(Number((await one("SELECT count(*) FROM studio_deliveries WHERE delivery_id = $1", [delivery_id])).count)).toBe(1);
    // Old event (seq 1) under a new delivery id: stored, status stays review_required.
    const late = await fetch(callbackUrl, { method: "POST", headers: signedHeaders(IN, raw), body: raw });
    expect(late.status).toBe(200);
    expect((await one("SELECT status FROM studio_jobs WHERE job_id = $1", [jobId])).status).toBe("review_required");
    // Wrong secret: refused before anything is stored.
    const before = Number((await one("SELECT count(*) FROM studio_deliveries")).count);
    const forged = await fetch(callbackUrl, { method: "POST", headers: signedHeaders(OUT, raw), body: raw });
    expect(forged.status).toBe(401);
    expect(Number((await one("SELECT count(*) FROM studio_deliveries")).count)).toBe(before);
    await expectDbError(db.query("UPDATE studio_deliveries SET applied = false"), /append-only/);
    await expectDbError(db.query("DELETE FROM studio_renders"), /append-only/);
  });

  it("opens the final-edit gate only for the owner's approval of the exact render, confirmed by Studio", async () => {
    const code = await readyContent();
    const { jobId } = await sendJob(code);
    const r = await one("SELECT render_id, sha256 FROM studio_renders WHERE job_id = $1", [jobId]);
    await expectDbError(tx(() => approveRender(db, admin, code, r.render_id, r.sha256, null)), /Only the owner/);
    await expectDbError(tx(() => approveRender(db, owner, code, r.render_id, "0".repeat(64), null)), /fingerprint/);
    const mcId = (await one("SELECT id FROM master_contents WHERE master_code = $1", [code])).id;
    // An approval recorded here but not yet confirmed by Studio does not open the gate.
    const { approvalId, outboxId } = await tx(() => approveRender(db, owner, code, r.render_id, r.sha256, "Looks right"));
    expect((await one("SELECT content_gate_passed($1, 'final_asset') AS ok", [mcId])).ok).toBe(false);
    const sent = await sendNow(db, client, outboxId);
    expect(sent).toMatchObject({ status: "sent", http: 201 });
    await mock.idle();
    expect(await one("SELECT event FROM studio_approval_confirmations WHERE approval_id = $1", [approvalId])).toEqual({ event: "approved" });
    expect((await one("SELECT content_gate_passed($1, 'final_asset') AS ok", [mcId])).ok).toBe(true);
    expect(await state(code)).toBe("final_edit_approved");

    // Withdrawing it closes the gate again and sends the item back to review.
    const rv = await tx(() => revokeRenderApproval(db, owner, code, approvalId, "Caption typo"));
    await sendNow(db, client, rv.outboxId);
    await mock.idle();
    expect((await one("SELECT content_gate_passed($1, 'final_asset') AS ok", [mcId])).ok).toBe(false);
    expect(await state(code)).toBe("edit_under_review");
    expect(await one("SELECT event FROM studio_approval_confirmations WHERE approval_id = $1 AND event = 'revoked'", [approvalId])).toEqual({ event: "revoked" });
  });

  it("turns timestamped notes into a revision, makes v2, and refuses approval of the superseded v1", async () => {
    expect(parseNotes("0:03 cut the pause\n\n1:12.5 - punch in\nwarmer colour")).toEqual([
      { at: "0:03", text: "cut the pause" }, { at: "1:12.5", text: "punch in" }, { at: null, text: "warmer colour" },
    ]);
    const code = await readyContent();
    const { jobId } = await sendJob(code);
    const v1 = await one("SELECT render_id, sha256 FROM studio_renders WHERE job_id = $1", [jobId]);
    const rq = await tx(() => requestRenderChanges(db, admin, code, v1.render_id, "0:03 cut the pause"));
    expect(await state(code)).toBe("edit_revisions_requested");
    await sendNow(db, client, rq.outboxId);
    await mock.idle();
    const renders = (await db.query("SELECT version, sha256 FROM studio_renders WHERE job_id = $1 ORDER BY version", [jobId])).rows;
    expect(renders.map((x) => x.version)).toEqual([1, 2]);
    expect(await state(code)).toBe("edit_under_review");
    await expectDbError(tx(() => approveRender(db, owner, code, v1.render_id, v1.sha256, null)), /newer version/);
  });

  it("records Studio's 409 as a refusal and retries network failures with backoff", async () => {
    const code = await readyContent();
    const { jobId } = await sendJob(code);
    const r = await one("SELECT render_id, sha256, asset_id FROM studio_renders WHERE job_id = $1", [jobId]);
    // Forge an approval body with a wrong hash straight into the outbox: Studio must refuse it and nothing be confirmed.
    const ap = await one("INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, master_content_id) SELECT 'final_asset', $1, $2, 'approved', $3, master_content_id FROM studio_renders WHERE render_id = $4 RETURNING id",
      [r.asset_id, r.sha256, owner.id, r.render_id]);
    const ob = await one("INSERT INTO studio_outbox (kind, job_id, approval_id, path, body, idempotency_key) VALUES ('approval', $1, $2, '/v1/approvals', $3, $4) RETURNING id",
      [jobId, ap.id, JSON.stringify({ approval_id: ap.id, render_id: r.render_id, sha256: "0".repeat(64) }), ap.id]);
    expect(await sendNow(db, client, ob.id)).toMatchObject({ status: "rejected", http: 409 });
    expect((await one("SELECT response FROM studio_outbox WHERE id = $1", [ob.id])).response).toEqual({ error: "sha256_mismatch" });

    const down = new StudioClient({ baseUrl: "http://127.0.0.1:9", secret: OUT, timeoutMs: 500 });
    const c = await tx(() => cancelStudioJob(db, admin, code, jobId));
    const res = await drainOutbox(db, down);
    expect(res.failures.length).toBe(1);
    const row = await one("SELECT status, attempts, next_attempt_at > now() AS later FROM studio_outbox WHERE id = $1", [c.outboxId]);
    expect(row).toMatchObject({ status: "pending", attempts: 1, later: true });
  });

  it("catches up by polling when webhooks never arrive", async () => {
    const quiet = await startStudioMock({ verifySecret: OUT, signSecret: IN, dropWebhooks: true });
    const qc = new StudioClient({ baseUrl: quiet.url, secret: OUT, timeoutMs: 5000 });
    const code = await readyContent();
    const { outboxId, jobId } = await tx(() => createStudioJob(db, admin.id, code, { template: "diary", callbackUrl }));
    await sendNow(db, qc, outboxId);
    await quiet.idle();
    expect((await one("SELECT status FROM studio_jobs WHERE job_id = $1", [jobId])).status).toBe("sent");
    const res = await reconcileJobs(db, qc, { jobIds: [jobId] });
    expect(res.failures).toEqual([]);
    expect((await one("SELECT status FROM studio_jobs WHERE job_id = $1", [jobId])).status).toBe("review_required");
    expect(Number((await one("SELECT count(*) FROM studio_deliveries WHERE job_id = $1 AND source = 'poll'", [jobId])).count)).toBe(7);
    // Polling again applies nothing new.
    expect((await reconcileJobs(db, qc, { jobIds: [jobId] })).applied).toBe(0);
    await quiet.close();
  });
});
