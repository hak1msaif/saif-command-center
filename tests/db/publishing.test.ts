import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { StepResult, VideoSource } from "../../src/publishing/platforms.ts";
import {
  approveFinalEdit, approvePublishJob, cancelPublishJob, createPublishJob, type PublishDeps, PublishError, resolveUncertain,
  revokeFinalEdit, revokePublishJob, runPublishing, setPublishingPaused, setYoutubeUploads, updatePublishJob,
} from "../../src/publishing/queue.ts";
import { migrate } from "../../src/db/migrate.ts";
import { TEST_DB, expectDbError, freshDb } from "./helpers.ts";

let db: pg.Client, pool: pg.Pool;
let owner: { id: string; role: string }, admin: { id: string; role: string };
let ig: string, tt: string, yt: string;
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const NOW = new Date("2026-12-17T15:00:00Z");

/** A content item at final_edit-ready stage with a checked finished edit. */
async function item(opts: { approve?: boolean; uri?: string } = {}) {
  const mc = await one("INSERT INTO master_contents (working_title) VALUES ('Pub test') RETURNING id, master_code");
  const script = await one("INSERT INTO scripts (master_content_id, version, body) VALUES ($1, 1, 'Say the thing') RETURNING id", [mc.id]);
  await db.query("ALTER TABLE master_contents DISABLE TRIGGER USER");
  await db.query("UPDATE master_contents SET lifecycle_state = 'edit_under_review', current_script_id = $2 WHERE id = $1", [mc.id, script.id]);
  await db.query("ALTER TABLE master_contents ENABLE TRIGGER USER");
  const fileSha = sha(`file-${mc.id}`);
  const asset = await one(
    `INSERT INTO creative_assets (master_content_id, kind, version, storage_uri, sha256, mime_type, bytes)
     VALUES ($1, 'final_master', 1, $2, $3, 'video/mp4', 1000) RETURNING id`, [mc.id, opts.uri ?? `s3://b/edits/${mc.master_code}/f.mp4`, fileSha]);
  if (opts.approve !== false) await approveFinalEdit(pool, owner, mc.master_code, asset.id, fileSha);
  return { code: mc.master_code as string, mcId: mc.id as string, assetId: asset.id as string, fileSha };
}

/** A scripted platform: each start/poll returns the next queued result. */
function fakePlatform(starts: StepResult[], polls: StepResult[] = []) {
  const calls = { start: 0, poll: 0 };
  return {
    calls,
    publisher: {
      start: async () => { calls.start++; return starts.shift() ?? { kind: "failed", error: "no more scripted starts" } as StepResult; },
      poll: async () => { calls.poll++; return polls.shift() ?? { kind: "processing", containerId: "c1" } as StepResult; },
    },
  };
}

function deps(p: ReturnType<typeof fakePlatform>, o: { hold?: string; noVideo?: boolean } = {}): PublishDeps {
  const video: VideoSource = { size: 1000, mime: "video/mp4", url: () => "https://bucket/x", range: async () => new Uint8Array(), stream: async () => new ReadableStream() };
  return {
    publisherFor: async () => (o.hold ? { hold: o.hold } : { publisher: p.publisher }),
    video: () => (o.noVideo ? null : video),
  };
}

const igFields = (over: Partial<{ caption: string; scheduledFor: Date; options: Record<string, unknown> }> = {}) => ({
  socialAccountId: ig, caption: "New video", scheduledFor: NOW, options: { shareToFeed: true, trial: null }, ...over,
});

beforeAll(async () => {
  db = await freshDb();
  pool = new pg.Pool({ connectionString: TEST_DB, max: 4 });
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@x.test','O','owner') RETURNING id")).id, role: "owner" };
  admin = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@x.test','A','admin') RETURNING id")).id, role: "admin" };
  ig = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram','1784','hak1msaif') RETURNING id")).id;
  tt = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('tiktok','open1','hak1m') RETURNING id")).id;
  yt = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('youtube','UC1','hak1msaif') RETURNING id")).id;
});
afterAll(async () => { await pool.end(); await db.end(); });
beforeEach(async () => {
  await db.query("UPDATE app_settings SET value = 'false' WHERE key IN ('publishing_paused','youtube_uploads_enabled')");
  await db.query("UPDATE publish_jobs SET status = 'cancelled' WHERE status NOT IN ('published','cancelled')");
});

