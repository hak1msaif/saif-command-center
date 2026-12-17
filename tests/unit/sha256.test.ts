import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Sha256 } from "../../web/lib/sha256.ts";

const node = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("browser SHA-256", () => {
  it("matches node:crypto for edge lengths and uneven chunks", () => {
    for (const len of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_003]) {
      const data = randomBytes(len);
      expect(new Sha256().update(data).hex()).toBe(node(data));
      const h = new Sha256();
      for (let i = 0; i < len; i += 37) h.update(data.subarray(i, i + 37));
      expect(h.hex()).toBe(node(data));
    }
    expect(new Sha256().update(new TextEncoder().encode("abc")).hex()).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
