/**
 * Thumbnail cache: copies each publication's current CDN thumbnail into thumbnail_cache so the dashboard
 * never depends on expiring platform links. Newest publications first; failed fetches retry after a day.
 */
import { createHash } from "node:crypto";
import type pg from "pg";

export const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const ALLOWED_TYPES = /^image\/(jpeg|png|webp|gif|heic|avif)$/;

export interface ThumbSummary { candidates: number; stored: number; thumbnailFailures: string[] }

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export async function cacheThumbnails(db: pg.ClientBase, o: { limit?: number; fetchImpl?: FetchLike; now?: Date } = {}): Promise<ThumbSummary> {
  const now = o.now ?? new Date();
  const f = o.fetchImpl ?? fetch;
  const rows = (await db.query(
    `SELECT p.id, p.thumbnail_url, p.platform_media_id, p.platform::text AS platform
     FROM publications p LEFT JOIN thumbnail_cache c ON c.publication_id = p.id
     WHERE p.thumbnail_url IS NOT NULL
       AND (c.publication_id IS NULL OR (c.bytes IS NULL AND c.last_attempt_at < $1::timestamptz - interval '1 day'))
     ORDER BY p.published_at DESC NULLS LAST LIMIT $2`,
    [now, o.limit ?? 300],
  )).rows;
  let stored = 0;
  const failures: string[] = [];
  for (const r of rows) {
    let err: string | null = null;
    let bytes: Buffer | null = null;
    let type: string | null = null;
    try {
      const u = new URL(r.thumbnail_url);
      if (u.protocol !== "https:") throw new Error("not https");
      const res = await f(u.toString(), { signal: AbortSignal.timeout(15_000), redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (!ALLOWED_TYPES.test(type)) throw new Error(`unexpected content-type ${type || "none"}`);
      const len = Number(res.headers.get("content-length") ?? 0);
      if (len > MAX_THUMBNAIL_BYTES) throw new Error(`too large (${len} bytes)`);
      bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_THUMBNAIL_BYTES) throw new Error(`bad size ${bytes.length}`);
    } catch (e) {
      err = (e as Error).message.slice(0, 200);
      bytes = null;
    }
    await db.query(
      `INSERT INTO thumbnail_cache (publication_id, source_url, content_type, bytes, byte_size, sha256, fetched_at, attempts, last_error, last_attempt_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9)
       ON CONFLICT (publication_id) DO UPDATE SET
         source_url = EXCLUDED.source_url,
         content_type = COALESCE(EXCLUDED.content_type, thumbnail_cache.content_type),
         bytes = COALESCE(EXCLUDED.bytes, thumbnail_cache.bytes),
         byte_size = COALESCE(EXCLUDED.byte_size, thumbnail_cache.byte_size),
         sha256 = COALESCE(EXCLUDED.sha256, thumbnail_cache.sha256),
         fetched_at = COALESCE(EXCLUDED.fetched_at, thumbnail_cache.fetched_at),
         attempts = thumbnail_cache.attempts + 1, last_error = EXCLUDED.last_error, last_attempt_at = EXCLUDED.last_attempt_at`,
      [r.id, r.thumbnail_url, bytes ? type : null, bytes, bytes?.length ?? null, bytes ? createHash("sha256").update(bytes).digest("hex") : null, bytes ? now : null, err, now],
    );
    if (bytes) stored++;
    else failures.push(`${r.platform}:${r.platform_media_id}: ${err}`);
  }
  return { candidates: rows.length, stored, thumbnailFailures: failures };
}
