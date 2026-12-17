import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { StorageClient, StorageError, keyFromUri, presign } from "./s3.ts";

/**
 * Footage uploads, straight from the browser to the bucket in parts.
 *
 * start → the server opens a multipart upload and records it (or returns the unfinished one for the same file, to resume);
 * sign  → one presigned PUT link per part, valid for an hour, each one logged;
 * finish → the server lists what the bucket holds, checks every part is there at the expected size, joins them, checks the
 *          joined size, then adds a raw_footage asset and links it to the take, in one transaction with an audit entry.
 * The browser's SHA-256 is recorded as a claim; verifyUploads() reads the file back on the server and confirms or rejects it.
 */

type Db = pg.Pool | pg.PoolClient;

export const PART_SIZE = 64 * 1024 * 1024;
export const MAX_BYTES = 50 * 1024 ** 3;
export const PART_LINK_SECONDS = 3600;
export const DOWNLOAD_LINK_SECONDS = 900;
export const MAX_PARTS_PER_SIGN = 20;

/** Accepted files, by extension. The type the browser reports is ignored; the extension decides. */
export const FILE_TYPES: Record<string, string> = {
  mov: "video/quicktime", mp4: "video/mp4", m4v: "video/x-m4v", m4a: "audio/mp4", wav: "audio/wav",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
};
export const ACCEPT = Object.keys(FILE_TYPES).map((e) => `.${e}`).join(",");

/** What a file is for: footage of one take, or the finished edit of the whole video (what gets published). */
export type Purpose = "take_footage" | "final_edit";
/** Finished edits are published as they are, so only video containers the platforms take. */
export const FINAL_EDIT_TYPES = ["mp4", "mov"];

export class UploadError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export interface UploadRow {
  id: string; master_content_id: string; take_id: string | null; purpose: Purpose; object_key: string; s3_upload_id: string; file_name: string;
  mime_type: string; bytes: string; part_size: string; part_count: number; status: string; asset_id: string | null;
  sha256_claimed: string | null; verify_status: string; created_by: string | null;
}

export function partSizeOf(u: { bytes: string | number; part_size: string | number; part_count: number }, n: number): number {
  const bytes = Number(u.bytes), size = Number(u.part_size);
  return n < u.part_count ? size : bytes - size * (u.part_count - 1);
}

const safeName = (name: string) => name.normalize("NFKD").replace(/[^\w.\-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+/, "").slice(-120) || "file";

async function audit(db: Db, user: string | null, action: string, mcId: string, detail: object) {
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'master_content', $3, $4)",
    [user, action, mcId, JSON.stringify(detail)]);
}

async function inTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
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

/** The take, if footage may still change: editing hasn't started (state at or before raw_footage_uploaded). */
async function openTake(db: Db, code: string, takeId: string, lock = false) {
  const r = (await db.query(
    `SELECT mc.id AS mc_id, mc.master_code, mc.lifecycle_state::text AS state,
            (mc.lifecycle_state IS NULL OR mc.lifecycle_state <= 'raw_footage_uploaded') AS open,
            k.id AS take_id, k.name AS take_name, k.asset_id
       FROM master_contents mc JOIN takes k ON k.master_content_id = mc.id
      WHERE mc.master_code = $1 AND k.id = $2 ${lock ? "FOR UPDATE OF mc, k" : ""}`, [code, takeId])).rows[0];
  if (!r) throw new UploadError("Take not found", 404);
  if (!r.open) throw new UploadError("Editing has started, so this take's footage can't change any more", 409);
  return r as { mc_id: string; master_code: string; take_id: string; take_name: string; asset_id: string | null };
}

interface Target { mc_id: string; master_code: string; take_id: string | null; label: string; asset_id: string | null }

/** The content item, if its finished edit may still be uploaded: tracked and not yet published. */
async function openFinalEdit(db: Db, code: string, lock = false): Promise<Target> {
  const r = (await db.query(
    `SELECT mc.id AS mc_id, mc.master_code,
            (mc.lifecycle_state IS NULL OR mc.lifecycle_state < 'published') AS open,
            (SELECT a.id FROM creative_assets a WHERE a.master_content_id = mc.id AND a.kind = 'final_master' ORDER BY a.version DESC LIMIT 1) AS asset_id
       FROM master_contents mc WHERE mc.master_code = $1 ${lock ? "FOR UPDATE OF mc" : ""}`, [code])).rows[0];
  if (!r) throw new UploadError("Content not found", 404);
  if (!r.open) throw new UploadError("This video is already published, so its edit can't change", 409);
  return { mc_id: r.mc_id, master_code: r.master_code, take_id: null, label: "Final edit", asset_id: r.asset_id };
}

