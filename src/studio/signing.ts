import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * Request signing for the SAIF Studio contract v1.0 (both directions):
 *   X-Saif-Timestamp: Unix seconds; rejected when more than 300 s old or ahead.
 *   X-Saif-Signature: "v1=" + hex HMAC-SHA256 over "{timestamp}.{raw body}", keyed with the shared secret.
 *   X-Saif-Delivery-Id: a UUID per request (the receiver ignores repeats).
 * There is one secret per direction; during a rotation the receiver accepts the old and the new one.
 */
export const MAX_SKEW_SECONDS = 300;

export function signature(secret: string, timestamp: string, rawBody: string): string {
  return "v1=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export function signedHeaders(secret: string, rawBody: string, now = new Date(), deliveryId: string = randomUUID()): Record<string, string> {
  const ts = String(Math.floor(now.getTime() / 1000));
  return {
    "Content-Type": "application/json",
    "X-Saif-Timestamp": ts,
    "X-Saif-Signature": signature(secret, ts, rawBody),
    "X-Saif-Delivery-Id": deliveryId,
  };
}

export type VerifyResult = { ok: true; deliveryId: string } | { ok: false; status: 400 | 401; reason: string };

type HeaderGet = { get(name: string): string | null };

/** Checks timestamp window and signature against any of the accepted secrets (current, then previous during rotation). */
export function verifySigned(headers: HeaderGet, rawBody: string, secrets: Array<string | undefined>, now = new Date()): VerifyResult {
  const keys = secrets.filter((s): s is string => !!s && s.length >= 16);
  if (!keys.length) return { ok: false, status: 401, reason: "receiver has no secret configured" };
  const ts = headers.get("x-saif-timestamp") ?? "";
  const sig = headers.get("x-saif-signature") ?? "";
  const deliveryId = headers.get("x-saif-delivery-id") ?? "";
  if (!/^\d{9,11}$/.test(ts)) return { ok: false, status: 400, reason: "missing or bad X-Saif-Timestamp" };
  if (!/^v1=[0-9a-f]{64}$/.test(sig)) return { ok: false, status: 400, reason: "missing or bad X-Saif-Signature" };
  if (!/^[A-Za-z0-9-]{8,100}$/.test(deliveryId)) return { ok: false, status: 400, reason: "missing or bad X-Saif-Delivery-Id" };
  if (Math.abs(now.getTime() / 1000 - Number(ts)) > MAX_SKEW_SECONDS) return { ok: false, status: 401, reason: "timestamp outside the 300 s window" };
  const got = Buffer.from(sig);
  for (const k of keys) {
    const want = Buffer.from(signature(k, ts, rawBody));
    if (want.length === got.length && timingSafeEqual(want, got)) return { ok: true, deliveryId };
  }
  return { ok: false, status: 401, reason: "signature does not match" };
}
