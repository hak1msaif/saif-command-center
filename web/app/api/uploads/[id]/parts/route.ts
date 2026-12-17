import { NextResponse } from "next/server";
import { db } from "../../../../../lib/db";
import { noStore, storageGate, uploadFailure } from "../../../../../lib/storage";
import { signParts } from "../../../../../../src/storage/uploads";

export const dynamic = "force-dynamic";

/** One-hour upload links for up to 20 parts of the caller's own upload. Each link is logged. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await storageGate(req, "admin", true);
  if ("response" in g) return g.response;
  try {
    const b = await req.json();
    const parts = Array.isArray(b.parts) ? b.parts.map(Number) : [];
    return NextResponse.json(await signParts(db(), g.s3, g.user.id, (await params).id, parts), { headers: noStore });
  } catch (e) {
    return uploadFailure(e);
  }
}
