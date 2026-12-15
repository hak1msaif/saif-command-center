import { createHash } from "node:crypto";

export interface PublishJobSpec {
  assetSha256: string;
  socialAccountId: string;
  caption: string;
  scheduledFor: Date;
  thumbnailSha256?: string | null;
  platformOptions?: Record<string, unknown>;
}

function stable(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  return `{${Object.keys(v as object)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

/**
 * Hash of exactly what Hakim approves: asset bytes, caption, account, schedule, thumbnail and platform options
 * (e.g. Trial Reel graduation strategy). Any change produces a new hash, which invalidates the approval at the DB level.
 */
export function publishJobHash(spec: PublishJobSpec): string {
  if (!/^[0-9a-f]{64}$/.test(spec.assetSha256)) throw new Error("assetSha256 must be a sha256 hex digest");
  const canonical = stable({
    asset: spec.assetSha256,
    account: spec.socialAccountId,
    caption: spec.caption.normalize("NFC"),
    at: spec.scheduledFor.toISOString(),
    thumb: spec.thumbnailSha256 ?? null,
    opts: spec.platformOptions ?? {},
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** Idempotency key used with the platform and our queue: one job hash → one publication attempt chain. */
export function idempotencyKey(jobHash: string, masterContentId: string): string {
  return createHash("sha256").update(`${masterContentId}:${jobHash}`).digest("hex").slice(0, 40);
}

/** Instagram Trial Reel container options (Content Publishing API, Dec 2025+). Graduation is never automatic by default. */
export function trialReelOptions(strategy: "MANUAL" | "SS_PERFORMANCE" = "MANUAL") {
  return { media_type: "REELS", trial_params: { graduation_strategy: strategy } } as const;
}
