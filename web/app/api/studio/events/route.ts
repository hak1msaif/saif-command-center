import { NextResponse } from "next/server";
import { db } from "../../../../lib/db";
import { verifySigned } from "../../../../../src/studio/signing";
import { applyStudioEvent, type StudioEvent } from "../../../../../src/studio/events";

// SAIF Studio posts status events here (contract v1.0). No session: the request must carry a valid HMAC signature made with
// STUDIO_INBOUND_SECRET (or STUDIO_INBOUND_SECRET_PREVIOUS during a rotation). Every event is stored as received; a resend
// with the same X-Saif-Delivery-Id is acknowledged without being applied twice. Answers within a few ms; no outbound calls.
export const dynamic = "force-dynamic";

const MAX_BODY = 256 * 1024;

export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ error: "body too large" }, { status: 413 });
  const v = verifySigned(req.headers, raw, [process.env.STUDIO_INBOUND_SECRET, process.env.STUDIO_INBOUND_SECRET_PREVIOUS]);
  if (!v.ok) return NextResponse.json({ error: v.reason }, { status: v.status });
  let event: StudioEvent;
  try {
    event = JSON.parse(raw);
    if (!event || typeof event !== "object" || typeof event.type !== "string") throw new Error("no type");
  } catch {
    return NextResponse.json({ error: "body must be a JSON event with a type" }, { status: 400 });
  }
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    const r = await applyStudioEvent(c, v.deliveryId, event, "webhook");
    await c.query("COMMIT");
    return NextResponse.json({ ok: true, duplicate: r.duplicate, applied: r.applied, ...(r.note ? { note: r.note } : {}) });
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    console.error("studio event failed", (e as Error).message);
    return NextResponse.json({ error: "could not store the event; retry" }, { status: 500 });
  } finally {
    c.release();
  }
}