async function openTarget(db: Db, code: string, purpose: Purpose, takeId: string | null, lock = false): Promise<Target> {
  if (purpose === "final_edit") return openFinalEdit(db, code, lock);
  const t = await openTake(db, code, String(takeId ?? ""), lock);
  return { mc_id: t.mc_id, master_code: t.master_code, take_id: t.take_id, label: `Take "${t.take_name}"`, asset_id: t.asset_id };
}

export interface StartInput { code: string; takeId?: string | null; purpose?: Purpose; fileName: string; bytes: number; modifiedMs?: number | null }

/** Opens an upload, or returns the unfinished one for the same file on the same take so it carries on where it stopped. */
export async function startUpload(pool: pg.Pool, s3: StorageClient, userId: string, i: StartInput) {
  const fileName = String(i.fileName ?? "").trim().slice(0, 255);
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  const mime = FILE_TYPES[ext];
  const purpose: Purpose = i.purpose === "final_edit" ? "final_edit" : "take_footage";
  if (purpose === "final_edit" && !FINAL_EDIT_TYPES.includes(ext)) throw new UploadError("A finished edit must be an MP4 or MOV file");
  if (!fileName || !mime) throw new UploadError(`Only ${Object.keys(FILE_TYPES).map((e) => e.toUpperCase()).join(", ")} files can be uploaded`);
  const bytes = Number(i.bytes);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new UploadError("The file is empty");
  if (bytes > MAX_BYTES) throw new UploadError("Files over 50 GB can't be uploaded");
  const modified = Number.isSafeInteger(Number(i.modifiedMs)) ? Number(i.modifiedMs) : null;
  const t = await openTarget(pool, i.code, purpose, i.takeId ?? null);

  const prior = (await pool.query(
    `SELECT * FROM media_uploads WHERE master_content_id = $1 AND purpose = $6 AND take_id IS NOT DISTINCT FROM $7 AND status = 'uploading'
        AND file_name = $2 AND bytes = $3 AND file_modified_ms IS NOT DISTINCT FROM $4 AND created_by = $5 AND created_at > now() - interval '6 days'
      ORDER BY created_at DESC LIMIT 1`, [t.mc_id, fileName, bytes, modified, userId, purpose, t.take_id])).rows[0] as UploadRow | undefined;
  if (prior) {
    const parts = await s3.listParts(prior.object_key, prior.s3_upload_id, true);
    if (parts) {
      const done = parts.filter((p) => p.size === partSizeOf(prior, p.partNumber)).map((p) => p.partNumber);
      return { upload: view(prior), doneParts: done, resumed: true };
    }
    await pool.query("UPDATE media_uploads SET status = 'aborted', aborted_at = now() WHERE id = $1 AND status = 'uploading'", [prior.id]);
  }

  const id = randomUUID();
  const key = `${s3.cfg.prefix}${purpose === "final_edit" ? "edits" : "raw"}/${t.master_code}/${id}/${safeName(fileName)}`;
  const uploadId = await s3.createMultipart(key, mime, true);
  const partCount = Math.max(1, Math.ceil(bytes / PART_SIZE));
  const row = (await pool.query(
    `INSERT INTO media_uploads (id, master_content_id, take_id, purpose, object_key, s3_upload_id, file_name, file_modified_ms, mime_type, bytes, part_size, part_count, created_by)
     VALUES ($1, $2, $3, $13, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [id, t.mc_id, t.take_id, key, uploadId, fileName, modified, mime, bytes, PART_SIZE, partCount, userId, purpose])).rows[0] as UploadRow;
  await audit(pool, userId, purpose === "final_edit" ? "final_edit_upload_started" : "footage_upload_started", t.mc_id,
    { ...(t.take_id ? { take: t.label } : {}), upload_id: id, file: fileName, bytes });
  return { upload: view(row), doneParts: [] as number[], resumed: false };
}

const view = (u: UploadRow) => ({
  id: u.id, fileName: u.file_name, bytes: Number(u.bytes), partSize: Number(u.part_size), partCount: u.part_count, status: u.status,
});

async function ownUpload(db: Db, id: string, userId: string, lock = false): Promise<UploadRow> {
  const u = (await db.query(`SELECT * FROM media_uploads WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`, [id])).rows[0] as UploadRow | undefined;
  if (!u || u.created_by !== userId) throw new UploadError("Upload not found", 404);
  return u;
}

/** One presigned PUT link per requested part (at most 20 at a time), each logged. */
export async function signParts(pool: pg.Pool, s3: StorageClient, userId: string, id: string, partNumbers: number[], now = new Date()) {
  const u = await ownUpload(pool, id, userId);
  if (u.status !== "uploading") throw new UploadError("This upload is already finished or cancelled", 409);
  const nums = [...new Set(partNumbers.map(Number))];
  if (nums.length === 0 || nums.length > MAX_PARTS_PER_SIGN || nums.some((n) => !Number.isInteger(n) || n < 1 || n > u.part_count)) {
    throw new UploadError("Ask for 1 to 20 valid part numbers");
  }
  const expires = new Date(now.getTime() + PART_LINK_SECONDS * 1000);
  const links = nums.map((n) => ({
    partNumber: n, size: partSizeOf(u, n),
    url: presign(s3.cfg, { method: "PUT", key: u.object_key, raw: true, query: { partNumber: String(n), uploadId: u.s3_upload_id }, expiresIn: PART_LINK_SECONDS, now }),
  }));
  await pool.query(
    `INSERT INTO storage_link_grants (user_id, upload_id, action, object_key, part_number, expires_at)
     SELECT $1, $2, 'upload_part', $3, n, $5 FROM unnest($4::int[]) AS n`, [userId, u.id, u.object_key, nums, expires]);
  return { expiresAt: expires.toISOString(), parts: links };
}

/** Joins the parts, checks the size, and links the file to its take. Safe to call again if the first call was cut off. */
export async function completeUpload(pool: pg.Pool, s3: StorageClient, userId: string, id: string, code: string, sha256: string) {
  const claimed = String(sha256 ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(claimed)) throw new UploadError("Missing the file's SHA-256");
  return inTx(pool, async (c) => {
    const u = await ownUpload(c, id, userId, true);
    if (u.status === "completed") return { assetId: u.asset_id!, already: true };
    if (u.status !== "uploading") throw new UploadError("This upload was cancelled", 409);
    const t = await openTarget(c, code, u.purpose, u.take_id, true);
    if (t.mc_id !== u.master_content_id) throw new UploadError("Upload not found", 404);

    const parts = await s3.listParts(u.object_key, u.s3_upload_id, true);
    if (parts) {
      const missing: number[] = [];
      for (let n = 1; n <= u.part_count; n++) {
        const p = parts.find((x) => x.partNumber === n);
        if (!p || p.size !== partSizeOf(u, n)) missing.push(n);
      }
      if (missing.length) throw new UploadError(`${missing.length} part${missing.length === 1 ? " is" : "s are"} missing or incomplete (first: ${missing[0]})`, 409);
      await s3.completeMultipart(u.object_key, u.s3_upload_id, parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })), true);
    }
    // Either just joined, or joined by an earlier call that was cut off before it saved: the stored file must exist at full size.
    const head = await s3.head(u.object_key, true);
    if (!head) throw new UploadError("The bucket no longer has this upload; start it again", 409);
    if (head.size !== Number(u.bytes)) throw new UploadError(`Stored size ${head.size} doesn't match the file (${u.bytes} bytes)`, 409);

    const kind = u.purpose === "final_edit" ? "final_master" : "raw_footage";
    const asset = (await c.query(
      `INSERT INTO creative_assets (master_content_id, kind, version, storage_uri, mime_type, bytes, uploaded_by, notes)
       VALUES ($1, $7::asset_kind, (SELECT coalesce(max(version), 0) + 1 FROM creative_assets WHERE master_content_id = $1 AND kind = $7::asset_kind),
               $2, $3, $4, $5, $6) RETURNING id, version`,
      [u.master_content_id, `s3://${s3.cfg.bucket}/${u.object_key}`, u.mime_type, u.bytes, userId,
        `${t.label}, uploaded (${u.file_name}); SHA-256 not checked yet`, kind])).rows[0];
    if (u.take_id) await c.query("UPDATE takes SET asset_id = $2 WHERE id = $1", [u.take_id, asset.id]);
    await c.query(`UPDATE media_uploads SET status = 'completed', completed_at = now(), asset_id = $2, sha256_claimed = $3 WHERE id = $1`, [u.id, asset.id, claimed]);
    const action = u.purpose === "final_edit" ? "final_edit_uploaded" : t.asset_id ? "take_footage_replaced" : "take_footage_uploaded";
    await audit(c, userId, action, u.master_content_id,
      { ...(u.take_id ? { take: t.label } : {}), upload_id: u.id, asset_id: asset.id, version: asset.version, file: u.file_name, bytes: Number(u.bytes), sha256_claimed: claimed, previous_asset_id: t.asset_id });
    return { assetId: asset.id as string, already: false };
  });
}

