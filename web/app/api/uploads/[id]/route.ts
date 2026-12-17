import { NextResponse } from "next/server";
import { db } from "../../../../lib/db";
import { noStore, storageGate, uploadFailure } from "../../../../lib/storage";
import { abortUpload } from "../../../../../src/storage/uploads";

export const dynamic = "force-dynamic";

/** Cancels the caller's unfinished upload and frees its parts in the bucket. */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await storageGate(req, "admin", false);
  if ("response" in g) return g.response;
  const origin = req.headers.get("origin");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (origin && host && new URL(origin).host !== host) return NextResponse.json({ error: "Not allowed" }, { status: 403 });
  try {
    await abortUpload(db(), g.s3, g.user.id, (await params).id);
    return NextResponse.json({ ok: true }, { headers: noStore });
  } catch (e) {
    return uploadFailure(e);
  }
}
