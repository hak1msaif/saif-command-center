/**
 * Saves the production targets as the owner, the same way "Approve these targets" in Settings does (same checks, same
 * audit entry), plus an audit note naming who confirmed them. Used by the "Production targets save" workflow.
 * Reads two lines from stdin: the targets as "min-max/variants/youtubeLongPerWeek" (e.g. "4-6/3/1"), then the note (required).
 */
import pg from "pg";
import { parseTargets, saveTargets, getTargets } from "../src/metrics/targets.ts";

const input = await new Promise<string>((res) => { let s = ""; process.stdin.on("data", (d) => (s += d)); process.stdin.on("end", () => res(s)); });
const [targetsLine = "", ...noteLines] = input.split("\n");
const m = /^\s*(\d+)\s*-\s*(\d+)\s*\/\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(targetsLine);
const note = noteLines.join(" ").trim().slice(0, 500);
if (!m) { console.error('TARGETS must look like "4-6/3/1"'); process.exit(1); }
if (!note) { console.error("NOTE is required (who confirmed these targets and where)"); process.exit(1); }
const p = parseTargets({ originalsPerDayMin: Number(m[1]), originalsPerDayMax: Number(m[2]), variantsPerOriginal: Number(m[3]), youtubeLongPerWeek: Number(m[4]) });
if (!p.ok) { console.error(p.error); process.exit(1); }

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const owner = (await pool.query("SELECT id, role FROM app_users WHERE role = 'owner' ORDER BY created_at LIMIT 1")).rows[0];
if (!owner) { console.error("No owner account"); process.exit(1); }
const before = await getTargets(pool);
await saveTargets(pool, owner, p.targets);
await pool.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'targets_confirmed_note', 'app_settings', 'production_targets', $2)",
  [owner.id, JSON.stringify({ note, via: "Production targets save workflow" })]);
const after = await getTargets(pool);
console.log("before:", JSON.stringify(before));
console.log("after: ", JSON.stringify(after));
await pool.end();