/** Cancels an unfinished upload and frees its parts in the bucket. */
export async function abortUpload(pool: pg.Pool, s3: StorageClient, userId: string, id: string) {
  const u = await ownUpload(pool, id, userId);
  if (u.status !== "uploading") return;
  await s3.abortMultipart(u.object_key, u.s3_upload_id, true).catch((e) => { if (!(e instanceof StorageError && e.status === 404)) throw e; });
  await pool.query("UPDATE media_uploads SET status = 'aborted', aborted_at = now() WHERE id = $1 AND status = 'uploading'", [u.id]);
  await audit(pool, userId, "footage_upload_cancelled", u.master_content_id, { upload_id: u.id, file: u.file_name });
}

/** A 15-minute download link for a stored file of this bucket, logged. Null for files kept elsewhere (Drive). */
export async function downloadLink(pool: pg.Pool, s3: StorageClient, userId: string, assetId: string, now = new Date()) {
  const a = (await pool.query(
    `SELECT a.id, a.storage_uri, a.master_content_id, a.purged_at, coalesce(u.file_name, 'footage') AS file_name
       FROM creative_assets a LEFT JOIN media_uploads u ON u.asset_id = a.id WHERE a.id = $1`, [assetId])).rows[0];
  const key = a && !a.purged_at ? keyFromUri(s3.cfg, a.storage_uri) : null;
  if (!a || !key) return null;
  const name = String(a.file_name).replace(/["\\\r\n]/g, "");
  const url = presign(s3.cfg, {
    method: "GET", key, raw: true, expiresIn: DOWNLOAD_LINK_SECONDS, now,
    query: { "response-content-disposition": `attachment; filename="${name}"` },
  });
  await pool.query(`INSERT INTO storage_link_grants (user_id, asset_id, action, object_key, expires_at) VALUES ($1, $2, 'download', $3, $4)`,
    [userId, a.id, key, new Date(now.getTime() + DOWNLOAD_LINK_SECONDS * 1000)]);
  return url;
}

/**
 * Reads finished uploads back from the bucket and hashes them. A match sets the asset's sha256 (the file is then "checked");
 * a mismatch or a missing file unlinks the take, so nothing downstream works from a file that isn't the one recorded.
 * Up to `maxBytes` per run, oldest first.
 */
export async function verifyUploads(pool: pg.Pool, s3: StorageClient, o: { maxBytes?: number; limit?: number } = {}) {
  const rows = (await pool.query(
    `SELECT * FROM media_uploads WHERE status = 'completed' AND verify_status = 'pending' AND verify_attempts < 10
      ORDER BY completed_at LIMIT $1`, [o.limit ?? 20])).rows as Array<UploadRow & { verify_attempts: number }>;
  const out = { verified: 0, mismatched: 0, missing: 0, failed: 0 };
  let budget = o.maxBytes ?? 20 * 1024 ** 3;
  for (const u of rows) {
    if (Number(u.bytes) > budget && out.verified + out.mismatched + out.missing + out.failed > 0) break;
    budget -= Number(u.bytes);
    let hash: string | null = null;
    let missing = false;
    try {
      const res = await s3.get(u.object_key, true);
      if (!res?.body) missing = true;
      else {
        const h = createHash("sha256");
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          h.update(value);
        }
        hash = h.digest("hex");
      }
    } catch (e) {
      out.failed++;
      await pool.query("UPDATE media_uploads SET verify_attempts = verify_attempts + 1, verify_error = $2 WHERE id = $1", [u.id, (e as Error).message.slice(0, 500)]);
      continue;
    }
    if (hash === u.sha256_claimed) {
      await inTx(pool, async (c) => {
        await c.query("UPDATE creative_assets SET sha256 = $2 WHERE id = $1", [u.asset_id, hash]);
        await c.query("UPDATE media_uploads SET verify_status = 'verified', verified_at = now(), verify_error = NULL WHERE id = $1", [u.id]);
      });
      out.verified++;
      continue;
    }
    missing ? out.missing++ : out.mismatched++;
    await inTx(pool, async (c) => {
      await c.query("UPDATE media_uploads SET verify_status = $2, verified_at = now(), verify_error = $3 WHERE id = $1",
        [u.id, missing ? "missing" : "mismatch", missing ? "File not in the bucket" : `Stored file hashes to ${hash}`]);
      const unlinked = u.take_id ? (await c.query("UPDATE takes SET asset_id = NULL WHERE id = $1 AND asset_id = $2 RETURNING name", [u.take_id, u.asset_id])).rows[0] : null;
      await audit(c, null, u.purpose === "final_edit" ? "final_edit_rejected" : "take_footage_rejected", u.master_content_id,
        { upload_id: u.id, asset_id: u.asset_id, file: u.file_name, reason: missing ? "missing" : "sha256_mismatch", sha256_claimed: u.sha256_claimed, sha256_stored: hash, take_unlinked: !!unlinked });
    });
  }
  return out;
}

export const RAW_RETENTION_DAYS = 90;

/**
 * Deletes raw footage files from the bucket once their video was first published more than `days` ago (owner's choice:
 * 90 days). Only raw takes stored in this bucket; finished edits, renders and Drive links are never touched. The asset
 * row stays, marked purged, and each deletion is in the audit log. "Published" = the earliest of the item's linked
 * platform posts and its move to the published state.
 */
export async function purgeRawFootage(pool: pg.Pool, s3: StorageClient, now = new Date(), o: { days?: number; limit?: number } = {}) {
  const days = o.days ?? RAW_RETENTION_DAYS;
  const cutoff = new Date(now.getTime() - days * 86400_000);
  const rows = (await pool.query(
    `SELECT a.id, a.storage_uri, a.bytes, mc.id AS mc_id, mc.master_code, f.first_at
       FROM creative_assets a
       JOIN master_contents mc ON mc.id = a.master_content_id
       CROSS JOIN LATERAL (SELECT least(
              (SELECT min(p.published_at) FROM publications p WHERE p.master_content_id = mc.id),
              (SELECT min(t.created_at) FROM content_transitions t WHERE t.master_content_id = mc.id AND t.to_state = 'published')) AS first_at) f
      WHERE a.kind = 'raw_footage' AND a.purged_at IS NULL AND a.storage_uri LIKE $1 AND f.first_at < $2
      ORDER BY f.first_at LIMIT $3`, [`s3://${s3.cfg.bucket}/%`, cutoff, o.limit ?? 500])).rows;
  let purged = 0, bytes = 0;
  for (const r of rows) {
    const key = keyFromUri(s3.cfg, r.storage_uri);
    if (!key) continue;
    await s3.deleteObject(key, true).catch((e) => { if (!(e instanceof StorageError && e.status === 404)) throw e; });
    const reason = `Raw footage deleted ${days} days after publishing (first published ${new Date(r.first_at).toISOString().slice(0, 10)})`;
    const done = await pool.query("UPDATE creative_assets SET purged_at = $2, purge_reason = $3 WHERE id = $1 AND purged_at IS NULL", [r.id, now, reason]);
    if (done.rowCount) {
      await audit(pool, null, "raw_footage_deleted", r.mc_id, { asset_id: r.id, key, bytes: Number(r.bytes ?? 0), first_published_at: r.first_at, retention_days: days });
      purged++; bytes += Number(r.bytes ?? 0);
    }
  }
  return { rawPurged: purged, rawBytesFreed: bytes };
}

/**
 * Housekeeping the bucket rules would otherwise do (the upload key can't set bucket rules): cancel uploads left unfinished
 * for 7 days, delete database backup copies older than 30 days, and delete raw footage 90 days after publishing.
 */
export async function storageHousekeeping(pool: pg.Pool, s3: StorageClient, now = new Date()) {
  const cutoff = new Date(now.getTime() - 7 * 86400_000);
  let aborted = 0;
  const stale = (await pool.query("SELECT id, object_key, s3_upload_id, master_content_id FROM media_uploads WHERE status = 'uploading' AND created_at < $1", [cutoff])).rows;
  for (const u of stale) {
    await s3.abortMultipart(u.object_key, u.s3_upload_id, true).catch((e) => { if (!(e instanceof StorageError && e.status === 404)) throw e; });
    await pool.query("UPDATE media_uploads SET status = 'aborted', aborted_at = now() WHERE id = $1 AND status = 'uploading'", [u.id]);
    aborted++;
  }
  // Unfinished uploads the database doesn't know about (e.g. a crash between opening one and saving it).
  for (const prefix of ["raw/", "edits/"]) {
    for (const m of await s3.listMultipartUploads(prefix)) {
      if (m.initiated < cutoff) { await s3.abortMultipart(m.key, m.uploadId, true).catch(() => {}); aborted++; }
    }
  }
  let backupsDeleted = 0;
  const backupCutoff = new Date(now.getTime() - 30 * 86400_000);
  for (const o of await s3.listObjects("backups/")) {
    if (o.lastModified < backupCutoff) { await s3.deleteObject(o.key, true); backupsDeleted++; }
  }
  const raw = await purgeRawFootage(pool, s3, now);
  return { aborted, backupsDeleted, ...raw };
}
