import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.ts";
import { TEST_DB, expectDbError, freshDb } from "./helpers.ts";

let db: pg.Client;
let owner: string, editor: string;

const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0];
const state = async (id: string) => (await one("SELECT lifecycle_state FROM master_contents WHERE id = $1", [id])).lifecycle_state;
const move = (id: string, to: string, reason: string | null = null, user = owner) =>
  db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, $2, $3, $4)", [id, to, user, reason]);
const newContent = async (workflow = "short_form") => {
  const id = (await one("INSERT INTO master_contents (working_title, workflow) VALUES ('Test concept', $1) RETURNING id", [workflow])).id;
  await move(id, "idea_submitted");
  return id as string;
};
const addScript = async (id: string, version: number, body: string) => {
  const s = await one("INSERT INTO scripts (master_content_id, version, body, hooks) VALUES ($1, $2, $3, '[{\"label\":\"A\",\"text\":\"Hook\"}]') RETURNING id, content_sha256", [id, version, body]);
  await db.query("UPDATE master_contents SET current_script_id = $1 WHERE id = $2", [s.id, id]);
  return s as { id: string; content_sha256: string };
};
const addFootage = async (id: string) => {
  const a = (await one("INSERT INTO creative_assets (master_content_id, kind, storage_uri) VALUES ($1, 'raw_footage', 's3://saif-media/raw/test.mov') RETURNING id", [id])).id;
  await db.query("INSERT INTO takes (master_content_id, name, asset_id) VALUES ($1, 'Take 1', $2)", [id, a]);
};
// A final edit is approved by the exact file: an asset with a sha256, approved with that hash (stricter gate since 0008).
const finalAsset = async (id: string, sha = "f".repeat(64)) => {
  const a = (await one("INSERT INTO creative_assets (master_content_id, kind, storage_uri, sha256) VALUES ($1, 'final_master', 's3://saif-media/final.mp4', $2) RETURNING id", [id, sha])).id;
  return { id: a as string, sha };
};
const approve = (content: string, type: string, subject: string, hash: string, decision = "approved", by = owner) =>
  db.query("INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, master_content_id, decided_at) VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())",
    [type, subject, hash, decision, by, content]);

