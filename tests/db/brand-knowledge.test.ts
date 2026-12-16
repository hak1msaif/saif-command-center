import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentKnowledge, decideEntry, guessCategory, importDocument, retireEntry, splitDocument, writeVersion } from "../../src/brand/knowledge.ts";
import { expectDbError, freshDb } from "./helpers.ts";

// Directive section 17: nothing reaches an agent unless the owner approved that exact version for it; private stays private.

let db: pg.Client;
let owner: { id: string; role: string }, admin: { id: string; role: string };
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const tx = async <T>(fn: () => Promise<T>) => { await db.query("BEGIN"); try { const r = await fn(); await db.query("COMMIT"); return r; } catch (e) { await db.query("ROLLBACK"); throw e; } };

const DOC = `SAIF MEDIA / OWNER ARCHIVE
PRIVATE — DO NOT SHARE THIS FULL ARCHIVE
Owner-only context.

SAIF MEDIA / POSITIONING                                AUTHORIZED INTERNAL USE
21 years old, 500+ students. "See you at the top."

SAIF MEDIA / POSITIONING                                AUTHORIZED INTERNAL USE
Second page of positioning.

## Forbidden topics
No earnings guarantees.
`;

beforeAll(async () => {
  db = await freshDb();
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Owner','owner') RETURNING id")).id, role: "owner" };
  admin = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@example.com','Ops','admin') RETURNING id")).id, role: "admin" };
});
afterAll(async () => { await db?.end(); });

describe("brand knowledge", () => {
  it("splits documents at their headings and joins repeated page headers", () => {
    const s = splitDocument(DOC);
    expect(s.map((x) => x.title)).toEqual(["Owner Archive", "Positioning", "Forbidden topics"]);
    expect(s[0]!.flaggedPrivate).toBe(true);
    expect(s[1]!.body).toContain("Second page");
    expect(guessCategory("Forbidden topics")).toBe("forbidden_topic");
  });

  it("imports everything as private drafts that no agent can read", async () => {
    const r = await tx(() => importDocument(db, owner.id, DOC, "Test Archive"));
    expect(r).toMatchObject({ sections: 3, created: 3, flaggedPrivate: 1 });
    expect(await agentKnowledge(db, "editorial_director")).toEqual([]);
    const again = await tx(() => importDocument(db, owner.id, DOC, "Test Archive"));
    expect(again).toMatchObject({ created: 0, unchanged: 3 });
    const rows = (await db.query("SELECT visibility::text, status FROM brand_memory_entries")).rows;
    expect(rows.every((x) => x.visibility === "owner_only" && x.status === "draft")).toBe(true);
  });

  it("shares only what the owner approved, with whom he approved it", async () => {
    await expectDbError(tx(() => decideEntry(db, admin, "test-archive/positioning", 1, { kind: "all" })), /Only the owner/);
    await tx(() => decideEntry(db, owner, "test-archive/positioning", 1, { kind: "all" }));
    await tx(() => decideEntry(db, owner, "test-archive/forbidden-topics", 1, { kind: "some", agents: ["editorial_director"] }));
    await tx(() => decideEntry(db, owner, "test-archive/owner-archive", 1, { kind: "private" }));
    expect((await agentKnowledge(db, "editorial_director")).map((k) => k.title).sort()).toEqual(["Forbidden topics", "Positioning"]);
    expect((await agentKnowledge(db, "intelligence_director")).map((k) => k.title)).toEqual(["Positioning"]);
    // The database refuses approval by anyone but the owner, even bypassing the app.
    await expectDbError(db.query("UPDATE brand_memory_entries SET status='approved', approved_by=$1, approved_at=now() WHERE entry_key='test-archive/owner-archive'", [admin.id]), /only the owner/);
  });

  it("keeps text immutable: an edit is a new draft version that hides the entry until re-approved", async () => {
    await expectDbError(db.query("UPDATE brand_memory_entries SET body = 'x' WHERE entry_key = 'test-archive/positioning'"), /immutable/);
    await expectDbError(db.query("DELETE FROM brand_memory_entries"), /permanent/);
    const v = await tx(() => writeVersion(db, admin.id, "test-archive/positioning", { title: "Positioning", category: "positioning", body: "22 years old now." }));
    expect(v).toEqual({ created: true, version: 2 });
    expect((await agentKnowledge(db, "editorial_director")).map((k) => k.title)).toEqual(["Forbidden topics"]);
    await expectDbError(tx(() => decideEntry(db, owner, "test-archive/positioning", 1, { kind: "all" })), /changed/);
    await tx(() => decideEntry(db, owner, "test-archive/positioning", 2, { kind: "all" }));
    const k = (await agentKnowledge(db, "editorial_director")).find((x) => x.title === "Positioning")!;
    expect(k).toMatchObject({ version: 2, body: "22 years old now.", sourceDoc: "Test Archive" });
    expect(k.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Number((await one("SELECT count(*) FROM brand_memory_entries WHERE entry_key = 'test-archive/positioning'")).count)).toBe(2);
  });

  it("retires entries out of every agent's view, and audits each step", async () => {
    await tx(() => retireEntry(db, owner, "test-archive/forbidden-topics"));
    expect((await agentKnowledge(db, "editorial_director")).map((k) => k.title)).toEqual(["Positioning"]);
    const actions = (await db.query("SELECT action FROM audit_log WHERE subject_type = 'brand_entry' ORDER BY id")).rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["brand_entry_imported", "brand_entry_decided", "brand_entry_edited", "brand_entry_retired"]));
  });
});
