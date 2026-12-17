/**
 * Checks the footage bucket with the real key, then applies its settings. Needs SPACES_KEY and SPACES_SECRET.
 *
 * 1. Round trip: a small file is written, read back with a presigned link and deleted; then a two-part upload is done the way a
 *    phone does it (presigned part links, no key in the browser), listed, joined, read back and deleted. Everything lives
 *    under checks/ and is removed again.
 * 2. Settings (with --apply): CORS so app.closingsaif.com and staging may send parts straight to the bucket; a lifecycle that
 *    clears unfinished uploads after 7 days and nightly database copies after 30 days; versioning, only when the bucket also
 *    accepts the rule that clears replaced versions after 30 days (so deleted footage doesn't stay billed for ever).
 * Every step reports ok or the bucket's own error; a refused setting leaves the bucket as it was.
 */
import { randomBytes, createHash } from "node:crypto";
import { StorageClient, presign, storageFromEnv } from "../src/storage/s3.ts";

const cfg = storageFromEnv();
if (!cfg) { console.error("SPACES_KEY / SPACES_SECRET are not set"); process.exit(1); }
const s3 = new StorageClient({ ...cfg, prefix: "" });
const apply = process.argv.includes("--apply");
const results: Array<{ step: string; ok: boolean; detail?: string }> = [];

async function step(name: string, fn: () => Promise<string | void>): Promise<boolean> {
  try {
    const detail = await fn();
    results.push({ step: name, ok: true, ...(detail ? { detail } : {}) });
    return true;
  } catch (e) {
    results.push({ step: name, ok: false, detail: (e as Error).message.slice(0, 300) });
    return false;
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const small = `checks/${stamp}-small.txt`;
const big = `checks/${stamp}-multipart.bin`;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

await step("write a small file", async () => { await s3.put(small, Buffer.from("saif storage check\n"), "text/plain"); });
await step("read it back with a presigned link", async () => {
  const res = await fetch(presign(s3.cfg, { method: "GET", key: small, expiresIn: 300 }));
  const text = await res.text();
  if (!res.ok || text !== "saif storage check\n") throw new Error(`got ${res.status}: ${text.slice(0, 80)}`);
});
await step("delete it", async () => { await s3.deleteObject(small); });

// Two parts: S3 wants every part but the last to be at least 5 MiB.
const partA = randomBytes(5 * 1024 * 1024), partB = randomBytes(1024 * 1024);
let uploadId = "";
const ok = await step("start a multipart upload", async () => { uploadId = await s3.createMultipart(big, "application/octet-stream"); });
if (ok) {
  await step("send two parts with presigned links (no key, like a phone)", async () => {
    for (const [n, body] of [[1, partA], [2, partB]] as const) {
      const url = presign(s3.cfg, { method: "PUT", key: big, query: { partNumber: String(n), uploadId }, expiresIn: 3600 });
      const res = await fetch(url, { method: "PUT", body });
      if (!res.ok) throw new Error(`part ${n}: ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
  });
  let parts: Array<{ partNumber: number; etag: string; size: number }> = [];
  await step("list the stored parts", async () => {
    parts = await s3.listParts(big, uploadId);
    if (parts.length !== 2 || parts[0]!.size !== partA.length) throw new Error(`listed ${JSON.stringify(parts)}`);
    return `${parts.length} parts`;
  });
  await step("join them", async () => { await s3.completeMultipart(big, uploadId, parts); });
  await step("read the joined file back and compare SHA-256", async () => {
    const res = await s3.get(big);
    const got = Buffer.from(await res!.arrayBuffer());
    if (sha(got) !== sha(Buffer.concat([partA, partB]))) throw new Error(`hash differs (${got.length} bytes)`);
    return `${got.length} bytes match`;
  });
  await step("delete it", async () => { await s3.deleteObject(big); });
}

if (apply) {
  const cors = `<CORSConfiguration>${["https://app.closingsaif.com", "https://staging.closingsaif.com"].map((o) =>
    `<CORSRule><AllowedOrigin>${o}</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3000</MaxAgeSeconds></CORSRule>`).join("")}</CORSConfiguration>`;
  await step("CORS: app and staging may upload parts directly", async () => { await s3.putBucketConfig("cors", cors); });

  const rules = (noncurrent: boolean) => `<LifecycleConfiguration>` +
    `<Rule><ID>abort-unfinished-uploads</ID><Prefix></Prefix><Status>Enabled</Status><AbortIncompleteMultipartUpload><DaysAfterInitiation>7</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule>` +
    `<Rule><ID>database-backups-30-days</ID><Prefix>backups/</Prefix><Status>Enabled</Status><Expiration><Days>30</Days></Expiration></Rule>` +
    (noncurrent ? `<Rule><ID>replaced-versions-30-days</ID><Prefix></Prefix><Status>Enabled</Status><NoncurrentVersionExpiration><NoncurrentDays>30</NoncurrentDays></NoncurrentVersionExpiration></Rule>` : "") +
    `</LifecycleConfiguration>`;
  const withNoncurrent = await step("lifecycle: unfinished uploads 7 days, backups 30 days, replaced versions 30 days", async () => { await s3.putBucketConfig("lifecycle", rules(true)); });
  if (withNoncurrent) {
    await step("versioning on", async () => { await s3.putBucketConfig("versioning", `<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>`); });
  } else {
    await step("lifecycle without the replaced-versions rule (versioning left off)", async () => { await s3.putBucketConfig("lifecycle", rules(false)); });
  }
  await step("read settings back", async () => {
    const [c, l, v] = await Promise.all([s3.getBucketConfig("cors"), s3.getBucketConfig("lifecycle"), s3.getBucketConfig("versioning")]);
    return `cors ${c ? "set" : "none"}; lifecycle rules ${(l?.match(/<Rule>/g) ?? []).length}; versioning ${v?.match(/<Status>(\w+)<\/Status>/)?.[1] ?? "off"}`;
  });
}

console.log(JSON.stringify({ bucket: cfg.bucket, region: cfg.region, endpoint: cfg.endpoint, results }, null, 2));
if (results.some((r) => !r.ok)) process.exit(1);
