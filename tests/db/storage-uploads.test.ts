import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StorageClient, type StorageConfig } from "../../src/storage/s3.ts";
import { abortUpload, completeUpload, downloadLink, PART_SIZE, purgeRawFootage, signParts, startUpload, storageHousekeeping, UploadError, verifyUploads } from "../../src/storage/uploads.ts";
import { migrate } from "../../src/db/migrate.ts";
import { TEST_DB, freshDb } from "./helpers.ts";

/** A small in-memory S3 (path-style) with just the calls footage uploads use. */
function fakeS3() {
  const objects = new Map<string, { body: Buffer; modified: Date }>();
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer>; initiated: Date }>();
  let seq = 0;
  const etag = (b: Buffer) => `"${createHash("md5").update(b).digest("hex")}"`;
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const key = decodeURIComponent(url.pathname.replace(/^\/b\/?/, ""));
    const q = url.searchParams;
    const body = init.body ? Buffer.from(init.body as Uint8Array | string) : Buffer.alloc(0);
    const xml = (s: string, status = 200) => new Response(s, { status, headers: { "content-type": "application/xml" } });
    if (key === "") {
      if (q.has("list-type")) {
        const items = [...objects].filter(([k]) => k.startsWith(q.get("prefix") ?? ""));
        return xml(`<ListBucketResult><IsTruncated>false</IsTruncated>${items.map(([k, o]) => `<Contents><Key>${k}</Key><Size>${o.body.length}</Size><LastModified>${o.modified.toISOString()}</LastModified></Contents>`).join("")}</ListBucketResult>`);
      }
      if (q.has("uploads")) {
        return xml(`<ListMultipartUploadsResult>${[...uploads].filter(([, u]) => u.key.startsWith(q.get("prefix") ?? "")).map(([id, u]) => `<Upload><Key>${u.key}</Key><UploadId>${id}</UploadId><Initiated>${u.initiated.toISOString()}</Initiated></Upload>`).join("")}</ListMultipartUploadsResult>`);
      }
    }
    if (method === "POST" && q.has("uploads")) {
      const id = `up-${++seq}`;
      uploads.set(id, { key, parts: new Map(), initiated: new Date() });
      return xml(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    const uid = q.get("uploadId");
    if (uid) {
      const u = uploads.get(uid);
      if (!u || u.key !== key) return xml("<Error><Code>NoSuchUpload</Code></Error>", 404);
      if (method === "PUT") { const n = Number(q.get("partNumber")); u.parts.set(n, body); return new Response(null, { status: 200, headers: { etag: etag(body) } }); }
      if (method === "GET") return xml(`<ListPartsResult><IsTruncated>false</IsTruncated>${[...u.parts].map(([n, b]) => `<Part><PartNumber>${n}</PartNumber><ETag>${etag(b)}</ETag><Size>${b.length}</Size></Part>`).join("")}</ListPartsResult>`);
      if (method === "DELETE") { uploads.delete(uid); return new Response(null, { status: 204 }); }
      if (method === "POST") {
        const nums = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
        objects.set(key, { body: Buffer.concat(nums.map((n) => u.parts.get(n)!)), modified: new Date() });
        uploads.delete(uid);
        return xml(`<CompleteMultipartUploadResult><ETag>"x-${nums.length}"</ETag></CompleteMultipartUploadResult>`);
      }
    }
    const o = objects.get(key);
    if (method === "PUT") { objects.set(key, { body, modified: new Date() }); return new Response(null, { status: 200 }); }
    if (!o) return new Response(null, { status: 404 });
    if (method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(o.body.length) } });
    if (method === "GET") return new Response(new Uint8Array(o.body), { status: 200 });
    if (method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
    return new Response(null, { status: 400 });
  }) as typeof fetch;
  return { objects, uploads, fetchImpl };
}

const cfg: StorageConfig = { accessKey: "k", secretKey: "s", bucket: "b", region: "nyc3", endpoint: "http://s3.test", pathStyle: true, prefix: "staging/" };
let db: pg.Client, pool: pg.Pool, owner: string, other: string;
let s3: ReturnType<typeof fakeS3>, client: StorageClient;
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function content(state?: string) {
  const mc = await one("INSERT INTO master_contents (working_title) VALUES ('Upload test') RETURNING id, master_code");
  if (state) {
    await db.query("ALTER TABLE master_contents DISABLE TRIGGER USER");
    await db.query("UPDATE master_contents SET lifecycle_state = $2 WHERE id = $1", [mc.id, state]);
    await db.query("ALTER TABLE master_contents ENABLE TRIGGER USER");
  }
  const take = await one("INSERT INTO takes (master_content_id, name) VALUES ($1, 'Take 1') RETURNING id", [mc.id]);
  return { code: mc.master_code as string, mcId: mc.id as string, takeId: take.id as string };
}

/** What the browser does: PUT each part to its presigned link. */
async function sendParts(uploadId: string, file: Buffer, nums: number[], user = owner) {
  const { parts } = await signParts(pool, client, user, uploadId, nums);
  for (const p of parts) {
    const start = (p.partNumber - 1) * PART_SIZE;
    const res = await s3.fetchImpl(p.url, { method: "PUT", body: new Uint8Array(file.subarray(start, start + p.size)) });
    expect(res.status).toBe(200);
  }
}

