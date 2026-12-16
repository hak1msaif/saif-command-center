import { baseUrl } from "../../../../../lib/oauth";
import { protectedResourceMetadata } from "../../../../../../src/mcp/oauth";

export const dynamic = "force-dynamic";
/** Served at /.well-known/oauth-protected-resource[/api/mcp] (RFC 9728) through a rewrite. */
export function GET() {
  return Response.json(protectedResourceMetadata(baseUrl()), { headers: { "Cache-Control": "public, max-age=300" } });
}
