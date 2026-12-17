import { spawn } from "node:child_process";

/**
 * Signals for matching one creative across platforms. Pure functions plus two ffmpeg helpers (no paid service):
 * a 64-bit difference hash of a thumbnail, and a video's duration read from its file header.
 */

/** Lowercase words of a caption without hashtags, mentions, links, emoji or punctuation. */
export function captionWords(s: string | null | undefined): string[] {
  if (!s) return [];
  return s.toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[#@][\p{L}\p{N}_.]+/gu, " ")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/).map((w) => w.replace(/^'+|'+$/g, "")).filter((w) => w.length > 1);
}

/** Similarity of two captions, 0..1 (token-set Dice). null when either caption has fewer than 3 words. */
export function captionSimilarity(a: string | null | undefined, b: string | null | undefined): number | null {
  const x = new Set(captionWords(a)), y = new Set(captionWords(b));
  if (x.size < 3 || y.size < 3) return null;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return (2 * both) / (x.size + y.size);
}

/** Normalised caption key: posts sharing a key on many posts carry a template caption (e.g. a standing CTA). */
export function captionKey(s: string | null | undefined): string {
  return [...new Set(captionWords(s))].sort().join(" ");
}

/** Hamming distance between two 16-hex-digit hashes. */
export function hamming(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < 16; i += 4) {
    let v = parseInt(a.slice(i, i + 4), 16) ^ parseInt(b.slice(i, i + 4), 16);
    while (v) { d += v & 1; v >>= 1; }
  }
  return d;
}

/** Difference hash from a 9x8 grayscale image (72 bytes, row by row). */
export function dhashFromGray(px: Uint8Array): string {
  if (px.length !== 72) throw new Error(`expected 72 pixels, got ${px.length}`);
  let hex = "";
  let nibble = 0, bits = 0;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      nibble = (nibble << 1) | (px[y * 9 + x]! > px[y * 9 + x + 1]! ? 1 : 0);
      if (++bits === 4) { hex += nibble.toString(16); nibble = 0; bits = 0; }
    }
  }
  return hex;
}

