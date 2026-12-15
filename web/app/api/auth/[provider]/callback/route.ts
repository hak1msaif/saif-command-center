import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { completeGoogleSignIn, completeTikTokSignIn } from "../../../../../../src/connectors/connect";
import { describe } from "../../../../../../src/connectors/http";
import { loadKey } from "../../../../../../src/security/crypto";
import { db } from "../../../../../lib/db";
import { FLOW_COOKIE, baseUrl, googleConfig, tiktokConfig } from "../../../../../lib/oauth";
import { currentUser } from "../../../../../lib/session";

export const dynamic = "force-dynamic";

const back = (q: string) => NextResponse.redirect(`${baseUrl()}/integrations?${q}`);

export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const url = new URL(req.url);
  const jar = await cookies();
  const raw = jar.get(FLOW_COOKIE)?.value;
  jar.delete({ name: FLOW_COOKIE, path: "/api/auth" });
  const user = await currentUser();
  if (!user || user.role !== "owner") return NextResponse.redirect(`${baseUrl()}/login`);
  let flow: { p: string; s: string; v: string; u: string };
  try { flow = JSON.parse(raw ?? ""); } catch { return back("error=sign_in_expired"); }
  if (flow.p !== provider || flow.u !== user.id || url.searchParams.get("state") !== flow.s) return back("error=state_mismatch");
  if (url.searchParams.get("error")) return back(`error=${encodeURIComponent(url.searchParams.get("error")!.slice(0, 60))}`);
  const code = url.searchParams.get("code");
  if (!code) return back("error=missing_code");
  if (!process.env.TOKEN_ENCRYPTION_KEY) return back("error=server_missing_encryption_key");
  const key = loadKey(process.env.TOKEN_ENCRYPTION_KEY);
  const keyId = process.env.TOKEN_ENCRYPTION_KEY_ID || "k1";
  const client = await db().connect();
  try {
    const r = provider === "tiktok"
      ? await completeTikTokSignIn(client, tiktokConfig()!, code, flow.v, key, keyId)
      : await completeGoogleSignIn(client, googleConfig()!, code, flow.v, key, keyId);
    return back(`connected=${r.platform}`);
  } catch (e) {
    console.error(`oauth ${provider} failed: ${describe(e)}`);
    return back(`error=${provider}_exchange_failed`);
  } finally {
    client.release();
  }
}
