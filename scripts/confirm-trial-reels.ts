/** Usage: DATABASE_URL=... npm run confirm:trials -- <handle> "<who confirmed, when>" */
import pg from "pg";
import { confirmHiddenReelsAsTrials } from "../src/importers/trialReels.ts";

const [handle, confirmedBy] = process.argv.slice(2);
if (!handle || !confirmedBy || !process.env.DATABASE_URL) {
  console.error('usage: confirm-trial-reels <handle> "<who confirmed, when>"');
  process.exit(1);
}
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  const acct = await db.query("SELECT id FROM social_accounts WHERE platform='instagram' AND lower(handle)=lower($1)", [handle]);
  if (acct.rowCount !== 1) throw new Error(`expected one Instagram account for ${handle}, found ${acct.rowCount}`);
  const r = await confirmHiddenReelsAsTrials(db, {
    socialAccountId: acct.rows[0].id, confirmedBy, note: "Owner confirmed that Reels hidden from the profile grid are Trial Reels",
  });
  console.log(JSON.stringify(r));
} finally {
  await db.end();
}
