import { baseUrl } from "../../../../../lib/oauth";
import { authServerMetadata } from "../../../../../../src/mcp/oauth";

export const dynamic = "force-dynamic";
/** Served at /.well-known/oauth-authorization-server (RFC 8414) through a rewrite. */
export function GET() {
  return Response.json(authServerMetadata(baseUrl()), { headers: { "Cache-Control": "public, max-age=300" } });
}
