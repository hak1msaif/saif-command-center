/**
 * One-time sign-in for TikTok or YouTube on the owner's machine. Opens nothing by itself: prints the consent URL,
 * listens on localhost:3000 for the redirect, then stores the tokens ENCRYPTED in the database. Tokens are never printed.
 *   npm run connect -- tiktok     (needs TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET)
 *   npm run connect -- youtube    (needs GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET)
 * Always: DATABASE_URL, TOKEN_ENCRYPTION_KEY (base64, 32 bytes), optional TOKEN_ENCRYPTION_KEY_ID.
 */
import { createServer } from "node:http";
import pg from "pg";
import { describe } from "../src/connectors/http.ts";
import { completeGoogleSignIn, completeTikTokSignIn } from "../src/connectors/connect.ts";
import { makeCodeVerifier } from "../src/connectors/oauth.ts";
import { tiktokAuthorizeUrl } from "../src/connectors/tiktok.ts";
import { googleAuthorizeUrl } from "../src/connectors/youtube.ts";
import { loadKey } from "../src/security/crypto.ts";

const platform = process.argv[2];
if (platform !== "tiktok" && platform !== "youtube") {
  console.error("usage: npm run connect -- tiktok|youtube");
  process.exit(1);
}
const env = process.env;
const need = (k: string) => {
  const v = env[k];
  if (!v) { console.error(`${k} is required`); process.exit(1); }
  return v;
};
const key = loadKey(need("TOKEN_ENCRYPTION_KEY"));
const keyId = env.TOKEN_ENCRYPTION_KEY_ID || "k1";
const db = new pg.Client({ connectionString: need("DATABASE_URL") });

const tiktok = platform === "tiktok" ? {
  clientKey: need("TIKTOK_CLIENT_KEY"), clientSecret: need("TIKTOK_CLIENT_SECRET"),
  redirectUri: env.TIKTOK_REDIRECT_URI || "http://localhost:3000/api/auth/tiktok/callback/",
} : undefined;
const google = platform === "youtube" ? {
  clientId: need("GOOGLE_OAUTH_CLIENT_ID"), clientSecret: need("GOOGLE_OAUTH_CLIENT_SECRET"),
  redirectUri: env.GOOGLE_REDIRECT_URI || "http://localhost:3000/api/auth/google/callback",
} : undefined;
const redirect = new URL((tiktok?.redirectUri ?? google?.redirectUri)!);
if (redirect.hostname !== "localhost" && redirect.hostname !== "127.0.0.1") {
  console.error(`This command handles localhost redirects only (got ${redirect.host}). Use the dashboard sign-in for hosted URLs.`);
  process.exit(1);
}

const verifier = makeCodeVerifier();
const { url, state } = tiktok ? tiktokAuthorizeUrl(tiktok, verifier) : googleAuthorizeUrl(google!, verifier);

async function finish(code: string): Promise<string> {
  await db.connect();
  if (tiktok) {
    const r = await completeTikTokSignIn(db, tiktok, code, verifier, key, keyId);
    return `TikTok ${r.label} connected (scopes: ${r.scopes.join(", ")}; sign-in valid until ${r.refreshExpiresAt?.toISOString().slice(0, 10)})`;
  }
  const r = await completeGoogleSignIn(db, google!, code, verifier, key, keyId);
  return `YouTube channel "${r.label}" connected (scopes: ${r.scopes.join(", ")}). While the Google project is in Testing, sign-in lasts 7 days.`;
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", `http://${req.headers.host}`);
  if (u.pathname.replace(/\/$/, "") !== redirect.pathname.replace(/\/$/, "")) { res.writeHead(404).end(); return; }
  const reply = (status: number, msg: string) => res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(msg);
  if (u.searchParams.get("state") !== state) return reply(400, "State mismatch: start the sign-in again.");
  const err = u.searchParams.get("error");
  if (err) { reply(400, `Sign-in was not completed: ${err}`); console.error(`Sign-in not completed: ${err}`); server.close(); return; }
  const code = u.searchParams.get("code");
  if (!code) return reply(400, "Missing code.");
  try {
    const msg = await finish(code);
    reply(200, `${msg}\nYou can close this tab.`);
    console.log(msg);
  } catch (e) {
    reply(500, "Sign-in failed. See the terminal.");
    console.error(`Sign-in failed: ${describe(e)}`);
    process.exitCode = 1;
  } finally {
    server.close();
    await db.end().catch(() => {});
  }
});
server.listen(Number(redirect.port || 80), "localhost", () => {
  console.log(`Open this link in your browser and approve access:\n\n${url}\n\nWaiting for the redirect on ${redirect.origin}${redirect.pathname} ...`);
});
setTimeout(() => { console.error("Timed out after 10 minutes."); process.exit(1); }, 10 * 60_000).unref();
