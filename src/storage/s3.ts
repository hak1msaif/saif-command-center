import { createHash, createHmac } from "node:crypto";

/**
 * Minimal S3 client for DigitalOcean Spaces (AWS Signature Version 4), written on node:crypto so the app needs no SDK.
 * It does only what footage uploads and backups need: presigned part uploads and downloads for browsers, and header-signed
 * calls from the server (start, list, finish or abort a multipart upload, HEAD, PUT, GET, bucket settings).
 *
 * The key stays on the server. Browsers only ever get one presigned URL per part or file, each valid for a short time.
 */

export interface StorageConfig {
  accessKey: string;
  secretKey: string;
  bucket: string;
  region: string;
  /** https://nyc3.digitaloceanspaces.com, or a local S3 stand-in for tests. Never the CDN endpoint (it caps uploads). */
  endpoint: string;
  /** Path-style URLs (endpoint/bucket/key) for local stand-ins; Spaces uses virtual-host style (bucket.endpoint/key). */
  pathStyle: boolean;
  /** Prepended to every object key, e.g. "staging/", so a test copy never touches production files. */
  prefix: string;
}

/** Storage settings from the environment, or null when storage isn't set up (uploads then stay switched off). */
export function storageFromEnv(env: NodeJS.ProcessEnv = process.env): StorageConfig | null {
  if (!env.SPACES_KEY || !env.SPACES_SECRET) return null;
  const region = env.SPACES_REGION || "nyc3";
  let prefix = (env.SPACES_PREFIX ?? "").trim().replace(/^\/+/, "");
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  return {
    accessKey: env.SPACES_KEY,
    secretKey: env.SPACES_SECRET,
    bucket: env.SPACES_BUCKET || "saif-media",
    region,
    endpoint: (env.SPACES_ENDPOINT || `https://${region}.digitaloceanspaces.com`).replace(/\/+$/, ""),
    pathStyle: env.SPACES_PATH_STYLE === "1",
    prefix,
  };
}

const sha256hex = (d: string | Buffer | Uint8Array) => createHash("sha256").update(d).digest("hex");
const hmac = (k: Buffer | string, d: string) => createHmac("sha256", k).update(d).digest();
export const EMPTY_SHA256 = sha256hex("");

/** RFC 3986 encoding as SigV4 wants it: only A-Z a-z 0-9 - _ . ~ stay as they are. */
export function uriEncode(s: string, keepSlash = false): string {
  let out = "";
  for (const ch of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(ch);
    if (/[A-Za-z0-9\-_.~]/.test(c) || (keepSlash && c === "/")) out += c;
    else out += "%" + ch.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

function signingKey(secret: string, date: string, region: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), "s3"), "aws4_request");
}

function canonicalQuery(q: Record<string, string>): string {
  return Object.keys(q).map((k) => [uriEncode(k), uriEncode(q[k]!)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`).join("&");
}

/** Host and path for an object (or the bucket itself when key is ""). The key gets the configured prefix. */
function target(cfg: StorageConfig, key: string, raw = false): { url: URL; host: string; path: string } {
  const full = raw ? key : key === "" ? "" : cfg.prefix + key;
  const base = new URL(cfg.endpoint);
  const host = cfg.pathStyle ? base.host : `${cfg.bucket}.${base.host}`;
  const path = cfg.pathStyle ? `/${cfg.bucket}/${uriEncode(full, true)}` : `/${uriEncode(full, true)}`;
  return { url: new URL(`${base.protocol}//${host}${path}`), host, path };
}

/** The full object key as stored in the bucket (with the prefix), for s3:// URIs. */
export const fullKey = (cfg: StorageConfig, key: string) => cfg.prefix + key;
export const s3Uri = (cfg: StorageConfig, key: string) => `s3://${cfg.bucket}/${fullKey(cfg, key)}`;

/** Bucket key (without the bucket) from an s3:// URI of this bucket, or null when the URI points elsewhere. */
export function keyFromUri(cfg: StorageConfig, uri: string): string | null {
  const p = `s3://${cfg.bucket}/`;
  return uri.startsWith(p) ? uri.slice(p.length) : null;
}

/**
 * A presigned URL (query-string auth). Only the host header is signed and the payload is UNSIGNED-PAYLOAD, so a browser can
 * PUT or GET with no extra headers. `raw` = key already includes the prefix (as stored in an s3:// URI).
 */
export function presign(cfg: StorageConfig, o: { method: "GET" | "PUT" | "HEAD"; key: string; query?: Record<string, string>; expiresIn: number; now?: Date; raw?: boolean }): string {
  const now = o.now ?? new Date();
  const t = target(cfg, o.key, o.raw);
  const date = amzDate(now);
  const day = date.slice(0, 8);
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const q: Record<string, string> = {
    ...(o.query ?? {}),
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${cfg.accessKey}/${scope}`,
    "X-Amz-Date": date,
    "X-Amz-Expires": String(Math.max(1, Math.min(604800, Math.floor(o.expiresIn)))),
    "X-Amz-SignedHeaders": "host",
  };
  const cq = canonicalQuery(q);
  const canonical = [o.method, t.path, cq, `host:${t.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256hex(canonical)].join("\n");
  const sig = createHmac("sha256", signingKey(cfg.secretKey, day, cfg.region)).update(toSign).digest("hex");
  return `${t.url.protocol}//${t.host}${t.path}?${cq}&X-Amz-Signature=${sig}`;
}

export class StorageError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) { super(message); }
}

export interface SignedRequest {
  method: string;
  key: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: Buffer | string;
  /** For streamed bodies whose hash isn't known: sends UNSIGNED-PAYLOAD (allowed over https). */
  unsignedPayload?: boolean;
  raw?: boolean;
  now?: Date;
}

/** Authorization headers for a server-side request (header auth). Returned separately so tests can check them. */
export function signHeaders(cfg: StorageConfig, r: SignedRequest): { url: string; headers: Record<string, string> } {
  const now = r.now ?? new Date();
  const t = target(cfg, r.key, r.raw);
  const date = amzDate(now);
  const day = date.slice(0, 8);
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const payloadHash = r.unsignedPayload ? "UNSIGNED-PAYLOAD" : sha256hex(r.body ?? "");
  const headers: Record<string, string> = { ...(r.headers ?? {}), host: t.host, "x-amz-content-sha256": payloadHash, "x-amz-date": date };
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  const cq = canonicalQuery(r.query ?? {});
  const canonical = [r.method, t.path, cq, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256hex(canonical)].join("\n");
  const sig = createHmac("sha256", signingKey(cfg.secretKey, day, cfg.region)).update(toSign).digest("hex");
  const out: Record<string, string> = {};
  for (const n of names) if (n !== "host") out[n] = lower[n]!;
  out.authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}`;
  return { url: `${t.url.protocol}//${t.host}${t.path}${cq ? `?${cq}` : ""}`, headers: out };
}

