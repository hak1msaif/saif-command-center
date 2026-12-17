import type pg from "pg";
import { ffmpegAvailable, imageDhash, probeDurationMs } from "./signals.ts";
import { generateCandidates, VIDEO_KINDS } from "./candidates.ts";

/**
 * Worker job "matching": gathers the free signals and refreshes the candidate list.
 *  1. Thumbnail fingerprints (dHash) from the bytes the thumbnails job already cached. No network.
 *  2. Instagram durations: the API gives no duration, so ffprobe reads the header of the Reel's video file
 *     (media_url, which expires, so only URLs seen recently are used). A few requests per run.
 *  3. Candidate pairs (src/matching/candidates.ts).
 * Nothing here links anything; the owner confirms matches.
 */
const KINDS = VIDEO_KINDS.map((k) => `'${k}'`).join(",");

export async function runMatching(db: pg.PoolClient | pg.Client, opts: { now?: Date; hashLimit?: number; probeLimit?: number } = {}) {
  const now = opts.now ?? new Date();
  const out: Record<string, unknown> = {};
  const ff = await ffmpegAvailable();
  out.ffmpeg = ff;
  if (ff) {
    const toHash = (await db.query(
      `SELECT t.publication_id AS id, t.bytes FROM thumbnail_cache t JOIN publications p ON p.id = t.publication_id
        WHERE t.bytes IS NOT NULL AND p.media_kind IN (${KINDS})
          AND (p.thumb_dhash_at IS NULL OR p.thumb_dhash_at < t.fetched_at)
        ORDER BY p.published_at DESC NULLS LAST LIMIT $1`, [opts.hashLimit ?? 1500])).rows as Array<{ id: string; bytes: Buffer }>;
    let hashed = 0; const hashErrors: string[] = [];
    for (const r of toHash) {
      try {
        const h = await imageDhash(r.bytes);
        await db.query("UPDATE publications SET thumb_dhash = $2, thumb_dhash_at = $3 WHERE id = $1", [r.id, h, now]);
        hashed++;
      } catch (e) {
        // Mark as attempted so a bad image isn't retried every run; a new thumbnail fetch makes it eligible again.
        await db.query("UPDATE publications SET thumb_dhash_at = $2 WHERE id = $1", [r.id, now]);
        if (hashErrors.length < 3) hashErrors.push((e as Error).message.slice(0, 160));
      }
    }
    out.fingerprinted = hashed; if (hashErrors.length) out.fingerprintErrors = hashErrors;

    const toProbe = (await db.query(
      `SELECT p.id, p.video_url AS url FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
        WHERE a.is_owned AND p.platform = 'instagram' AND p.media_kind = 'reel' AND p.duration_ms IS NULL
          AND p.video_url IS NOT NULL AND p.video_url_seen_at > $1::timestamptz - interval '20 hours'
          AND (p.duration_source IS NULL OR (p.duration_source = 'probe_failed' AND p.video_url_seen_at > $1::timestamptz - interval '2 hours'))
        ORDER BY p.published_at DESC NULLS LAST LIMIT $2`, [now, opts.probeLimit ?? 60])).rows as Array<{ id: string; url: string }>;
    let probed = 0, probeFailed = 0;
    const queue = [...toProbe];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        let ms: number | null = null;
        try { ms = await probeDurationMs(r.url); } catch { ms = null; }
        if (ms) { await db.query("UPDATE publications SET duration_ms = $2, duration_source = 'probe' WHERE id = $1", [r.id, ms]); probed++; }
        else { await db.query("UPDATE publications SET duration_source = 'probe_failed' WHERE id = $1", [r.id]); probeFailed++; }
      }
    }));
    out.durationsRead = probed; out.durationProbeFailed = probeFailed;
  } else {
    out.note = "ffmpeg is not installed in this container; fingerprints and Instagram durations were skipped";
  }
  out.candidates = await generateCandidates(db);
  return out;
}
