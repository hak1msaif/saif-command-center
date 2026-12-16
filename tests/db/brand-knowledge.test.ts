import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentKnowledge, applyPermissions, decideEntry, guessCategory, importDocument, parseAccess, retireEntry, retireImport, roleAgents, splitDocument, writeVersion, type Slug } from "../../src/brand/knowledge.ts";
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

// Dec 16: bulk approval with recommended agent permissions read from each imported Markdown section.
const MD = `# Positioning
**Recommended access:** Chief Creative Director, Editorial Director

Hakim teaches closing.

## Voice
- Access: all agents except Publishing Agent
Direct, no hype.

## Owner notes
PRIVATE - do not share.
Recommended access: all agents

## Claims
Access: the marketing people
500+ students.

## Pillars
Three pillars.

## Chats
Recommended access: Your AI chats, Grok
For the connector.
`;

describe("recommended permissions and bulk approval", () => {
  const key = (t: string) => `md-brief/${t}`;
  const rec = async (k: string) => one("SELECT recommendation_status AS s, recommended_agents AS a, recommendation_note AS n, body FROM brand_memory_entries WHERE entry_key = $1 AND is_current", [key(k)]);

  it("reads access lines, removes clean ones from the text, and defaults to private when missing or unclear", async () => {
    expect(parseAccess("Editorial Director only")).toMatchObject({ status: "recommended", agents: ["editorial_director"] });
    expect(parseAccess("Claude")).toMatchObject({ status: "recommended", agents: ["editorial_director"] }); // the team calls agents by model
    expect(parseAccess("the marketing people")).toMatchObject({ status: "ambiguous", agents: [] });
    expect(parseAccess("private, Editorial Director")).toMatchObject({ status: "ambiguous" });
    const r = await tx(() => importDocument(db, owner.id, MD, "MD Brief"));
    expect(r).toMatchObject({ sections: 6, created: 6, recommended: 3, ambiguous: 2, missing: 1 });
    expect(await rec("positioning")).toMatchObject({ s: "recommended", a: ["creative_director", "editorial_director"], body: "Hakim teaches closing." });
    expect(await rec("voice")).toMatchObject({ s: "recommended", a: ["creative_director", "editorial_director", "intelligence_director"], body: "Direct, no hype." });
    expect(await rec("owner-notes")).toMatchObject({ s: "ambiguous", a: [] }); // private in the source beats a recommendation
    expect((await rec("claims")).body).toContain("Access: the marketing people"); // an unreadable line stays in the text
    expect(await rec("pillars")).toMatchObject({ s: "none", a: [] });
    expect(await rec("chats")).toMatchObject({ s: "recommended", a: ["intelligence_director", "ai_chats"] });
    // A recommendation grants nothing by itself.
    expect((await agentKnowledge(db, "creative_director")).filter((k) => k.sourceDoc === "MD Brief")).toEqual([]);
    await expectDbError(db.query("UPDATE brand_memory_entries SET recommended_agents = '{publishing_agent}', recommendation_status = 'recommended' WHERE entry_key = $1", [key("pillars")]), /immutable/);
    expect(roleAgents("biography")).toEqual([]);
    expect(roleAgents("forbidden_topic")).toEqual(["creative_director", "editorial_director", "publishing_agent"]);
  });

  it("applies a whole reviewed plan in one decision, per exact version, and logs it", async () => {
    const v = async (k: string) => (await one("SELECT version FROM brand_memory_entries WHERE entry_key = $1 AND is_current", [key(k)])).version as number;
    const plan = [
      { key: key("positioning"), version: await v("positioning"), agents: ["creative_director", "editorial_director"] },
      { key: key("voice"), version: await v("voice"), agents: ["editorial_director"] }, // override
      { key: key("owner-notes"), version: await v("owner-notes"), agents: [] },
      { key: key("pillars"), version: await v("pillars"), agents: [] },
    ];
    await expectDbError(tx(() => applyPermissions(db, admin, plan)), /Only the owner/);
    const s = await tx(() => applyPermissions(db, owner, plan));
    expect(s).toMatchObject({ applied: 4, shared: 2, madePrivate: 2, unchanged: 0, followedRecommendation: 3, overrides: 1, perAgent: { creative_director: 1, editorial_director: 2 } });
    expect((await agentKnowledge(db, "editorial_director")).filter((k) => k.sourceDoc === "MD Brief").map((k) => k.title).sort()).toEqual(["Positioning", "Voice"]);
    expect((await agentKnowledge(db, "intelligence_director")).filter((k) => k.sourceDoc === "MD Brief")).toEqual([]);
    const batch = await one("SELECT detail FROM audit_log WHERE action = 'brand_permissions_applied' ORDER BY id DESC LIMIT 1");
    expect(batch.detail).toMatchObject({ applied: 4, overrides: 1 });
    const per = (await db.query("SELECT detail FROM audit_log WHERE action = 'brand_entry_decided' AND detail->>'batch' = $1", [s.batch])).rows;
    expect(per).toHaveLength(4);
    expect(per.find((r) => r.detail.audience.agents?.[0] === "editorial_director" && r.detail.audience.agents.length === 1).detail.followed_recommendation).toBe(false);
    // Re-applying the same plan leaves approved entries alone.
    expect(await tx(() => applyPermissions(db, owner, plan))).toMatchObject({ applied: 0, unchanged: 4 });
  });

  it("applies nothing if any entry changed since the review", async () => {
    const before = await one("SELECT version FROM brand_memory_entries WHERE entry_key = $1 AND is_current", [key("claims")]);
    const chats = await one("SELECT version FROM brand_memory_entries WHERE entry_key = $1 AND is_current", [key("chats")]);
    await tx(() => writeVersion(db, admin.id, key("claims"), { title: "Claims", category: "approved_claim", body: "600+ students." }));
    const plan = [{ key: key("chats"), version: chats.version, agents: ["ai_chats"] }, { key: key("claims"), version: before.version, agents: ["editorial_director"] }];
    await expectDbError(tx(() => applyPermissions(db, owner, plan)), /changed since you opened the review.*Nothing was applied/);
    expect((await one("SELECT status FROM brand_memory_entries WHERE entry_key = $1 AND is_current", [key("chats")])).status).toBe("draft");
    // An edit keeps the source's recommendation on the new version.
    expect((await rec("claims")).s).toBe("ambiguous");
    await expectDbError(tx(() => applyPermissions(db, owner, [{ key: key("chats"), version: chats.version, agents: ["root"] }])), /Unknown agent/);
  });
});

