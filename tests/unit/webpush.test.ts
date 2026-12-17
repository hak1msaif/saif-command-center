import { createECDH, createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { allowedEndpoint, b64u, encryptPayload, generateVapidKeys, sendPush, unb64u, vapidAuthorization } from "../../src/notify/webpush.ts";

describe("web push (RFC 8291 / 8292, no SDK)", () => {
  it("matches the RFC 8291 Appendix A vector", () => {
    const body = encryptPayload(
      { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
      Buffer.from("When I grow up, I want to be a watermelon"),
      { asPrivate: unb64u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), salt: unb64u("DGv6ra1nlYgDCS1FRnbzlw") },
    );
    // The RFC gives the 86-byte header and the ciphertext as two base64url strings.
    expect(b64u(body.subarray(0, 86))).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
    expect(b64u(body.subarray(86))).toBe("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ");
  });

  it("signs a VAPID token the public key verifies, for the push service's origin", () => {
    const keys = generateVapidKeys();
    expect(unb64u(keys.publicKey)).toHaveLength(65);
    const h = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", keys, "mailto:owner@example.com", Date.UTC(2026, 11, 17));
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
    expect(m[4]).toBe(keys.publicKey);
    const claims = JSON.parse(unb64u(m[2]!).toString());
    expect(claims).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "mailto:owner@example.com" });
    const pub = unb64u(keys.publicKey);
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: "ieee-p1363" }, unb64u(m[3]!))).toBe(true);
  });

  it("only talks to browser push services; reports gone subscriptions", async () => {
    expect(allowedEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(allowedEndpoint("https://web.push.apple.com/QOx")).toBe(true);
    expect(allowedEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(allowedEndpoint("https://evil.example.com/push")).toBe(false);
    expect(allowedEndpoint("http://fcm.googleapis.com/x")).toBe(false);
    expect(allowedEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
    const ua = createECDH("prime256v1"); ua.generateKeys();
    const sub = { endpoint: "https://web.push.apple.com/abc", p256dh: b64u(ua.getPublicKey()), auth: b64u(Buffer.alloc(16, 7)) };
    const keys = generateVapidKeys();
    let seen: { url: string; headers: Headers } | undefined;
    const r = await sendPush(sub, { title: "t" }, keys, "mailto:o@example.com", { fetchImpl: (async (url: string, init: RequestInit) => {
      seen = { url, headers: new Headers(init.headers) }; return new Response(null, { status: 201 }); }) as unknown as typeof fetch });
    expect(r).toMatchObject({ ok: true, status: 201 });
    expect(seen!.headers.get("content-encoding")).toBe("aes128gcm");
    expect(seen!.headers.get("authorization")).toMatch(/^vapid t=/);
    const gone = await sendPush(sub, {}, keys, "mailto:o@example.com", { fetchImpl: (async () => new Response("", { status: 410 })) as unknown as typeof fetch });
    expect(gone).toMatchObject({ ok: false, gone: true });
    expect(await sendPush({ ...sub, endpoint: "https://evil.example.com/x" }, {}, keys, "mailto:o@example.com")).toMatchObject({ ok: false, gone: true });
  });
});
