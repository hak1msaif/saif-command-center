import { createHash } from "node:crypto";

/** sha256 of JSON with sorted keys, so the same value always has the same hash. */
export function canonicalSha(v: unknown): string {
  const norm = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(norm) : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, norm((x as Record<string, unknown>)[k])])) : x;
  return createHash("sha256").update(JSON.stringify(norm(v))).digest("hex");
}