// Hakim, Dec 16: shorthand model names mean the agents; SAIF Studio never gets the archive; restricted stays private.
describe("shorthand names and SAIF Studio", () => {
  it("reads ChatGPT / Claude / Grok, yes-no marks, and never grants SAIF Studio", () => {
    expect(parseAccess("ChatGPT, Claude, Grok")).toMatchObject({ status: "recommended", agents: ["creative_director", "editorial_director", "intelligence_director"] });
    expect(parseAccess("ChatGPT ✓, Claude ✓, Grok ✗")).toMatchObject({ agents: ["creative_director", "editorial_director"] });
    expect(parseAccess("ChatGPT: yes; Claude: no; Grok: yes")).toMatchObject({ agents: ["creative_director", "intelligence_director"] });
    const s = parseAccess("ChatGPT, Claude, Grok, SAIF Studio");
    expect(s.agents).toEqual(["creative_director", "editorial_director", "intelligence_director"]);
    expect(s.note).toMatch(/SAIF Studio noted but not given access/);
    expect(parseAccess("SAIF Studio")).toMatchObject({ status: "private", agents: [] });
    expect(parseAccess("Owner only")).toMatchObject({ status: "private" });
  });

  it("a 24-entry pack gives ChatGPT 24, Claude 21, Grok 18, and keeps restricted sections private (synthetic pack)", async () => {
    const sec = (i: number, access: string, extra = "") => `## Entry ${String(i).padStart(2, "0")}\nRecommended access: ${access}\n${extra}Text of entry ${i}.\n`;
    const parts: string[] = [];
    for (let i = 1; i <= 18; i++) parts.push(sec(i, i % 3 === 0 ? "ChatGPT, Claude, Grok, SAIF Studio" : "ChatGPT, Claude, Grok"));
    for (let i = 19; i <= 21; i++) parts.push(sec(i, "ChatGPT, Claude"));
    for (let i = 22; i <= 24; i++) parts.push(sec(i, "ChatGPT"));
    parts.push(sec(25, "Owner only"), sec(26, "ChatGPT, Claude, Grok", "PRIVATE - do not share.\n"), sec(27, "SAIF Studio"));
    const r = await tx(() => importDocument(db, owner.id, parts.join("\n"), "Synthetic 24"));
    expect(r).toMatchObject({ sections: 27, recommended: 24 });
    const rows = (await db.query("SELECT entry_key, version, recommended_agents AS a, recommendation_status AS s FROM brand_memory_entries WHERE source_doc = 'Synthetic 24' AND is_current ORDER BY entry_key")).rows;
    const count = (slug: string) => rows.filter((x) => x.a.includes(slug)).length;
    expect([count("creative_director"), count("editorial_director"), count("intelligence_director"), count("publishing_agent"), count("ai_chats")]).toEqual([24, 21, 18, 0, 0]);
    expect(rows.filter((x) => x.s !== "recommended").map((x) => x.entry_key.split("/")[1])).toEqual(["entry-25", "entry-26", "entry-27"]);
    // Approve exactly as recommended in one decision; restricted ones approved as private.
    const s = await tx(() => applyPermissions(db, owner, rows.map((x) => ({ key: x.entry_key, version: x.version, agents: x.a }))));
    expect(s).toMatchObject({ applied: 27, shared: 24, madePrivate: 3, overrides: 0, perAgent: { creative_director: 24, editorial_director: 21, intelligence_director: 18 } });
    const mine = async (slug: string) => (await agentKnowledge(db, slug)).filter((k) => k.sourceDoc === "Synthetic 24").length;
    expect([await mine("creative_director"), await mine("editorial_director"), await mine("intelligence_director"), await mine("publishing_agent")]).toEqual([24, 21, 18, 0]);
  });

  // The access lines are written the way the Chief Creative Director's import file writes them (the file itself is not
  // committed): a plural "directors" list, a trailing sentence after the value, and an editor named after a semicolon.
  it("reads the Chief Creative Director's access-line style: 24 / 21 / 18 and the editor only noted", async () => {
    const lines = [
      ...Array(14).fill("Recommended access: all agents. Internal only."),
      ...Array(5).fill("Recommended access: creative and editorial directors. Preparation only."),
      "Recommended access: creative and editorial directors; authorized editor when available. Proposed style, not final approval.",
      ...Array(3).fill("Recommended access: creative and intelligence directors. Internal only; not live data."),
      "Recommended access: creative, intelligence and editorial directors. Internal methods; not instructions to publish.",
    ];
    const doc = lines.map((l, i) => `# ${i + 1}. Section ${i + 1}\n\nBody of section ${i + 1}.\n\n${l}\n`).join("\n");
    const secs = splitDocument(doc);
    expect(secs).toHaveLength(24);
    expect(secs.every((x) => x.recommendation.status === "recommended" && !x.flaggedPrivate)).toBe(true);
    const n = (slug: Slug) => secs.filter((x) => x.recommendation.agents.includes(slug)).length;
    expect([n("creative_director"), n("editorial_director"), n("intelligence_director"), n("publishing_agent"), n("ai_chats")]).toEqual([24, 21, 18, 0, 0]);
    expect(secs[19]!.recommendation.note).toMatch(/authorized editor when available noted but not given access/);
    // The guidance after the access value stays in the entry; the access line itself is removed.
    expect(secs[0]!.body).toMatch(/Internal only\./);
    expect(secs[0]!.body).not.toMatch(/Recommended access/);
    expect(secs[20]!.body).toMatch(/Internal only; not live data\./);
    // "All agents" means the three working agents, never the Publishing Agent or SAIF Studio.
    expect(parseAccess("all agents").agents).toEqual(["creative_director", "editorial_director", "intelligence_director"]);
    expect(parseAccess("authorized editor when available")).toMatchObject({ status: "private", agents: [] });
    // An access line inside a section the source marks private never shares it.
    expect(splitDocument("# Money (private)\n\nRecommended access: all agents.\n\nFigures.")[0]!.recommendation).toMatchObject({ status: "ambiguous", agents: [] });
    expect(splitDocument("# Notes\n\nPRIVATE - do not share.\n\nRecommended access: ChatGPT, Claude.")[0]!.recommendation.agents).toEqual([]);
  });
});