const xmlTag = (xml: string, tag: string) => xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? null;
const xmlAll = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]!);
const xmlUnescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export class StorageClient {
  constructor(readonly cfg: StorageConfig, private readonly fetchImpl: typeof fetch = fetch) {}

  async send(r: SignedRequest & { stream?: ReadableStream<Uint8Array> | NodeJS.ReadableStream; contentLength?: number }): Promise<Response> {
    const { url, headers } = signHeaders(this.cfg, r);
    if (r.contentLength !== undefined) headers["content-length"] = String(r.contentLength);
    const init: RequestInit & { duplex?: string } = { method: r.method, headers, body: (r.stream ?? r.body) as BodyInit | undefined };
    if (r.stream) init.duplex = "half";
    const res = await this.fetchImpl(url, init);
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new StorageError(`Storage ${r.method} failed (${res.status}): ${xmlTag(text, "Message") ?? xmlTag(text, "Code") ?? text.slice(0, 200)}`, res.status, xmlTag(text, "Code"));
    }
    return res;
  }

  async createMultipart(key: string, contentType: string, raw = false): Promise<string> {
    const res = await this.send({ method: "POST", key, raw, query: { uploads: "" }, headers: { "content-type": contentType } });
    const id = xmlTag(await res.text(), "UploadId");
    if (!id) throw new StorageError("Storage didn't return an upload id", res.status, null);
    return xmlUnescape(id);
  }

  /** Parts already stored for an unfinished upload, in order; null when the upload no longer exists (finished or aborted). */
  async listParts(key: string, uploadId: string, raw = false): Promise<Array<{ partNumber: number; etag: string; size: number }> | null> {
    const parts: Array<{ partNumber: number; etag: string; size: number }> = [];
    let marker = "0";
    for (let page = 0; page < 20; page++) {
      const res = await this.send({ method: "GET", key, raw, query: { uploadId, "max-parts": "1000", "part-number-marker": marker } });
      if (res.status === 404) return null;
      const xml = await res.text();
      for (const p of xmlAll(xml, "Part")) {
        parts.push({ partNumber: Number(xmlTag(p, "PartNumber")), etag: xmlUnescape(xmlTag(p, "ETag") ?? ""), size: Number(xmlTag(p, "Size")) });
      }
      if (xmlTag(xml, "IsTruncated") !== "true") break;
      marker = xmlTag(xml, "NextPartNumberMarker") ?? String(parts.at(-1)?.partNumber ?? 0);
    }
    return parts.sort((a, b) => a.partNumber - b.partNumber);
  }

  async completeMultipart(key: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>, raw = false): Promise<string> {
    const body = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
    const res = await this.send({ method: "POST", key, raw, query: { uploadId }, body, headers: { "content-type": "application/xml" } });
    const xml = await res.text();
    // S3 can answer 200 with an error body when the join fails part-way.
    if (res.status === 404 || /<Error>/.test(xml)) throw new StorageError(`Storage couldn't join the parts: ${xmlTag(xml, "Message") ?? xmlTag(xml, "Code") ?? res.status}`, res.status, xmlTag(xml, "Code"));
    return xmlUnescape(xmlTag(xml, "ETag") ?? "");
  }

  async abortMultipart(key: string, uploadId: string, raw = false): Promise<void> {
    await this.send({ method: "DELETE", key, raw, query: { uploadId } });
  }

  async head(key: string, raw = false): Promise<{ size: number; contentType: string | null; etag: string | null } | null> {
    const res = await this.send({ method: "HEAD", key, raw });
    if (res.status === 404) return null;
    return { size: Number(res.headers.get("content-length") ?? 0), contentType: res.headers.get("content-type"), etag: res.headers.get("etag") };
  }

  /** One part of a multipart upload sent from the server (body hashed and signed). Returns the part's ETag. */
  async uploadPart(key: string, uploadId: string, partNumber: number, body: Buffer): Promise<string> {
    const res = await this.send({ method: "PUT", key, query: { partNumber: String(partNumber), uploadId }, body });
    if (res.status === 404) throw new StorageError("Upload no longer exists", 404, "NoSuchUpload");
    return res.headers.get("etag") ?? "";
  }

  /** Server-side single PUT (backups, small files). Body is hashed and signed. */
  async put(key: string, body: Buffer, contentType = "application/octet-stream"): Promise<void> {
    await this.send({ method: "PUT", key, body, headers: { "content-type": contentType } });
  }

  /** Streamed download for checks run on the server. */
  async get(key: string, raw = false): Promise<Response | null> {
    const res = await this.send({ method: "GET", key, raw });
    return res.status === 404 ? null : res;
  }

  /** Bytes [start, end] (inclusive) of a stored file, for sending a video to a platform in chunks. */
  async getRange(key: string, start: number, end: number, raw = false): Promise<Uint8Array> {
    const res = await this.send({ method: "GET", key, raw, headers: { range: `bytes=${start}-${end}` } });
    if (res.status === 404) throw new StorageError("File not in the bucket", 404, "NoSuchKey");
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length !== end - start + 1) throw new StorageError(`Expected ${end - start + 1} bytes, got ${buf.length}`, res.status, null);
    return buf;
  }

  async deleteObject(key: string, raw = false): Promise<void> {
    await this.send({ method: "DELETE", key, raw });
  }

  /** Objects under a prefix (full keys, with sizes and dates), for retention clean-up. */
  async listObjects(prefix: string, raw = false): Promise<Array<{ key: string; size: number; lastModified: Date }>> {
    const out: Array<{ key: string; size: number; lastModified: Date }> = [];
    let token: string | null = null;
    for (let page = 0; page < 50; page++) {
      const query: Record<string, string> = { "list-type": "2", prefix: raw ? prefix : this.cfg.prefix + prefix, "max-keys": "1000" };
      if (token) query["continuation-token"] = token;
      const res = await this.send({ method: "GET", key: "", raw: true, query });
      const xml = await res.text();
      for (const c of xmlAll(xml, "Contents")) {
        out.push({ key: xmlUnescape(xmlTag(c, "Key") ?? ""), size: Number(xmlTag(c, "Size")), lastModified: new Date(xmlTag(c, "LastModified") ?? 0) });
      }
      token = xmlTag(xml, "IsTruncated") === "true" ? xmlUnescape(xmlTag(xml, "NextContinuationToken") ?? "") : null;
      if (!token) break;
    }
    return out;
  }

  /** Unfinished multipart uploads under a prefix (full keys). */
  async listMultipartUploads(prefix: string): Promise<Array<{ key: string; uploadId: string; initiated: Date }>> {
    const res = await this.send({ method: "GET", key: "", raw: true, query: { uploads: "", prefix: this.cfg.prefix + prefix, "max-uploads": "1000" } });
    const xml = await res.text();
    return xmlAll(xml, "Upload").map((u) => ({ key: xmlUnescape(xmlTag(u, "Key") ?? ""), uploadId: xmlUnescape(xmlTag(u, "UploadId") ?? ""), initiated: new Date(xmlTag(u, "Initiated") ?? 0) }));
  }

  /** Bucket-level settings (CORS, lifecycle, versioning). These need Content-MD5. */
  async putBucketConfig(sub: "cors" | "lifecycle" | "versioning", xml: string): Promise<void> {
    const md5 = createHash("md5").update(xml).digest("base64");
    await this.send({ method: "PUT", key: "", raw: true, query: { [sub]: "" }, body: xml, headers: { "content-md5": md5, "content-type": "application/xml" } });
  }

  async getBucketConfig(sub: "cors" | "lifecycle" | "versioning"): Promise<string | null> {
    const res = await this.send({ method: "GET", key: "", raw: true, query: { [sub]: "" } });
    return res.status === 404 ? null : res.text();
  }
}
