import { NextResponse } from "next/server";
import { db } from "../../../../../lib/db";
import { storageGate, uploadFailure } from "../../../../../lib/storage";
import { downloadLink } from "../../../../../../src/storage/uploads";

export const dynamic = "force-dynamic";

/** Sends the signed-in editor to a 15-minute download link for one stored footage file. The link is logged. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await storageGate(req, "editor", false);
  if ("response" in g) return g.response;
  try {
    const url = await downloadLink(db(), g.s3, g.user.id, (await params).id);
    if (!url) return NextResponse.json({ error: "Not a stored file" }, { status: 404 });
    return NextResponse.redirect(url, { status: 302, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  } catch (e) {
    return uploadFailure(e);
  }
}
