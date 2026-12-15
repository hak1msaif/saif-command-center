/**
 * Stand-in for SAIF Studio, following contract v1.0 (https://claude.ai/artifact/F3CSJzSRpZwKcxrjLLP4Th) until the real one
 * exists. Used by tests and for local/staging trials. It edits nothing: every "render" is a few fake bytes with a real sha256.
 *
 *   STUDIO_MOCK_PORT=4010 STUDIO_OUTBOUND_SECRET=… STUDIO_INBOUND_SECRET=… npx tsx scripts/studio-mock.ts
 *
 * STUDIO_OUTBOUND_SECRET is what the Command Center signs with (the mock verifies it); STUDIO_INBOUND_SECRET is what the
 * mock signs its events with (the Command Center verifies it). Set STUDIO_MOCK_DROP_WEBHOOKS=1 to test the polling fallback.
 */
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { signedHeaders, verifySigned } from "../src/studio/signing.ts";

type Ev = Record<string, unknown> & { type: string; delivery_id: string; seq: number };
interface Render { render_id: string; sha256: string; version: number; job_id: string; output_id: string }
interface Job { job_id: string; content_id: string; callback_url: string; version: number; seq: number; status: string; events: Ev[]; renders: Render[] }

export interface MockOptions { port?: number; verifySecret: string; signSecret: string; stepMs?: number; dropWebhooks?: boolean; log?: (m: string) => void }

