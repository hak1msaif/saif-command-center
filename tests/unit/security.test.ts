import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, loadKey, redact } from "../../src/security/crypto.js";
import { idempotencyKey, publishJobHash, trialReelOptions } from "../../src/publishing/jobHash.js";
import { bucketOf, observationDedupeKey } from "../../src/metrics/dedupe.js";

describe("token encryption", () => {
  const key = randomBytes(32);
  it("round-trips and binds to AAD", () => {
    const blob = encryptSecret("IGQVJ-secret-token", key, "integration:1");
    expect(blob.includes(Buffer.from("IGQVJ"))).toBe(false);
    expect(decryptSecret(blob, key, "integration:1")).toBe("IGQVJ-secret-token");
    expect(() => decryptSecret(blob, key, "integration:2")).toThrow();
    expect(() => decryptSecret(blob, randomBytes(32), "integration:1")).toThrow();
  });
  it("validates key length", () => {
    expect(() => loadKey(undefined)).toThrow(/not set/);
    expect(() => loadKey(Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
  });
  it("redacts secrets by key and by value shape", () => {
    const out = redact({ access_token: "abc", nested: { note: "Bearer abc.def-123", list: ["sk-ABCDEFGHIJKLMNOPQRSTUV"] }, views: 10 });
    expect(out).toEqual({ access_token: "[REDACTED]", nested: { note: "[REDACTED]", list: ["[REDACTED]"] }, views: 10 });
  });
});

describe("publish job hash", () => {
  const base = { assetSha256: "a".repeat(64), socialAccountId: "acct", caption: "Hello", scheduledFor: new Date("2026-12-16T14:00:00Z") };
  it("changes when anything approved changes", () => {
    const h = publishJobHash(base);
    expect(publishJobHash({ ...base })).toBe(h);
    expect(publishJobHash({ ...base, caption: "Hello!" })).not.toBe(h);
    expect(publishJobHash({ ...base, scheduledFor: new Date("2026-12-16T14:01:00Z") })).not.toBe(h);
    expect(publishJobHash({ ...base, platformOptions: trialReelOptions("SS_PERFORMANCE") })).not.toBe(publishJobHash({ ...base, platformOptions: trialReelOptions() }));
  });
  it("is independent of option key order and gives stable idempotency keys", () => {
    expect(publishJobHash({ ...base, platformOptions: { a: 1, b: 2 } })).toBe(publishJobHash({ ...base, platformOptions: { b: 2, a: 1 } }));
    expect(idempotencyKey("h", "m")).toHaveLength(40);
  });
  it("rejects non-hash asset digests", () => {
    expect(() => publishJobHash({ ...base, assetSha256: "nope" })).toThrow();
  });
  it("defaults Trial Reels to manual graduation", () => {
    expect(trialReelOptions().trial_params.graduation_strategy).toBe("MANUAL");
  });
});

describe("observation dedupe keys", () => {
  it("are stable across breakdown key order and bucket within the poll interval", () => {
    const k = (b: Record<string, string>, t: string) =>
      observationDedupeKey({ platform: "instagram", socialAccountId: "a", publicationId: "p", metricName: "views", breakdown: b, source: "instagram_api", bucketTime: bucketOf(new Date(t), 60) });
    expect(k({ x: "1", y: "2" }, "2026-12-15T12:00:10Z")).toBe(k({ y: "2", x: "1" }, "2026-12-15T12:00:50Z"));
    expect(k({}, "2026-12-15T12:00:10Z")).not.toBe(k({}, "2026-12-15T12:01:10Z"));
  });
});
