/**
 * Create the dashboard owner account or reset its password. The password is read from a hidden prompt
 * (or OWNER_PASSWORD for non-interactive use) and is never printed or logged.
 *   npm run owner:set -- you@example.com "Display Name"
 */
import { createInterface } from "node:readline";
import pg from "pg";
import { MIN_PASSWORD_LENGTH, upsertOwner } from "../src/auth/auth.js";

const [email, name = "Owner"] = process.argv.slice(2);
if (!email || !process.env.DATABASE_URL) {
  console.error('usage: DATABASE_URL=… npm run owner:set -- <email> ["Display Name"]');
  process.exit(1);
}

function askHidden(q: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    out._writeToOutput = (s: string) => { if (s.includes(q)) out.output.write(s); };
    rl.question(q, (a) => { rl.close(); process.stdout.write("\n"); resolve(a); });
  });
}

const pw = process.env.OWNER_PASSWORD ?? (await askHidden(`Password (min ${MIN_PASSWORD_LENGTH} chars): `));
if (!process.env.OWNER_PASSWORD && (await askHidden("Repeat password: ")) !== pw) {
  console.error("Passwords do not match");
  process.exit(1);
}
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await upsertOwner(db, email, name, pw);
  console.log(`Owner account ready for ${email}. Existing sessions were signed out.`);
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.end();
}
