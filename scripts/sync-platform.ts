/**
 * Sync TikTok or YouTube using the encrypted tokens stored by `npm run connect`. Prints a summary, never tokens.
 *   npm run sync:tiktok  -- [--videos 50]
 *   npm run sync:youtube -- [--videos 50] [--analytics 10] [--days 28]
 */
import pg from "pg";
import { describe } from "../src/connectors/http.js";
import { TikTokClient, refreshTikTokToken } from "../src/connectors/tiktok.js";
import { syncTikTok } from "../src/connectors/tiktokSync.js";
import { freshAccessToken } from "../src/connectors/tokens.js";
import { YouTubeClient, refreshGoogleToken } from "../src/connectors/youtube.js";
import { syncYouTube } from "../src/connectors/youtubeSync.js";
import { loadKey } from "../src/security/crypto.js";

const platform = process.argv[2];
const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const env = process.env;
if (!env.DATABASE_URL || !env.TOKEN_ENCRYPTION_KEY || (platform !== "tiktok" && platform !== "youtube")) {
  console.error("usage: DATABASE_URL=… TOKEN_ENCRYPTION_KEY=… tsx scripts/sync-platform.ts tiktok|youtube");
  process.exit(1);
}
const key = loadKey(env.TOKEN_ENCRYPTION_KEY);
const keyId = env.TOKEN_ENCRYPTION_KEY_ID || "k1";
const db = new pg.Client({ connectionString: env.DATABASE_URL });
await db.connect();
try {
  const provider = platform === "tiktok" ? "tiktok_display" : "youtube_data";
  const rows = (await db.query(
    "SELECT i.id FROM platform_integrations i JOIN social_accounts a ON a.id=i.social_account_id WHERE i.provider=$1 AND a.is_owned AND i.access_token_enc IS NOT NULL",
    [provider],
  )).rows;
  if (!rows.length) throw new Error(`No connected ${platform} account: run \`npm run connect -- ${platform}\` first`);
  for (const { id } of rows) {
    if (platform === "tiktok") {
      const cfg = { clientKey: env.TIKTOK_CLIENT_KEY ?? "", clientSecret: env.TIKTOK_CLIENT_SECRET ?? "", redirectUri: env.TIKTOK_REDIRECT_URI || "http://localhost:3000/api/auth/tiktok/callback/" };
      const t = await freshAccessToken(db, id, key, keyId, (rt) => refreshTikTokToken(cfg, rt));
      console.log(JSON.stringify({ ok: true, ...(await syncTikTok(db, new TikTokClient(t.accessToken), { videoLimit: arg("videos", 50) })) }, null, 2));
    } else {
      const cfg = { clientId: env.GOOGLE_OAUTH_CLIENT_ID ?? "", clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? "", redirectUri: env.GOOGLE_REDIRECT_URI || "http://localhost:3000/api/auth/google/callback" };
      const t = await freshAccessToken(db, id, key, keyId, (rt) => refreshGoogleToken(cfg, rt));
      const s = await syncYouTube(db, new YouTubeClient(t.accessToken), { videoLimit: arg("videos", 50), analyticsLimit: arg("analytics", 10), analyticsDays: arg("days", 28) });
      console.log(JSON.stringify({ ok: true, ...s }, null, 2));
      if (s.analyticsFailures.length) process.exitCode = 2;
    }
  }
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: describe(e) }, null, 2));
  process.exitCode = 1;
} finally {
  await db.end();
}
