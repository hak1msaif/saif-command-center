import { db } from "../../../../lib/db";
import { noStore } from "../../../../lib/mcp";
import { baseUrl } from "../../../../lib/oauth";
import { OAuthError, tokenRequest } from "../../../../../src/mcp/oauth";

export const dynamic = "force-dynamic";

/** OAuth token endpoint: authorization_code (with PKCE) and refresh_token. Form-encoded, public clients. */
export async function POST(req: Request) {
  const type = req.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return Response.json({ error: "invalid_request", error_description: "Send application/x-www-form-urlencoded" }, { status: 400, headers: noStore });
  }
  const form = new URLSearchParams(await req.text());
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    const out = await tokenRequest(c, baseUrl(), form);
    await c.query("COMMIT");
    return Response.json(out, { headers: { ...noStore, Pragma: "no-cache" } });
  } catch (e) {
    // Revocations (code or refresh-token replay) must stick even though the request fails.
    if (e instanceof OAuthError && e.error === "invalid_grant" && /used/.test(e.message)) await c.query("COMMIT").catch(() => {});
    else await c.query("ROLLBACK").catch(() => {});
    if (e instanceof OAuthError) return Response.json(e.body(), { status: e.status, headers: noStore });
    console.error("[oauth] token", e);
    return Response.json({ error: "server_error" }, { status: 500, headers: noStore });
  } finally {
    c.release();
  }
}