describe("finished edit approval", () => {
  it("needs a checked file, the latest version, and the owner; moves the item to final_edit_approved", async () => {
    const c = await item({ approve: false });
    await expect(approveFinalEdit(pool, admin, c.code, c.assetId, c.fileSha)).rejects.toThrow(/Only the owner/);
    await expect(approveFinalEdit(pool, owner, c.code, c.assetId, sha("other"))).rejects.toThrow(/fingerprint/);
    const v2 = await one(`INSERT INTO creative_assets (master_content_id, kind, version, storage_uri, mime_type, bytes) VALUES ($1,'final_master',2,'s3://b/x2.mp4','video/mp4',1) RETURNING id`, [c.mcId]);
    await expect(approveFinalEdit(pool, owner, c.code, c.assetId, c.fileSha)).rejects.toThrow(/newer version/);
    await expect(approveFinalEdit(pool, owner, c.code, v2.id, c.fileSha)).rejects.toThrow(/hasn't been checked/);
    const d = await item({ approve: false });
    await approveFinalEdit(pool, owner, d.code, d.assetId, d.fileSha);
    expect((await one("SELECT lifecycle_state::text AS s FROM master_contents WHERE id = $1", [d.mcId])).s).toBe("final_edit_approved");
  });
});

describe("publish jobs", () => {
  it("can't be created before the finished edit is approved", async () => {
    const c = await item({ approve: false });
    await expect(createPublishJob(pool, admin, c.code, igFields(), NOW)).rejects.toThrow(/Approve the finished edit first/);
  });

  it("goes out only after the owner approves the exact version, and records the receipt", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields(), NOW);
    await expect(createPublishJob(pool, admin, c.code, igFields(), NOW)).rejects.toThrow(/already in the queue/);
    // Not approved: the worker leaves it alone.
    const p = fakePlatform([{ kind: "processing", containerId: "c1" }], [{ kind: "processing", containerId: "c1" }, { kind: "published", mediaId: "m1", permalink: "https://instagram.com/p/x" }]);
    expect((await runPublishing(pool, deps(p), NOW)).started).toBe(0);
    // The database itself refuses a posting state without the approval.
    await expectDbError(db.query("UPDATE publish_jobs SET status = 'uploading' WHERE id = $1", [job.id]), /lacks owner approval/);

    await expect(approvePublishJob(pool, admin, job.id, job.hash, NOW)).rejects.toThrow(/Only the owner/);
    await expect(approvePublishJob(pool, owner, job.id, sha("stale"), NOW)).rejects.toThrow(/changed since you opened it/);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    expect((await one("SELECT lifecycle_state::text AS s FROM master_contents WHERE id = $1", [c.mcId])).s).toBe("scheduled");

    const r1 = await runPublishing(pool, deps(p), NOW);
    expect(r1.started).toBe(1);
    expect((await one("SELECT status::text AS s, platform_container_id FROM publish_jobs WHERE id = $1", [job.id]))).toEqual({ s: "processing", platform_container_id: "c1" });
    const r2 = await runPublishing(pool, deps(p), new Date(NOW.getTime() + 60_000));
    expect(r2.published).toBe(1);
    const done = await one("SELECT status::text AS s, permalink, platform_media_id, publication_id FROM publish_jobs WHERE id = $1", [job.id]);
    expect(done).toMatchObject({ s: "published", permalink: "https://instagram.com/p/x", platform_media_id: "m1" });
    const pub = await one("SELECT master_content_id, match_method, media_kind::text AS k FROM publications WHERE id = $1", [done.publication_id]);
    expect(pub).toEqual({ master_content_id: c.mcId, match_method: "publish_job", k: "reel" });
    expect((await one("SELECT outcome FROM publish_attempts WHERE publish_job_id = $1", [job.id])).outcome).toBe("success");
    expect(p.calls.start).toBe(1);
    expect((await one("SELECT lifecycle_state::text AS s FROM master_contents WHERE id = $1", [c.mcId])).s).toBe("published");
    // Published: can't be cancelled or edited.
    await expect(cancelPublishJob(pool, admin, job.id)).rejects.toThrow(/can't be cancelled/);
  });

  it("withdraws the approval when the post is edited after approval", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields({ caption: "First" }), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    const e = await updatePublishJob(pool, admin, job.id, { caption: "Second", scheduledFor: NOW, options: { shareToFeed: true } }, NOW);
    expect(e.changed).toBe(true);
    const row = await one("SELECT status::text AS s, approval_id, job_hash, hold_reason FROM publish_jobs WHERE id = $1", [job.id]);
    expect(row).toMatchObject({ s: "awaiting_approval", approval_id: null, job_hash: e.hash });
    expect(row.hold_reason).toMatch(/Edited after approval/);
    expect((await one("SELECT count(*)::int AS n FROM approvals WHERE subject_id = $1 AND decision = 'revoked'", [job.id])).n).toBe(1);
    // The old approval can't be put back by hand.
    const old = await one("SELECT id FROM approvals WHERE subject_id = $1 AND decision = 'approved'", [job.id]);
    await expectDbError(db.query("UPDATE publish_jobs SET status = 'approved', approval_id = $2 WHERE id = $1", [job.id, old.id]), /lacks owner approval/);
  });

  it("stops when the finished file changes after approval", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields(), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    await db.query("UPDATE creative_assets SET sha256 = $2 WHERE id = $1", [c.assetId, sha("swapped")]);
    const p = fakePlatform([{ kind: "published", mediaId: "zz", permalink: null }]);
    const r = await runPublishing(pool, deps(p), NOW);
    expect(r.started).toBe(0);
    expect(p.calls.start).toBe(0);
    expect((await one("SELECT status::text AS s FROM publish_jobs WHERE id = $1", [job.id])).s).toBe("awaiting_approval");
  });

  it("does nothing while publishing is paused", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields(), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    await setPublishingPaused(pool, owner, true);
    const p = fakePlatform([{ kind: "published", mediaId: "p1", permalink: null }]);
    expect((await runPublishing(pool, deps(p), NOW)).paused).toBe(true);
    expect(p.calls.start).toBe(0);
    await expectDbError(db.query("UPDATE publish_jobs SET status = 'queued' WHERE id = $1", [job.id]), /paused/);
    await expect(setPublishingPaused(pool, admin, false)).rejects.toThrow(/Only the owner/);
    await setPublishingPaused(pool, owner, false);
    expect((await runPublishing(pool, deps(p), NOW)).published).toBe(1);
  });

  it("waits for a person when the publish answer is lost, and never posts again on its own", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields(), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    const p = fakePlatform([{ kind: "uncertain", error: "no answer" }]);
    await runPublishing(pool, deps(p), NOW);
    expect((await one("SELECT status::text AS s, hold_reason FROM publish_jobs WHERE id = $1", [job.id]))).toEqual({ s: "manual_required", hold_reason: "no answer" });
    await runPublishing(pool, deps(p), new Date(NOW.getTime() + 3600_000));
    expect(p.calls.start).toBe(1);
    await expect(resolveUncertain(pool, owner, job.id, { posted: true, permalink: "not a link" })).rejects.toThrow(/https link/);
    await resolveUncertain(pool, owner, job.id, { posted: true, permalink: "https://instagram.com/p/y" });
    expect((await one("SELECT status::text AS s, permalink FROM publish_jobs WHERE id = $1", [job.id]))).toEqual({ s: "published", permalink: "https://instagram.com/p/y" });
  });

  it("retries with back-off when nothing went out, then fails after the last attempt", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields(), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    const p = fakePlatform([{ kind: "retry", error: "busy" }, { kind: "retry", error: "busy" }, { kind: "retry", error: "busy" }]);
    await runPublishing(pool, deps(p), NOW);
    const a = await one("SELECT status::text AS s, next_attempt_at, attempts FROM publish_jobs WHERE id = $1", [job.id]);
    expect(a).toMatchObject({ s: "approved", attempts: 1 });
    expect(new Date(a.next_attempt_at).getTime()).toBe(NOW.getTime() + 5 * 60_000);
    expect((await runPublishing(pool, deps(p), new Date(NOW.getTime() + 60_000))).started).toBe(0);
    await runPublishing(pool, deps(p), new Date(NOW.getTime() + 6 * 60_000));
    await runPublishing(pool, deps(p), new Date(NOW.getTime() + 60 * 60_000));
    expect((await one("SELECT status::text AS s, last_error FROM publish_jobs WHERE id = $1", [job.id]))).toEqual({ s: "failed", last_error: "busy" });
  });

  it("goes out again after a failed post is edited and re-approved, keeping the earlier attempt in the log", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields({ caption: "First" }), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    const p = fakePlatform([{ kind: "failed", error: "account must be private" }, { kind: "published", mediaId: "m-retry", permalink: null }]);
    await runPublishing(pool, deps(p), NOW);
    expect((await one("SELECT status::text AS s FROM publish_jobs WHERE id = $1", [job.id])).s).toBe("failed");
    const e = await updatePublishJob(pool, admin, job.id, { caption: "Second", scheduledFor: NOW, options: { shareToFeed: true } }, NOW);
    await approvePublishJob(pool, owner, job.id, e.hash, NOW);
    const r = await runPublishing(pool, deps(p), new Date(NOW.getTime() + 60_000));
    expect(r.started).toBe(1);
    const row = await one("SELECT status::text AS s, hold_reason, attempts FROM publish_jobs WHERE id = $1", [job.id]);
    expect(row).toMatchObject({ s: "published", hold_reason: null, attempts: 1 });
    const log = (await db.query("SELECT attempt_no FROM publish_attempts WHERE publish_job_id = $1 ORDER BY attempt_no", [job.id])).rows.map((x) => x.attempt_no);
    expect(log).toEqual([1, 2]);
  });

  it("holds YouTube until the audit switch is on, and holds when the platform can't post yet", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, { socialAccountId: yt, caption: "Desc", scheduledFor: NOW, options: { title: "My video", privacy: "public" } }, NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    const p = fakePlatform([{ kind: "published", mediaId: "yt1", permalink: "https://youtu.be/yt1" }]);
    await runPublishing(pool, deps(p), NOW);
    expect((await one("SELECT status::text AS s, hold_reason FROM publish_jobs WHERE id = $1", [job.id])).hold_reason).toMatch(/YouTube's API audit/);
    await setYoutubeUploads(pool, owner, true);
    await runPublishing(pool, deps(p, { hold: "posting permission isn't granted yet" }), new Date(NOW.getTime() + 2 * 3600_000));
    expect((await one("SELECT hold_reason FROM publish_jobs WHERE id = $1", [job.id])).hold_reason).toMatch(/permission/);
    await runPublishing(pool, deps(p), new Date(NOW.getTime() + 3 * 3600_000));
    expect((await one("SELECT status::text AS s FROM publish_jobs WHERE id = $1", [job.id])).s).toBe("published");
  });

  it("checks the TikTok settings before approval", async () => {
    const c = await item();
    const base = { socialAccountId: tt, caption: "Hi", scheduledFor: NOW };
    const job = await createPublishJob(pool, admin, c.code, { ...base, options: { allowComment: true } }, NOW);
    await expect(approvePublishJob(pool, owner, job.id, job.hash, NOW)).rejects.toThrow(/Choose who can see the TikTok post.*Music Usage/);
    const fixed = await updatePublishJob(pool, admin, job.id, { caption: "Hi", scheduledFor: NOW, options: { privacy: "SELF_ONLY", commercial: true, brandedContent: true, musicConsent: true } }, NOW);
    await expect(approvePublishJob(pool, owner, job.id, fixed.hash, NOW)).rejects.toThrow(/Branded content can't be private/);
    const ok = await updatePublishJob(pool, admin, job.id, { caption: "Hi", scheduledFor: NOW, options: { privacy: "PUBLIC_TO_EVERYONE", commercial: true, brandedContent: true, musicConsent: true } }, NOW);
    await approvePublishJob(pool, owner, job.id, ok.hash, NOW);
    const opts = (await one("SELECT platform_options FROM publish_jobs WHERE id = $1", [job.id])).platform_options;
    expect(opts).toMatchObject({ allowComment: false, allowDuet: false, allowStitch: false, brandedContent: true, yourBrand: false });
  });

  it("withdrawing the final-edit approval withdraws the posts of that file", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields(), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    expect((await revokeFinalEdit(pool, owner, c.code, "wrong cut")).postsWithdrawn).toBe(1);
    expect((await one("SELECT status::text AS s FROM publish_jobs WHERE id = $1", [job.id])).s).toBe("awaiting_approval");
    await expect(approvePublishJob(pool, owner, job.id, job.hash, NOW)).rejects.toThrow(/finished edit's approval changed/);
  });

  it("owner can withdraw one approval; admins can cancel", async () => {
    const c = await item();
    const job = await createPublishJob(pool, admin, c.code, igFields(), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    await expect(revokePublishJob(pool, admin, job.id, null)).rejects.toThrow(PublishError);
    await revokePublishJob(pool, owner, job.id, "later");
    expect((await one("SELECT status::text AS s FROM publish_jobs WHERE id = $1", [job.id])).s).toBe("awaiting_approval");
    await cancelPublishJob(pool, admin, job.id);
    expect((await one("SELECT status::text AS s FROM publish_jobs WHERE id = $1", [job.id])).s).toBe("cancelled");
  });

  it("holds a post whose file isn't in our storage", async () => {
    const c = await item({ uri: "gdrive://abc" });
    const job = await createPublishJob(pool, admin, c.code, igFields(), NOW);
    await approvePublishJob(pool, owner, job.id, job.hash, NOW);
    const p = fakePlatform([]);
    await runPublishing(pool, deps(p, { noVideo: true }), NOW);
    expect((await one("SELECT hold_reason FROM publish_jobs WHERE id = $1", [job.id])).hold_reason).toMatch(/isn't in our storage/);
  });

  it("rolls back cleanly and re-applies (0018)", async () => {
    const down = await readFile(new URL("../../db/rollback/0018_publishing.down.sql", import.meta.url), "utf8");
    const c = new pg.Client({ connectionString: TEST_DB });
    await c.connect();
    try {
      await c.query("BEGIN");
      await c.query(down);
      await c.query("COMMIT");
      expect((await c.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'publish_jobs' AND column_name = 'platform'")).rows[0].n).toBe(0);
    } finally { await c.end(); }
    expect(await migrate(TEST_DB)).toEqual(["0018_publishing"]);
  });
});
