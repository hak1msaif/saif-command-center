/**
 * Live Instagram sync. Reads credentials from the environment only; prints a summary with no secrets.
 *   DATABASE_URL, INSTAGRAM_ACCESS_TOKEN, [INSTAGRAM_USER_ID], [META_APP_ID], [META_APP_SECRET]
 *   npm run sync:instagram -- [--media 50] [--insights 25] [--refresh]
 */
import pg from "pg";
import { InstagramClient } from "../src/connectors/instagram.ts";
import { syncInstagram } from "../src/connectors/instagramSync.ts";
import { describe } from "../src/connectors/http.ts";

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const { DATABASE_URL, INSTAGRAM_ACCESS_TOKEN, META_APP_ID, META_APP_SECRET } = process.env;
const INSTAGRAM_USER_ID = process.env.INSTAGRAM_USER_ID || "17841404198468552";
if (!DATABASE_URL || !INSTAGRAM_ACCESS_TOKEN) {
  console.error("DATABASE_URL and INSTAGRAM_ACCESS_TOKEN are required");
  process.exit(1);
}
const db = new pg.Client({ connectionString: DATABASE_URL });
await db.connect();
try {
  const client = new InstagramClient({ token: INSTAGRAM_ACCESS_TOKEN, igUserId: INSTAGRAM_USER_ID, appId: META_APP_ID || undefined, appSecret: META_APP_SECRET || undefined });
  const summary = await syncInstagram(db, client, {
    mediaLimit: arg("media", 50), insightsLimit: arg("insights", 25), allowTokenRefresh: process.argv.includes("--refresh"),
  });
  console.log(JSON.stringify({ ok: true, tokenFlavor: client.flavor, ...summary }, null, 2));
  if (summary.token.refreshed) console.log("NOTE: token was refreshed; the new token is NOT persisted by this script.");
  const insightsBlocked = summary.insights.mediaQueried === 0 && summary.insights.failures.length > 0;
  if (insightsBlocked || summary.account.error) {
    console.log("DEGRADED: media sync worked but insights calls failed (see failures). Check the token's permissions.");
    process.exitCode = 2;
  }
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: describe(e) }, null, 2));
  process.exitCode = 1;
} finally {
  await db.end();
}
