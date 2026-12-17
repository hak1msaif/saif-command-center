import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { db } from "../../../lib/db";
import { noStore, storageGate, uploadFailure } from "../../../lib/storage";
import { startUpload } from "../../../../src/storage/uploads";

export const dynamic = "force-dynamic";

/** Starts a footage upload for a take, or a finished-edit upload for a video, (or resumes the unfinished one for the same file). Admin and owner only. */
export async function POST(req: Request) {
  const g = await storageGate(req, "admin", true);
  if ("response" in g) return g.response;
  try {
    const b = await req.json();
    const r = await startUpload(db(), g.s3, g.user.id, { code: String(b.code ?? ""), takeId: b.takeId ? String(b.takeId) : null, purpose: b.purpose === "final_edit" ? "final_edit" : "take_footage", fileName: String(b.fileName ?? ""), bytes: Number(b.bytes), modifiedMs: b.modifiedMs ?? null });
    revalidatePath(`/production/${String(b.code ?? "")}`);
    return NextResponse.json(r, { headers: noStore });
  } catch (e) {
    return uploadFailure(e);
  }
}
