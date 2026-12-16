import { NextResponse } from "next/server";
import { currentUser } from "../../../../lib/session";
import { agentThreads, threadsStamp } from "../../../../lib/data/agents";

export const dynamic = "force-dynamic";

/** Live War Room conversations for the signed-in team. `?v=` is the stamp from the last answer; unchanged → 204. Read only. */
export async function GET(req: Request) {
  if (!(await currentUser())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const v = await threadsStamp();
  if (new URL(req.url).searchParams.get("v") === v) return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  return NextResponse.json({ v, threads: await agentThreads() }, { headers: { "Cache-Control": "no-store" } });
}
