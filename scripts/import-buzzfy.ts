/**
 * Usage: DATABASE_URL=... npm run import:buzzfy -- <dir> <handle> <pulledAtISO>
 * Example: npm run import:buzzfy -- /mnt/project-files/exports/buzzfy hak1msaif 2026-12-15T08:10:51Z
 */
import pg from "pg";
import { importBuzzfyInstagram } from "../src/importers/buzzfy.js";

const [dir, handle, pulledAt] = process.argv.slice(2);
if (!dir || !handle || !pulledAt || !process.env.DATABASE_URL) {
  console.error("usage: DATABASE_URL=... import-buzzfy <dir> <handle> <pulledAtISO>");
  process.exit(1);
}
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  const s = await importBuzzfyInstagram(db, {
    dir, handle, pulledAt: new Date(pulledAt),
    unreliableDays: { from: "2026-11-02", to: "2026-11-11" },
  });
  console.log(JSON.stringify(s, null, 2));
} finally {
  await db.end();
}
