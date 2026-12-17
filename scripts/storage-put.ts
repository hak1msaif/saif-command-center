/**
 * Copies stdin to the footage bucket under the given key, in 64 MB parts (memory stays flat for any size). Used by the nightly
 * backup to keep an off-site copy of the database dump: `... exec -T worker npx tsx scripts/storage-put.ts backups/x.dump < x.dump`.
 * Only keys under backups/ are accepted. Prints the stored size; exits 0 without copying when storage isn't set up.
 */
import { StorageClient, storageFromEnv } from "../src/storage/s3.ts";

const key = process.argv[2] ?? "";
if (!/^backups\/[\w.\-]+$/.test(key)) { console.error("usage: storage-put.ts backups/<file>"); process.exit(2); }
const cfg = storageFromEnv();
if (!cfg) { console.log("Storage isn't set up (SPACES_KEY missing); no off-site copy made."); process.exit(0); }
const s3 = new StorageClient(cfg);
const PART = 64 * 1024 * 1024;

const uploadId = await s3.createMultipart(key, "application/octet-stream");
const parts: Array<{ partNumber: number; etag: string }> = [];
let buf: Buffer[] = [], len = 0, total = 0;
const flush = async () => {
  if (!len) return;
  const body = Buffer.concat(buf, len);
  buf = []; len = 0;
  const n = parts.length + 1;
  parts.push({ partNumber: n, etag: await s3.uploadPart(key, uploadId, n, body) });
  total += body.length;
};
try {
  for await (const chunk of process.stdin) {
    buf.push(chunk as Buffer); len += (chunk as Buffer).length;
    if (len >= PART) await flush();
  }
  await flush();
  if (!parts.length) throw new Error("Nothing on stdin");
  await s3.completeMultipart(key, uploadId, parts);
  const head = await s3.head(key);
  if (head?.size !== total) throw new Error(`Stored size ${head?.size} differs from ${total}`);
  console.log(`Off-site copy stored: s3://${cfg.bucket}/${cfg.prefix}${key} (${total} bytes, ${parts.length} part${parts.length === 1 ? "" : "s"}); kept 30 days.`);
} catch (e) {
  await s3.abortMultipart(key, uploadId).catch(() => {});
  console.error(`Off-site copy failed: ${(e as Error).message}`);
  process.exit(1);
}