export function startStudioMock(o: MockOptions) {
  const jobs = new Map<string, Job>();
  const approvals = new Map<string, { status: number; body: unknown }>();
  const renders = new Map<string, Render>();
  const revisions = new Map<string, number>();
  const delivered: Array<{ type: string; status: number | string }> = [];
  const log = o.log ?? (() => {});
  let chain: Promise<void> = Promise.resolve();

  const emit = (job: Job, type: string, extra: Record<string, unknown> = {}) => {
    const ev: Ev = { type, job_id: job.job_id, content_id: job.content_id, seq: ++job.seq, occurred_at: new Date().toISOString(), delivery_id: randomUUID(), ...extra };
    job.events.push(ev);
    // Deliveries go out one by one, in order, like Studio's queue.
    chain = chain.then(async () => {
      if (o.stepMs) await new Promise((r) => setTimeout(r, o.stepMs));
      if (o.dropWebhooks) { delivered.push({ type, status: "dropped" }); return; }
      const { delivery_id, ...payload } = ev;
      const raw = JSON.stringify(payload);
      try {
        const res = await fetch(job.callback_url, { method: "POST", headers: signedHeaders(o.signSecret, raw, new Date(), delivery_id), body: raw, signal: AbortSignal.timeout(10_000) });
        delivered.push({ type, status: res.status });
        log(`→ ${type} ${res.status}`);
      } catch (e) {
        delivered.push({ type, status: String((e as Error).message) });
      }
    });
  };

  const renderVersion = (job: Job, version: number) => {
    emit(job, "edit.started", { version });
    const render_id = `RND-${randomUUID().slice(0, 8)}`;
    emit(job, "render.started", { render_id, output_id: "master-9x16", version });
    const sha256 = createHash("sha256").update(`${job.job_id}:${version}:${render_id}`).digest("hex");
    const r = { render_id, sha256, version, job_id: job.job_id, output_id: "master-9x16" };
    job.renders.push(r); renders.set(render_id, r);
    emit(job, "render.completed", { render_id, sha256, size: 1234567, duration: 42.5, version, output_id: "master-9x16", kind: "master",
      download_url: `http://localhost:${o.port ?? 4010}/files/${render_id}.mp4` });
    job.status = "review_required";
    emit(job, "version.review_required", { version, render_ids: [render_id] });
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const send = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const v = verifySigned({ get: (k) => (req.headers[k.toLowerCase()] as string | undefined) ?? null }, raw, [o.verifySecret]);
    if (!v.ok) return send(v.status, { error: v.reason });
    const url = new URL(req.url ?? "/", "http://mock");
    const body = raw ? JSON.parse(raw) : {};
    const p = url.pathname;
    let m: RegExpMatchArray | null;

    if (req.method === "POST" && p === "/v1/jobs") {
      const existing = jobs.get(body.job_id);
      if (existing) return send(202, { job_id: existing.job_id, version: 1 });
      if (!/^SAIF-\d{6}$/.test(body.content_id ?? "")) return send(422, { error: "content_id" });
      if (!body.callback_url || !Array.isArray(body.sources) || !body.sources.length) return send(422, { error: "callback_url and sources are required" });
      const job: Job = { job_id: body.job_id, content_id: body.content_id, callback_url: body.callback_url, version: 1, seq: 0, status: "accepted", events: [], renders: [] };
      jobs.set(job.job_id, job);
      send(202, { job_id: job.job_id, version: 1 });
      emit(job, "job.accepted", { queue_position: 1, eta: new Date(Date.now() + 20 * 60_000).toISOString() });
      emit(job, "media.validated", { sources: body.sources.map((s: { drive_file_id: string }) => ({ drive_file_id: s.drive_file_id, sha256: createHash("sha256").update(s.drive_file_id).digest("hex"), duration: 61.2, resolution: "1080x1920", fps: 30, orientation: "portrait", audio: true })) });
      emit(job, "media.transcribed", { transcript_id: `TR-${job.job_id}`, word_count: 180, language: "en" });
      renderVersion(job, 1);
      return;
    }
    if (req.method === "GET" && (m = p.match(/^\/v1\/jobs\/([^/]+)$/))) {
      const job = jobs.get(decodeURIComponent(m[1]!));
      return job ? send(200, { job_id: job.job_id, status: job.status, version: job.version, renders: job.renders, events: job.events }) : send(404, { error: "job_not_found" });
    }
    if (req.method === "POST" && (m = p.match(/^\/v1\/jobs\/([^/]+)\/revisions$/))) {
      const job = jobs.get(decodeURIComponent(m[1]!));
      if (!job) return send(404, { error: "job_not_found" });
      const done = revisions.get(body.revision_id);
      if (done) return send(202, { new_version: done });
      job.version += 1; revisions.set(body.revision_id, job.version);
      send(202, { new_version: job.version });
      emit(job, "version.changes_requested", { version: body.base_version, notes: body.notes });
      renderVersion(job, job.version);
      return;
    }
    if (req.method === "POST" && (m = p.match(/^\/v1\/jobs\/([^/]+)\/cancel$/))) {
      const job = jobs.get(decodeURIComponent(m[1]!));
      if (!job) return send(404, { error: "job_not_found" });
      job.status = "cancelled"; send(200, { ok: true }); emit(job, "job.cancelled"); return;
    }
    if (req.method === "POST" && p === "/v1/approvals") {
      const prev = approvals.get(body.approval_id);
      if (prev) return send(prev.status, prev.body);
      const r = renders.get(body.render_id);
      const job = r ? jobs.get(r.job_id) : undefined;
      let out: { status: number; body: unknown };
      if (!r || !job) out = { status: 409, body: { error: "render_not_found" } };
      else if (r.sha256 !== body.sha256) out = { status: 409, body: { error: "sha256_mismatch" } };
      else if (job.renders.some((x) => x.output_id === r.output_id && x.version > r.version)) out = { status: 409, body: { error: "superseded_version" } };
      else out = { status: 201, body: { approval_id: body.approval_id, render_id: r.render_id } };
      if (out.status !== 409) approvals.set(body.approval_id, out); // a refusal records nothing
      send(out.status, out.body);
      if (out.status === 201 && r && job) {
        job.status = "approved";
        emit(job, "version.approved", { version: r.version, render_id: r.render_id, sha256: r.sha256, approval_id: body.approval_id, approved_by: body.approved_by, approved_at: body.approved_at });
      }
      return;
    }
    if (req.method === "POST" && (m = p.match(/^\/v1\/approvals\/([^/]+)\/revoke$/))) {
      const id = decodeURIComponent(m[1]!);
      const a = approvals.get(id) as { body: { render_id: string } } | undefined;
      if (!a) return send(404, { error: "approval_not_found" });
      const r = renders.get(a.body.render_id)!; const job = jobs.get(r.job_id)!;
      job.status = "review_required"; send(200, { ok: true });
      emit(job, "version.approval_revoked", { approval_id: id, render_id: r.render_id, revoked_at: body.revoked_at });
      return;
    }
    if (req.method === "GET" && (m = p.match(/^\/v1\/renders\/([^/]+)\/download$/))) {
      const r = renders.get(decodeURIComponent(m[1]!));
      return r ? send(200, { download_url: null, note: "The stand-in makes no video files" }) : send(404, { error: "render_not_found" });
    }
    send(404, { error: "not_found" });
  });

  return new Promise<{ url: string; close: () => Promise<void>; idle: () => Promise<void>; delivered: typeof delivered; jobs: typeof jobs }>((resolve) => {
    server.listen(o.port ?? 0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(() => r())),
        idle: async () => { let c; do { c = chain; await c; } while (c !== chain); },
        delivered, jobs,
      });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  if (!env.STUDIO_OUTBOUND_SECRET || !env.STUDIO_INBOUND_SECRET) throw new Error("Set STUDIO_OUTBOUND_SECRET and STUDIO_INBOUND_SECRET");
  const mock = await startStudioMock({
    port: Number(env.STUDIO_MOCK_PORT || 4010), verifySecret: env.STUDIO_OUTBOUND_SECRET, signSecret: env.STUDIO_INBOUND_SECRET,
    stepMs: Number(env.STUDIO_MOCK_STEP_MS || 1500), dropWebhooks: env.STUDIO_MOCK_DROP_WEBHOOKS === "1", log: console.log,
  });
  console.log(`SAIF Studio stand-in listening on ${mock.url}`);
}
