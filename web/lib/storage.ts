import "server-only";
import { NextResponse } from "next/server";
import { StorageClient, storageFromEnv } from "../../src/storage/s3";
import { UploadError } from "../../src/storage/uploads";
import { hasRole, type Role, type SessionUser } from "../../src/auth/auth";
import { currentUser } from "./session";

/** True when the bucket key is set on this server; uploads stay switched off otherwise. */
export const storageConfigured = () => !!(process.env.SPACES_KEY && process.env.SPACES_SECRET);

export function storage(): StorageClient | null {
  const cfg = storageFromEnv();
  return cfg ? new StorageClient(cfg) : null;
}

type Gate = { user: SessionUser; s3: StorageClient } | { response: NextResponse };

/**
 * Signed-in user with at least `min`, a configured bucket, and (for writes) a same-origin JSON request. The session cookie is
 * SameSite=Lax already; the Origin check is a second guard so no other site can start or finish an upload.
 */
export async function storageGate(req: Request, min: Role, write: boolean): Promise<Gate> {
  const user = await currentUser();
  if (!user) return { response: NextResponse.json({ error: "Sign in again" }, { status: 401 }) };
  if (!hasRole(user.role, min)) return { response: NextResponse.json({ error: "Not allowed" }, { status: 403 }) };
  if (write) {
    const origin = req.headers.get("origin");
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
    if (origin && host && new URL(origin).host !== host) return { response: NextResponse.json({ error: "Not allowed" }, { status: 403 }) };
    if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return { response: NextResponse.json({ error: "Expected JSON" }, { status: 415 }) };
  }
  const s3 = storage();
  if (!s3) return { response: NextResponse.json({ error: "Footage storage isn't connected yet" }, { status: 503 }) };
  return { user, s3 };
}

/** UploadError → its message and status; anything else → a generic 502 (storage or database trouble), logged. */
export function uploadFailure(e: unknown): NextResponse {
  if (e instanceof UploadError) return NextResponse.json({ error: e.message }, { status: e.status });
  console.error("upload failed", e);
  return NextResponse.json({ error: "Storage didn't answer; try again in a moment" }, { status: 502 });
}

export const noStore = { "Cache-Control": "no-store" };
