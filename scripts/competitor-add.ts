/**
 * Adds competitor accounts for the owner, the same way the Competitors page does (same checks, same audit entry), then asks
 * the worker for a read. Used by the "Production competitors add" workflow so the owner doesn't have to type each one.
 * Reads lines "Name|handle" or "Name|handle|youtube" from stdin. An account that is already tracked is skipped.
 */
import pg from "pg";
import { addCompetitor } from "../src/competitors/tracking.ts";

const input = await new Promise<string>((res) => { let s = ""; process.stdin.on("data", (d) => (s += d)); process.stdin.on("end", () => res(s)); });
const rows = input.split(/[\n;]+/).map((l) => l.trim()).filter(Boolean).map((l) => {
  const [name = "", handle = "", platform = "instagram"] = l.split("|").map((x) => x.trim());
  return { name, handle, platform: platform.toLowerCase() };
});
if (!rows.length || rows.length > 50) { console.error("Give 1 to 50 accounts"); process.exit(1); }

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const owner = (await pool.query("SELECT id, role FROM app_users WHERE role = 'owner' ORDER BY created_at LIMIT 1")).rows[0];
if (!owner) { console.error("No owner account"); process.exit(1); }
let added = 0;
for (const r of rows) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await addCompetitor(c, owner, { name: r.name, platform: r.platform, handle: r.handle, notes: "" });
    await c.query("COMMIT");
    added++;
    console.log(`added   ${r.platform}:${out.handle} (${r.name})`);
  } catch (e) {
    await c.query("ROLLBACK");
    console.log(`skipped ${r.platform}:${r.handle}: ${(e as Error).message}`);
  } finally { c.release(); }
}
if (added) await pool.query("INSERT INTO system_logs (service, level, message, context) VALUES ('web', 'info', 'sync requested', $1)", [JSON.stringify({ job: "competitors", by: "github-actions" })]);
console.log(`${added} added of ${rows.length}`);
await pool.end();