beforeAll(async () => {
  db = await freshDb();
  pool = new pg.Pool({ connectionString: TEST_DB, max: 4 });
  owner = (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@x.test', 'O', 'owner') RETURNING id")).id;
  other = (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@x.test', 'A', 'admin') RETURNING id")).id;
});
afterAll(async () => { await pool.end(); await db.end(); });
beforeEach(() => { s3 = fakeS3(); client = new StorageClient(cfg, s3.fetchImpl); });

describe("footage uploads", () => {
  it("uploads in parts, resumes, joins, links the take, and the worker confirms the hash", async () => {
    const c = await content();
    const file = Buffer.alloc(PART_SIZE * 2 + 1000, 7);
    file.write("hello", 0);
    const start = { code: c.code, takeId: c.takeId, fileName: "My Take #1.MOV", bytes: file.length, modifiedMs: 1765900000000 };
    const a = await startUpload(pool, client, owner, start);
    expect(a.upload).toMatchObject({ partCount: 3, partSize: PART_SIZE });
    expect(a.resumed).toBe(false);
    const row = await one("SELECT object_key, mime_type FROM media_uploads WHERE id = $1", [a.upload.id]);
    expect(row.object_key).toMatch(new RegExp(`^staging/raw/${c.code}/[0-9a-f-]{36}/My-Take-1\\.MOV$`));
    expect(row.mime_type).toBe("video/quicktime");

    await sendParts(a.upload.id, file, [1, 3]);
    await expect(completeUpload(pool, client, owner, a.upload.id, c.code, sha(file))).rejects.toThrow(/1 part is missing/);

    // Same file picked again (page reloaded): the same upload comes back with the parts already stored.
    const b = await startUpload(pool, client, owner, start);
    expect(b).toMatchObject({ resumed: true, doneParts: [1, 3] });
    expect(b.upload.id).toBe(a.upload.id);
    await sendParts(b.upload.id, file, [2]);

    const done = await completeUpload(pool, client, owner, a.upload.id, c.code, sha(file));
    expect(done.already).toBe(false);
    expect(await completeUpload(pool, client, owner, a.upload.id, c.code, sha(file))).toMatchObject({ already: true, assetId: done.assetId });
    const asset = await one("SELECT * FROM creative_assets WHERE id = $1", [done.assetId]);
    expect(asset).toMatchObject({ kind: "raw_footage", storage_uri: `s3://b/${row.object_key}`, bytes: String(file.length), sha256: null, mime_type: "video/quicktime" });
    expect((await one("SELECT asset_id FROM takes WHERE id = $1", [c.takeId])).asset_id).toBe(done.assetId);
    expect((await one("SELECT count(*)::int AS n FROM storage_link_grants WHERE upload_id = $1", [a.upload.id])).n).toBe(3);
    expect((await one("SELECT action FROM audit_log WHERE subject_id = $1 ORDER BY id DESC LIMIT 1", [c.mcId])).action).toBe("take_footage_uploaded");

    expect(await verifyUploads(pool, client)).toMatchObject({ verified: 1 });
    expect((await one("SELECT sha256 FROM creative_assets WHERE id = $1", [done.assetId])).sha256).toBe(sha(file));

    const link = await downloadLink(pool, client, owner, done.assetId);
    expect(link).toContain("response-content-disposition=attachment");
    expect(link).toContain("My%20Take%20%231.MOV");
  });

  it("rejects a file whose stored bytes don't match the browser's hash, and unlinks the take", async () => {
    const c = await content();
    const file = Buffer.from("tiny clip");
    const a = await startUpload(pool, client, owner, { code: c.code, takeId: c.takeId, fileName: "clip.mp4", bytes: file.length });
    await sendParts(a.upload.id, file, [1]);
    await completeUpload(pool, client, owner, a.upload.id, c.code, sha(Buffer.from("something else")));
    expect(await verifyUploads(pool, client)).toMatchObject({ mismatched: 1 });
    expect((await one("SELECT asset_id FROM takes WHERE id = $1", [c.takeId])).asset_id).toBeNull();
    expect((await one("SELECT verify_status FROM media_uploads WHERE id = $1", [a.upload.id])).verify_status).toBe("mismatch");
    expect((await one("SELECT action FROM audit_log WHERE subject_id = $1 ORDER BY id DESC LIMIT 1", [c.mcId])).action).toBe("take_footage_rejected");
  });

  it("refuses wrong types, oversize files, other people's uploads and locked takes", async () => {
    const c = await content();
    const base = { code: c.code, takeId: c.takeId, bytes: 10 };
    await expect(startUpload(pool, client, owner, { ...base, fileName: "virus.exe" })).rejects.toThrow(/Only MOV, MP4/);
    await expect(startUpload(pool, client, owner, { ...base, fileName: "big.mov", bytes: 51 * 1024 ** 3 })).rejects.toThrow(/over 50 GB/);
    const a = await startUpload(pool, client, owner, { ...base, fileName: "a.wav" });
    await expect(signParts(pool, client, other, a.upload.id, [1])).rejects.toBeInstanceOf(UploadError);
    await expect(signParts(pool, client, owner, a.upload.id, [2])).rejects.toThrow(/valid part numbers/);
    await abortUpload(pool, client, owner, a.upload.id);
    expect(s3.uploads.size).toBe(0);
    await expect(signParts(pool, client, owner, a.upload.id, [1])).rejects.toThrow(/finished or cancelled/);

    const locked = await content("editing_underway");
    await expect(startUpload(pool, client, owner, { code: locked.code, takeId: locked.takeId, fileName: "a.mov", bytes: 10 })).rejects.toThrow(/Editing has started/);
  });

  it("clears week-old unfinished uploads and month-old backups", async () => {
    const c = await content();
    const a = await startUpload(pool, client, owner, { code: c.code, takeId: c.takeId, fileName: "old.mov", bytes: 10 });
    await db.query("UPDATE media_uploads SET created_at = now() - interval '8 days' WHERE id = $1", [a.upload.id]);
    s3.objects.set("staging/backups/old.dump", { body: Buffer.from("x"), modified: new Date(Date.now() - 31 * 86400_000) });
    s3.objects.set("staging/backups/new.dump", { body: Buffer.from("y"), modified: new Date() });
    expect(await storageHousekeeping(pool, client)).toEqual({ aborted: 1, backupsDeleted: 1, rawPurged: 0, rawBytesFreed: 0 });
    expect([...s3.objects.keys()]).toEqual(["staging/backups/new.dump"]);
    expect((await one("SELECT status FROM media_uploads WHERE id = $1", [a.upload.id])).status).toBe("aborted");
  });

  it("deletes raw footage 90 days after first publishing, and nothing else", async () => {
    const acct = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram', 'ig-purge', 'purge') RETURNING id")).id;
    const now = new Date("2026-12-17T12:00:00Z");
    let n = 0;
    const item = async (publishedDaysAgo: number | null) => {
      const c = await content();
      if (publishedDaysAgo !== null) {
        await db.query("INSERT INTO publications (master_content_id, social_account_id, platform, platform_media_id, media_kind, published_at) VALUES ($1, $2, 'instagram', $3, 'reel', $4)",
          [c.mcId, acct, `m-${++n}`, new Date(now.getTime() - publishedDaysAgo * 86400_000)]);
      }
      const add = async (kind: string, key: string) => {
        if (key.startsWith("staging/")) s3.objects.set(key, { body: Buffer.from(key), modified: now });
        const uri = key.startsWith("staging/") ? `s3://b/${key}` : key;
        return (await one("INSERT INTO creative_assets (master_content_id, kind, storage_uri, bytes) VALUES ($1, $2, $3, 10) RETURNING id", [c.mcId, kind, uri])).id as string;
      };
      return {
        ...c,
        raw: await add("raw_footage", `staging/raw/${c.code}/t.mov`),
        drive: await add("raw_footage", "gdrive://abc"),
        final: await add("final_master", `staging/edits/${c.code}/f.mp4`),
      };
    };
    const old = await item(91), recent = await item(10), never = await item(null);

    expect(await purgeRawFootage(pool, client, now)).toEqual({ rawPurged: 1, rawBytesFreed: 10 });
    expect(s3.objects.has(`staging/raw/${old.code}/t.mov`)).toBe(false);
    expect(s3.objects.has(`staging/edits/${old.code}/f.mp4`)).toBe(true);                // finished edit kept
    expect(s3.objects.has(`staging/raw/${recent.code}/t.mov`)).toBe(true);
    expect(s3.objects.has(`staging/raw/${never.code}/t.mov`)).toBe(true);
    const a = await one("SELECT purged_at, purge_reason FROM creative_assets WHERE id = $1", [old.raw]);
    expect(a.purged_at).not.toBeNull();
    expect(a.purge_reason).toMatch(/90 days after publishing/);
    expect((await one("SELECT purged_at FROM creative_assets WHERE id = $1", [old.drive])).purged_at).toBeNull();  // Drive links untouched
    expect((await one("SELECT action, detail FROM audit_log WHERE subject_id = $1 AND action = 'raw_footage_deleted'", [old.mcId])).detail).toMatchObject({ asset_id: old.raw, retention_days: 90 });
    expect(await downloadLink(pool, client, owner, old.raw)).toBeNull();
    expect(await purgeRawFootage(pool, client, now)).toEqual({ rawPurged: 0, rawBytesFreed: 0 });   // once only
  });

  it("rolls 0019 back cleanly and re-applies", async () => {
    const down = await readFile(new URL("../../db/rollback/0019_raw_retention.down.sql", import.meta.url), "utf8");
    await db.query(down);
    expect((await one("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'creative_assets' AND column_name = 'purged_at'")).n).toBe(0);
    expect(await migrate(TEST_DB)).toEqual(["0019_raw_retention"]);
  });
});