describe("retire a whole import", () => {
  it("retires only the drafts of one source, needs the owner and the count they saw, and logs it", async () => {
    const doc = ["# Alpha\nRecommended access: ChatGPT\nA.", "# Beta\nB.", "# Gamma\nRecommended access: Claude\nC."].join("\n\n");
    await tx(() => importDocument(db, owner.id, doc, "Old import"));
    await tx(() => importDocument(db, owner.id, "# Other\nO.", "Keep me"));
    const g = await one("SELECT entry_key, version FROM brand_memory_entries WHERE source_doc = 'Old import' AND title = 'Gamma' AND is_current");
    await tx(() => applyPermissions(db, owner, [{ key: g.entry_key, version: g.version, agents: ["editorial_director"] }]));
    await expectDbError(tx(() => retireImport(db, admin, "Old import", 2)), /Only the owner/);
    await expectDbError(tx(() => retireImport(db, owner, "Old import", 3)), /now has 2 drafts, not 3.*Nothing was retired/);
    expect(await tx(() => retireImport(db, owner, "Old import", 2))).toMatchObject({ retired: 2, approvedKept: 1 });
    const st = (await db.query("SELECT source_doc, title, status FROM brand_memory_entries WHERE source_doc IN ('Old import','Keep me') AND is_current ORDER BY title")).rows;
    expect(st.map((r) => `${r.title}:${r.status}`)).toEqual(["Alpha:retired", "Beta:retired", "Gamma:approved", "Other:draft"]);
    // What agents read is unchanged.
    expect((await agentKnowledge(db, "editorial_director")).filter((k) => k.sourceDoc === "Old import").map((k) => k.title)).toEqual(["Gamma"]);
    expect((await one("SELECT detail FROM audit_log WHERE action = 'brand_import_retired' ORDER BY id DESC LIMIT 1")).detail).toMatchObject({ retired: 2, approvedKept: 1 });
    expect(Number((await one("SELECT count(*) FROM audit_log WHERE action = 'brand_entry_retired' AND detail->>'source' = 'Old import'")).count)).toBe(2);
    await expectDbError(tx(() => retireImport(db, owner, "Old import", 0)), /no drafts left/);
  });
});
