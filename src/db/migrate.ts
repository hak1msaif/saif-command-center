import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "migrations");

/**
 * Applies every pending SQL migration in filename order. Each migration runs in its own
 * transaction and is recorded in schema_migrations, so re-running is a no-op.
 */
export async function migrate(connectionString: string, log: (m: string) => void = () => {}): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock(727274)");
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const exists = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ok");
    const done = new Set<string>();
    if (exists.rows[0]?.ok) {
      const r = await client.query<{ version: string }>("SELECT version FROM schema_migrations");
      r.rows.forEach((row) => done.add(row.version));
    }
    for (const file of files) {
      const version = file.replace(/\.sql$/, "");
      if (done.has(version)) continue;
      const sql = await readFile(join(MIGRATIONS_DIR, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
        await client.query("COMMIT");
        applied.push(version);
        log(`applied ${version}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${version} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => {});
    await client.end();
  }
  return applied;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  migrate(url, console.log)
    .then((a) => console.log(a.length ? `done (${a.length} applied)` : "up to date"))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