beforeAll(async () => {
  db = await freshDb();
  owner = (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com', 'Owner', 'owner') RETURNING id")).id;
  editor = (await one("INSERT INTO app_users (email, display_name, role) VALUES ('e@example.com', 'Editor', 'editor') RETURNING id")).id;
});
afterAll(async () => { await db?.end(); });

describe("content lifecycle", () => {
  it("starts untracked and records the first transition", async () => {
    await expectDbError(db.query("INSERT INTO master_contents (working_title, lifecycle_state) VALUES ('x', 'script_approved')"), /starts untracked/);
    const id = await newContent();
    expect(await state(id)).toBe("idea_submitted");
    const t = (await db.query("SELECT from_state, to_state FROM content_transitions WHERE master_content_id = $1", [id])).rows;
    expect(t).toEqual([{ from_state: null, to_state: "idea_submitted" }]);
  });

  it("changes state only through transitions, which are append-only", async () => {
    const id = await newContent();
    await expectDbError(db.query("UPDATE master_contents SET lifecycle_state = 'published' WHERE id = $1", [id]), /only through content_transitions/);
    await expectDbError(db.query("UPDATE content_transitions SET reason = 'x' WHERE master_content_id = $1", [id]), /append-only/);
    await expectDbError(db.query("DELETE FROM content_transitions WHERE master_content_id = $1", [id]), /append-only/);
    await expectDbError(db.query("INSERT INTO content_transitions (master_content_id, to_state) VALUES ($1, 'research_underway')", [id]), /check/);
  });

  it("blocks the script gate until the owner approves the exact current version", async () => {
    const id = await newContent();
    await move(id, "script_in_progress");
    await expectDbError(move(id, "script_ready_for_review"), /no script version/);
    const v1 = await addScript(id, 1, "## Hook\nLine one");
    await move(id, "script_ready_for_review");
    await expectDbError(move(id, "ready_to_record"), /approval gate: script_approved/);
    await approve(id, "script_version", v1.id, v1.content_sha256, "approved", editor);
    await expectDbError(move(id, "script_approved"), /approval gate/);           // not the owner
    await approve(id, "script_version", v1.id, "0".repeat(64));
    await expectDbError(move(id, "script_approved"), /approval gate/);           // wrong hash
    await approve(id, "script_version", v1.id, v1.content_sha256);
    await move(id, "ready_to_record");                                           // crosses the gate
    expect(await state(id)).toBe("ready_to_record");
    await expectDbError(addScript(id, 2, "sneaky edit"), /locked at ready_to_record/);
  });

  it("needs a fresh approval after a revision, and honours revocation", async () => {
    const id = await newContent();
    await move(id, "script_in_progress");
    const v1 = await addScript(id, 1, "first");
    await approve(id, "script_version", v1.id, v1.content_sha256);
    await move(id, "script_approved");
    await expectDbError(move(id, "script_revisions_requested"), /needs a reason/);
    await expectDbError(move(id, "script_in_progress", "redo"), /cannot move back/);
    await move(id, "script_revisions_requested", "Hook too slow");
    await move(id, "script_in_progress", "Rewriting");
    const v2 = await addScript(id, 2, "second");
    await expectDbError(move(id, "script_approved"), /approval gate/);
    await approve(id, "script_version", v2.id, v2.content_sha256);
    await approve(id, "script_version", v2.id, v2.content_sha256, "revoked");
    await expectDbError(move(id, "script_approved"), /approval gate/);
    await approve(id, "script_version", v2.id, v2.content_sha256);
    await move(id, "script_approved");
    expect(await state(id)).toBe("script_approved");
  });

  it("enforces edit, trial and publication gates by workflow", async () => {
    const short = await newContent("short_form");
    const v = await addScript(short, 1, "x");
    await approve(short, "script_version", v.id, v.content_sha256);
    await expectDbError(move(short, "edit_under_review"), /needs at least one uploaded take/);
    await addFootage(short);
    await move(short, "edit_under_review");
    await expectDbError(move(short, "final_edit_approved"), /final_asset/);
    const fa = await finalAsset(short);
    await approve(short, "final_asset", fa.id, "0".repeat(64));                  // hash isn't the file's
    await expectDbError(move(short, "final_edit_approved"), /final_asset/);
    await approve(short, "final_asset", fa.id, fa.sha);
    await move(short, "trials_awaiting_approval");
    await expectDbError(move(short, "trials_published"), /trial_experiment/);
    await approve(short, "trial_experiment", short, "h");
    await move(short, "distribution_decision_pending");
    await expectDbError(move(short, "published"), /main_distribution/);
    await approve(short, "main_distribution", short, "h");
    await move(short, "published");

    const long = await newContent("long_form");
    const lv = await addScript(long, 1, "y");
    await approve(long, "script_version", lv.id, lv.content_sha256);
    await addFootage(long);
    const lfa = await finalAsset(long);
    await approve(long, "final_asset", lfa.id, lfa.sha);
    await move(long, "final_edit_approved");
    await expectDbError(move(long, "trials_awaiting_approval"), /not part of the long_form workflow/);
    await approve(long, "main_distribution", long, "h");
    await move(long, "main_publication_approved");                               // no trial gate for long form
    await move(long, "repurpose_or_archived", "Done");
    expect(await state(long)).toBe("repurpose_or_archived");
  });

  it("lets a short-form original skip trials only when it never entered them (0018)", async () => {
    const id = await newContent("short_form");
    const v = await addScript(id, 1, "skip");
    await approve(id, "script_version", v.id, v.content_sha256);
    await addFootage(id);
    const fa = await finalAsset(id);
    await approve(id, "final_asset", fa.id, fa.sha);
    await move(id, "final_edit_approved");
    await approve(id, "main_distribution", id, "h");
    await move(id, "main_publication_approved");                                  // straight past the trial steps
    expect(await state(id)).toBe("main_publication_approved");

    const withExp = await newContent("short_form");
    const v2 = await addScript(withExp, 1, "exp");
    await approve(withExp, "script_version", v2.id, v2.content_sha256);
    await addFootage(withExp);
    const fa2 = await finalAsset(withExp);
    await approve(withExp, "final_asset", fa2.id, fa2.sha);
    await move(withExp, "final_edit_approved");
    await db.query("INSERT INTO trial_experiments (master_content_id, experiment_code, tested_variable) VALUES ($1, 'EXP-T-1', 'hook')", [withExp]);
    await approve(withExp, "main_distribution", withExp, "h");
    await expectDbError(move(withExp, "main_publication_approved"), /trial_experiment/);
  });

  it("keeps script versions and approvals permanent", async () => {
    const id = await newContent();
    const v = await addScript(id, 1, "keep");
    await expectDbError(db.query("UPDATE scripts SET body = 'changed' WHERE id = $1", [v.id]), /immutable/);
    await expectDbError(db.query("DELETE FROM scripts WHERE id = $1", [v.id]), /immutable/);
    await approve(id, "script_version", v.id, v.content_sha256);
    await expectDbError(db.query("DELETE FROM approvals WHERE subject_id = $1", [v.id]), /permanent/);
    await expectDbError(db.query("UPDATE master_contents SET current_script_id = $1 WHERE id = (SELECT id FROM master_contents WHERE id <> $2 LIMIT 1)", [v.id, id]), /belong to this content/);
  });

  it("rolls back cleanly and re-applies", async () => {
    // Footage uploads (0016) point at takes, so they roll back first, as they would on a real rollback.
    const down = await readFile(new URL("../../db/rollback/0016_media_uploads.down.sql", import.meta.url), "utf8")
      + await readFile(new URL("../../db/rollback/0007_content_lifecycle.down.sql", import.meta.url), "utf8");
    const c = new pg.Client({ connectionString: TEST_DB });
    await c.connect();
    try {
      await c.query("BEGIN");
      await c.query(down);
      await c.query("COMMIT");
      expect((await c.query("SELECT to_regclass('public.content_transitions') AS t")).rows[0].t).toBeNull();
    } finally { await c.end(); }
    expect(await migrate(TEST_DB)).toEqual(["0007_content_lifecycle", "0016_media_uploads"]);
  });
});
