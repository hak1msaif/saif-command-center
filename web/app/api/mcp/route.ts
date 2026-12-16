import { mcpEndpoints, mcpHandler, noStore } from "../../../lib/mcp";
import { db } from "../../../lib/db";
import { baseUrl } from "../../../lib/oauth";
import { SCOPES, verifyAccessToken } from "../../../../src/mcp/oauth";

export const dynamic = "force-dynamic";

/** The MCP endpoint for Hakim's AI chats. Every request needs a bearer token this Command Center issued for this endpoint. */
async function handle(req: Request): Promise<Response> {
  const e = mcpEndpoints();
  const auth = req.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
  const who = token ? await verifyAccessToken(db(), baseUrl(), token) : null;
  if (!who) {
    const params = [`resource_metadata="${e.resourceMetadata}"`, `scope="${SCOPES.join(" ")}"`];
    if (token) params.unshift(`error="invalid_token"`, `error_description="The access token is missing, expired or revoked"`);
    return new Response(JSON.stringify({ error: token ? "invalid_token" : "unauthorized" }), {
      status: 401, headers: { "Content-Type": "application/json", "WWW-Authenticate": `Bearer ${params.join(", ")}`, ...noStore },
    });
  }
  const res = await mcpHandler().fetch(req, {
    authInfo: { token: token!, clientId: who.clientId, scopes: who.scopes, expiresAt: who.expiresAt, resource: new URL(e.resource), extra: { principal: who } },
  });
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
