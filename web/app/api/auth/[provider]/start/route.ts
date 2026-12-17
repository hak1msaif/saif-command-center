import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { makeCodeVerifier } from "../../../../../../src/connectors/oauth";
import { FLOW_COOKIE, PROVIDERS, type Provider, authorizeUrl, baseUrl } from "../../../../../lib/oauth";
import { currentUser } from "../../../../../lib/session";
import { db } from "../../../../../lib/db";
import { TIKTOK_PUBLISH_SCOPE } from "../../../../../../src/connectors/tiktok";
import { GOOGLE_UPLOAD_SCOPE } from "../../../../../../src/connectors/youtube";

export const dynamic = "force-dynamic";

/** Owner-only: begins a TikTok or Google sign-in. PKCE verifier + state live in a short-lived httpOnly cookie. */
export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const user = await currentUser();
  if (!user) return NextResponse.redirect(`${baseUrl()}/login`);
  if (user.role !== "owner") return NextResponse.redirect(`${baseUrl()}/?denied=1`);
  if (!PROVIDERS.includes(provider as Provider)) return new NextResponse("Unknown provider", { status: 404 });
  const verifier = makeCodeVerifier();
  // Posting permission: asked for with ?publish=1, and kept on a plain reconnect once it was granted.
  const publishScope = provider === "tiktok" ? TIKTOK_PUBLISH_SCOPE : GOOGLE_UPLOAD_SCOPE;
  const had = (await db().query(
    `SELECT 1 FROM integration_permissions p JOIN platform_integrations i ON i.id = p.integration_id
      WHERE i.provider = $1 AND p.scope = $2 AND p.granted LIMIT 1`, [provider === "tiktok" ? "tiktok_display" : "youtube_data", publishScope])).rowCount;
  const publish = new URL(req.url).searchParams.get("publish") === "1" || !!had;
  const a = authorizeUrl(provider as Provider, verifier, publish);
  if (!a) return NextResponse.redirect(`${baseUrl()}/integrations?error=${provider}_not_configured`);
  (await cookies()).set(FLOW_COOKIE, JSON.stringify({ p: provider, s: a.state, v: verifier, u: user.id }), {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/auth", maxAge: 600,
  });
  return NextResponse.redirect(a.url);
}
