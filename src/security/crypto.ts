import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM envelope for OAuth tokens and API keys stored in Postgres.
 * Layout: [1 byte version][12 byte IV][16 byte tag][ciphertext]. The key id is stored alongside in the row,
 * which allows key rotation without re-encrypting everything at once.
 */
const VERSION = 1;

export function loadKey(b64: string | undefined): Buffer {
  if (!b64) throw new Error("TOKEN_ENCRYPTION_KEY is not set");
  const key = Buffer.from(b64, "base64");
  if (key.length !== 32) throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes (base64)");
  return key;
}

export function encryptSecret(plaintext: string, key: Buffer, aad = ""): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ct]);
}

export function decryptSecret(blob: Buffer, key: Buffer, aad = ""): string {
  if (blob[0] !== VERSION) throw new Error("unknown secret envelope version");
  const iv = blob.subarray(1, 13);
  const tag = blob.subarray(13, 29);
  const ct = blob.subarray(29);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

const SECRET_KEYS = /(token|secret|password|authorization|api[_-]?key|client[_-]?secret|cookie)/i;
const SECRET_VALUES = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI / Anthropic style
  /\bxai-[A-Za-z0-9_-]{16,}/g,
  /\bIG[A-Za-z0-9]{40,}/g, // Instagram user tokens
  /\bEAA[A-Za-z0-9]{40,}/g, // Facebook tokens
  /\bya29\.[A-Za-z0-9._-]{20,}/g, // Google OAuth access tokens
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];

/** Deep-redacts secrets before anything is logged, stored in audit_log or sent to an AI provider. */
export function redact<T>(value: T): T {
  if (typeof value === "string") {
    return SECRET_VALUES.reduce((s, re) => s.replace(re, "[REDACTED]"), value as string) as T;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.test(k) ? "[REDACTED]" : redact(v);
    }
    return out as T;
  }
  return value;
}