function run(cmd: string, args: string[], input: Buffer | null, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    const t = setTimeout(() => { p.kill("SIGKILL"); reject(new Error(`${cmd} timed out`)); }, timeoutMs);
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => { err = (err + d).slice(-500); });
    p.on("error", (e) => { clearTimeout(t); reject(e); });
    p.on("close", (code) => { clearTimeout(t); code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${cmd} exited ${code}: ${err.trim().split("\n").pop()}`)); });
    p.stdin.on("error", () => {});
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}

/** 64-bit dHash of an image (any format ffmpeg reads). The thumbnail is cropped to its centre square first, so a 9:16
 *  cover and a 16:9 thumbnail of the same frame compare on the same area. */
export async function imageDhash(bytes: Buffer): Promise<string> {
  const raw = await run("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", "crop='min(iw,ih)':'min(iw,ih)',scale=9:8:flags=area,format=gray", "-frames:v", "1", "-f", "rawvideo", "pipe:1"], bytes, 15_000);
  return dhashFromGray(new Uint8Array(raw));
}

/** Hosts Instagram serves Reel files from. ffprobe is never pointed anywhere else. */
export const VIDEO_HOSTS = [/\.cdninstagram\.com$/, /\.fbcdn\.net$/];

/** Duration in ms read from a video file's header over HTTPS (ffprobe reads only what it needs). */
export async function probeDurationMs(url: string): Promise<number | null> {
  let host: string;
  try { const u = new URL(url); if (u.protocol !== "https:") return null; host = u.hostname; } catch { return null; }
  if (!VIDEO_HOSTS.some((h) => h.test(host))) return null;
  const out = (await run("ffprobe", ["-v", "error", "-protocol_whitelist", "https,tls,tcp", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", "-rw_timeout", "15000000", url], null, 30_000)).toString().trim();
  const s = Number(out);
  return Number.isFinite(s) && s > 0 ? Math.round(s * 1000) : null;
}

export async function ffmpegAvailable(): Promise<boolean> {
  try { await run("ffmpeg", ["-version"], null, 5_000); return true; } catch { return false; }
}

export interface PairInput {
  /** cross_post: two platforms. variant: the same platform (a Trial Reel variant or a re-upload), where a different
   *  opening frame is expected, so a different thumbnail does not count against the pair. */
  relation?: "cross_post" | "variant";
  platformA: string; platformB: string; publishedA: Date; publishedB: Date;
  /** Captions; pass null for a caption that is boilerplate (the same text on many posts), which says nothing. */
  captionA: string | null; captionB: string | null; durA: number | null; durB: number | null; hashA: string | null; hashB: string | null;
}
export interface PairScore {
  score: number; confidence: "high" | "medium" | "low";
  signals: { caption: number | null; hoursApart: number; durationDiffS: number | null; thumbDistance: number | null; independent: string[] };
}

/**
 * Combines the signals. Captions and timing alone never make a match "high": that needs agreement from the
 * picture (thumbnail fingerprint) or the file (duration) as well. A clear disagreement (very different duration or
 * thumbnail) caps the score.
 */
export function scorePair(p: PairInput): PairScore {
  const hoursApart = Math.abs(p.publishedA.getTime() - p.publishedB.getTime()) / 3_600_000;
  const caption = captionSimilarity(p.captionA, p.captionB);
  const durationDiffS = p.durA && p.durB ? Math.abs(p.durA - p.durB) / 1000 : null;
  const thumbDistance = p.hashA && p.hashB ? hamming(p.hashA, p.hashB) : null;
  const parts: Array<[number, number]> = [];       // [weight, value]
  if (caption !== null) parts.push([0.35, caption]);
  parts.push([0.15, Math.max(0, 1 - hoursApart / 72)]);
  if (durationDiffS !== null) parts.push([0.25, durationDiffS <= 0.6 ? 1 : durationDiffS <= 1.5 ? 0.7 : durationDiffS <= 3 ? 0.3 : 0]);
  if (thumbDistance !== null && !(p.relation === "variant" && thumbDistance > 14)) parts.push([0.25, thumbDistance <= 8 ? 1 : thumbDistance <= 14 ? 0.6 : thumbDistance <= 20 ? 0.2 : 0]);
  const w = parts.reduce((s, [a]) => s + a, 0);
  let score = parts.reduce((s, [a, v]) => s + a * v, 0) / w;
  const independent: string[] = [];
  if (durationDiffS !== null && durationDiffS <= 1.5) independent.push("duration");
  if (thumbDistance !== null && thumbDistance <= 14) independent.push("thumbnail");
  const variant = p.relation === "variant";
  if ((durationDiffS !== null && durationDiffS > 5) || (!variant && thumbDistance !== null && thumbDistance > 24)) score = Math.min(score, 0.45);
  // A same-platform pair is only "high" when picture and length both agree (an identical re-upload); a variant with
  // a new hook stays for review.
  const exactCopy = thumbDistance !== null && thumbDistance <= 8 && durationDiffS !== null && durationDiffS <= 0.6;
  let confidence: PairScore["confidence"] = score >= 0.75 && independent.length >= 1 && (caption ?? 0) >= 0.5 ? "high"
    : score >= 0.6 && independent.length >= 1 ? "medium" : "low";
  if (variant && confidence === "high" && !exactCopy) confidence = "medium";
  // Without the picture or the length agreeing, a pair is a weak hint at most, however alike the captions are.
  if (independent.length === 0) score = Math.min(score, 0.55);
  return { score: Math.round(score * 1000) / 1000, confidence, signals: { caption: caption === null ? null : Math.round(caption * 100) / 100, hoursApart: Math.round(hoursApart * 10) / 10, durationDiffS: durationDiffS === null ? null : Math.round(durationDiffS * 10) / 10, thumbDistance, independent } };
}
