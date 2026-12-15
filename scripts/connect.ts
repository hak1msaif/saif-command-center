/**
 * One-time sign-in for TikTok or YouTube on the owner's machine. Opens nothing by itself: prints the consent URL,
 * listens on localhost:3000 for the redirect, then stores the tokens ENCRYPTED in the database. Tokens are never printed.
 *   npm run connect -- tiktok     (needs TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET)
 *   npm run connect -- youtube    (needs GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET)
 * Always: DATABASE_URL, TOKEN_ENCRYPTION_KEY (base64, 32 bytes), optional TOKEN_ENCRYPTION_KEY_ID.
 */
import { createServer } from "node:http";
import pg from "pg";
import { describe } from "../src/connectors/http.js";
import { type TokenSet, ensureIntegration, makeCodeVerifier, saveTokens } from "../src/connectors/oauth.js";
import { TikTokClient, exchangeTikTokCode, tiktokAuthorizeUrl } from "../src/connectors/tiktok.js";
import { YouTubeClient, exchangeGoogleCode, googleAuthorizeUrl } from "../src/connectors/youtube.js";
import { loadKey } from "../src/security/crypto.js";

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
  let tokens: TokenSet;
  let accountId: string;
  if (tiktok) {
    tokens = await exchangeTikTokCode(tiktok, code, verifier);
    const u = await new TikTokClient(tokens.accessToken).user();
    accountId = (await db.query(
      `INSERT INTO social_accounts (platform, platform_account_id, handle, display_name, account_type) VALUES ('tiktok',$1,$2,$3,'personal')
       ON CONFLICT (platform, platform_account_id) DO UPDATE SET handle=EXCLUDED.handle RETURNING id`,
      [u.open_id, (u.username as string) ?? u.open_id, (u.display_name as string) ?? null],
    )).rows[0].id;
    const id = await ensureIntegration(db, accountId, "tiktok_display", "v2");
    await saveTokens(db, id, tokens, key, keyId);
    return `TikTok @${u.username ?? u.open_id} connected (scopes: ${tokens.scopes.join(", ")}; refresh valid until ${tokens.refreshExpiresAt?.toISOString().slice(0, 10)})`;
  }
  tokens = await exchangeGoogleCode(google!, code, verifier);
  if (!tokens.refreshToken) throw new Error("Google returned no refresh token; remove the app's access at myaccount.google.com/permissions and retry");
  const ch = await new YouTubeClient(tokens.accessToken).myChannel();
  accountId = (await db.query(
    `INSERT INTO social_accounts (platform, platform_account_id, handle, display_name, account_type) VALUES ('youtube',$1,$2,$3,'creator')
     ON CONFLICT (platform, platform_account_id) DO UPDATE SET handle=EXCLUDED.handle, display_name=EXCLUDED.display_name RETURNING id`,
    [ch.id, ch.customUrl ?? ch.id, ch.title],
  )).rows[0].id;
  for (const provider of ["youtube_data", "youtube_analytics"]) {
    const id = await ensureIntegration(db, accountId, provider, provider === "youtube_data" ? "v3" : "v2");
    await saveTokens(db, id, tokens, key, keyId);
  }
  return `YouTube channel "${ch.title}" connected (scopes: ${tokens.scopes.join(", ")}). Note: while the Google project is in Testing, sign-in lasts 7 days.`;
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
