import { db } from "../../../../lib/db";
import { noStore } from "../../../../lib/mcp";
import { OAuthError, registerClient } from "../../../../../src/mcp/oauth";

export const dynamic = "force-dynamic";

/** RFC 7591 dynamic client registration. Only Claude and ChatGPT redirect URIs are accepted. */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => { throw new OAuthError("invalid_client_metadata", "Send JSON"); });
    return Response.json(await registerClient(db(), body), { status: 201, headers: noStore });
  } catch (e) {
    if (e instanceof OAuthError) return Response.json(e.body(), { status: e.status, headers: noStore });
    console.error("[oauth] register", e);
    return Response.json({ error: "server_error" }, { status: 500, headers: noStore });
  }
}
