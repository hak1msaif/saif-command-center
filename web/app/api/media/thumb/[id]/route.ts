import { currentUser } from "../../../../../lib/session";
import { db } from "../../../../../lib/db";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]);

/**
 * Stored thumbnail copy (thumbnail_cache, filled by the worker). Platform CDN links expire, so the dashboard
 * prefers this copy. 404 when no copy is stored yet; the client then tries the platform link, then a placeholder.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await currentUser())) return new Response("Unauthorized", { status: 401 });
  const { id } = await params;
  if (!UUID.test(id)) return new Response("Not found", { status: 404 });
  const r = (await db().query(
    "SELECT bytes, content_type, sha256 FROM thumbnail_cache WHERE publication_id = $1 AND bytes IS NOT NULL", [id],
  )).rows[0] as { bytes: Buffer; content_type: string | null; sha256: string | null } | undefined;
  // 204 (not 404) for "no stored copy yet": the image still falls back, without a console error per thumbnail.
  if (!r) return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  const etag = r.sha256 ? `"${r.sha256}"` : null;
  if (etag && req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
  const type = r.content_type && IMAGE_TYPES.has(r.content_type.toLowerCase()) ? r.content_type : "application/octet-stream";
  return new Response(new Uint8Array(r.bytes), {
    headers: {
      "Content-Type": type, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'", ...(etag ? { ETag: etag } : {}),
    },
  });
}
