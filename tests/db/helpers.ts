import pg from "pg";
import { migrate } from "../../src/db/migrate.js";

export const TEST_DB = process.env.TEST_DATABASE_URL ?? "postgres://saif:saif_dev@localhost:5432/saif_test";

/** Drops and recreates the public schema, then applies all migrations. */
export async function freshDb(): Promise<pg.Client> {
  const admin = new pg.Client({ connectionString: TEST_DB });
  await admin.connect();
  await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await admin.end();
  await migrate(TEST_DB);
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  return c;
}

export async function expectDbError(p: Promise<unknown>, re: RegExp) {
  let err: Error | undefined;
  try { await p; } catch (e) { err = e as Error; }
  if (!err) throw new Error(`expected error matching ${re}`);
  if (!re.test(err.message)) throw new Error(`error "${err.message}" did not match ${re}`);
}
