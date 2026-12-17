import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { db } from "../../../../../lib/db";
import { noStore, storageGate, uploadFailure } from "../../../../../lib/storage";
import { completeUpload } from "../../../../../../src/storage/uploads";

export const dynamic = "force-dynamic";

/** Joins the parts, checks the size and links the file to its take. Safe to repeat. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await storageGate(req, "admin", true);
  if ("response" in g) return g.response;
  try {
    const b = await req.json();
    const code = String(b.code ?? "");
    const r = await completeUpload(db(), g.s3, g.user.id, (await params).id, code, String(b.sha256 ?? ""));
    revalidatePath(`/production/${code}`);
    revalidatePath("/recording");
    return NextResponse.json(r, { headers: noStore });
  } catch (e) {
    return uploadFailure(e);
  }
}
