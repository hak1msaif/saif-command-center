import pg from "pg";

const g = globalThis as unknown as { __saifPool?: pg.Pool };

/** One pool per server process. Read-mostly dashboard queries. */
export function db(): pg.Pool {
  if (!g.__saifPool) {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
    g.__saifPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5, idleTimeoutMillis: 30_000 });
  }
  return g.__saifPool;
}
