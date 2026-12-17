/**
 * Archives content items for the owner, the same way "Move to another state" does on the item's page: one transition to
 * repurpose_or_archived per item, recorded with the owner as the actor and the given reason (the database checks it).
 * Used by the "Production archive content" workflow. Reads lines "SAIF-000123|reason" from stdin.
 */
import pg from "pg";

const input = await new Promise<string>((res) => { let s = ""; process.stdin.on("data", (d) => (s += d)); process.stdin.on("end", () => res(s)); });
const rows = input.split(/[\n;]+/).map((l) => l.trim()).filter(Boolean).map((l) => {
  const [code = "", ...rest] = l.split("|").map((x) => x.trim());
  return { code: code.toUpperCase(), reason: rest.join("|").slice(0, 500) };
});
if (!rows.length || rows.length > 20) { console.error("Give 1 to 20 items"); process.exit(1); }
if (rows.some((r) => !/^SAIF-\d{6}$/.test(r.code) || !r.reason)) { console.error('Each line needs "SAIF-000123|reason"'); process.exit(1); }

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const owner = (await pool.query("SELECT id FROM app_users WHERE role = 'owner' ORDER BY created_at LIMIT 1")).rows[0];
if (!owner) { console.error("No owner account"); process.exit(1); }
let done = 0;
for (const r of rows) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const mc = (await c.query("SELECT id, lifecycle_state::text AS s, working_title FROM master_contents WHERE master_code = $1 FOR UPDATE", [r.code])).rows[0];
    if (!mc) throw new Error("not found");
    if (mc.s === "repurpose_or_archived") throw new Error("already archived");
    await c.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, 'repurpose_or_archived', $2, $3)", [mc.id, owner.id, r.reason]);
    await c.query("COMMIT");
    done++;
    console.log(`archived ${r.code} "${mc.working_title ?? ""}" (was ${mc.s})`);
  } catch (e) {
    await c.query("ROLLBACK");
    console.log(`skipped  ${r.code}: ${(e as Error).message}`);
  } finally { c.release(); }
}
console.log(`${done} archived of ${rows.length}`);
await pool.end();
