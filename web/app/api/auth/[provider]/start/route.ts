import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { makeCodeVerifier } from "../../../../../../src/connectors/oauth";
import { FLOW_COOKIE, PROVIDERS, type Provider, authorizeUrl, baseUrl } from "../../../../../lib/oauth";
import { currentUser } from "../../../../../lib/session";

export const dynamic = "force-dynamic";

/** Owner-only: begins a TikTok or Google sign-in. PKCE verifier + state live in a short-lived httpOnly cookie. */
export async function GET(_req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const user = await currentUser();
  if (!user) return NextResponse.redirect(`${baseUrl()}/login`);
  if (user.role !== "owner") return NextResponse.redirect(`${baseUrl()}/?denied=1`);
  if (!PROVIDERS.includes(provider as Provider)) return new NextResponse("Unknown provider", { status: 404 });
  const verifier = makeCodeVerifier();
  const a = authorizeUrl(provider as Provider, verifier);
  if (!a) return NextResponse.redirect(`${baseUrl()}/integrations?error=${provider}_not_configured`);
  (await cookies()).set(FLOW_COOKIE, JSON.stringify({ p: provider, s: a.state, v: verifier, u: user.id }), {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/auth", maxAge: 600,
  });
  return NextResponse.redirect(a.url);
}
