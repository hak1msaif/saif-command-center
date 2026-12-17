/**
 * Web Push without a third-party SDK: message encryption per RFC 8291 (aes128gcm, RFC 8188) and VAPID per RFC 8292,
 * on node:crypto only. Tested against the RFC 8291 Appendix A vector.
 *
 * Only push services of the big browsers are contacted, so a stored subscription can't make the worker call an
 * arbitrary host.
 */
import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";

export const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
export const unb64u = (s: string) => Buffer.from(s, "base64url");

/** Push services of Chrome/Edge/Android (FCM), Firefox, Safari/iOS and Windows. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
export function allowedEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.port && PUSH_HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
}

export interface Subscription { endpoint: string; p256dh: string; auth: string }
export interface VapidKeys { publicKey: string; privateKey: string }   // base64url: 65-byte uncompressed point, 32-byte scalar

/** New VAPID key pair (P-256). The private key stays on the server. */
export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" }) as { d: string };
  const pub = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(pub.x), unb64u(pub.y)])), privateKey: jwk.d };
}

function privateKeyObject(keys: VapidKeys): KeyObject {
  const pub = unb64u(keys.publicKey);
  return createPrivateKey({ key: { kty: "EC", crv: "P-256", d: keys.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: "jwk" });
}

/** RFC 8291 encryption. asPrivate/salt are only passed by the test vector; normally they are fresh per message. */
export function encryptPayload(sub: Pick<Subscription, "p256dh" | "auth">, plaintext: Buffer, opts: { asPrivate?: Buffer; salt?: Buffer } = {}): Buffer {
  const uaPublic = unb64u(sub.p256dh);
  const authSecret = unb64u(sub.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("Bad subscription key");
  if (authSecret.length !== 16) throw new Error("Bad subscription auth secret");
  const ecdh = createECDH("prime256v1");
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const salt = opts.salt ?? randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", secret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** RFC 8292 VAPID header value for one push service origin. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): string {
  const enc = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  const sig = sign("sha256", Buffer.from(unsigned), { key: privateKeyObject(keys), dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${keys.publicKey}`;
}

export interface PushResult { ok: boolean; status: number; gone: boolean; error?: string }

/** Sends one notification. gone = the subscription no longer exists (404/410) and should be removed. */
export async function sendPush(sub: Subscription, payload: object, keys: VapidKeys, subject: string,
  opts: { ttlSeconds?: number; urgency?: "very-low" | "low" | "normal" | "high"; fetchImpl?: typeof fetch } = {}): Promise<PushResult> {
  if (!allowedEndpoint(sub.endpoint)) return { ok: false, status: 0, gone: true, error: "Not a known push service" };
  const body = encryptPayload(sub, Buffer.from(JSON.stringify(payload)));
  try {
    const res = await (opts.fetchImpl ?? fetch)(sub.endpoint, {
      method: "POST",
      headers: {
        Authorization: vapidAuthorization(sub.endpoint, keys, subject),
        "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
        TTL: String(opts.ttlSeconds ?? 24 * 3600), Urgency: opts.urgency ?? "normal",
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(15_000),
    });
    const ok = res.status >= 200 && res.status < 300;
    return { ok, status: res.status, gone: res.status === 404 || res.status === 410, ...(ok ? {} : { error: (await res.text().catch(() => "")).slice(0, 300) }) };
  } catch (e) {
    return { ok: false, status: 0, gone: false, error: (e as Error).message.slice(0, 300) };
  }
}
