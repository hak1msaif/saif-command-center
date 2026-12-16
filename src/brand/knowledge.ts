import type pg from "pg";

/**
 * Brand Knowledge base (directive section 17). Entries are immutable numbered versions in brand_memory_entries.
 * Imports and edits always land as private drafts; only the owner's approval, with a chosen audience, lets an agent read one.
 * Agents read through agentKnowledge(), which uses the database function agent_brand_knowledge() and nothing else.
 */
type Db = pg.PoolClient | pg.Client;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export const CATEGORIES = [
  "biography", "life_story", "business_history", "accomplishment", "communication_style", "faith_philosophy",
  "creative_preference", "positioning", "audience", "content_pillar", "business_objective", "approved_claim",
  "story_restriction", "forbidden_topic", "brand_decision", "strategy", "operating_model", "other",
] as const;
export type Category = (typeof CATEGORIES)[number];
/** Who can be given an entry. "ai_chats" = Hakim's own Claude/ChatGPT chats through MCP; only entries ticked for it reach them. */
export const AGENT_SLUGS = ["creative_director", "editorial_director", "intelligence_director", "publishing_agent", "ai_chats"] as const;

export interface Section { title: string; body: string; flaggedPrivate: boolean }

const PRIVATE_MARK = /\b(private|owner[- ]only|do not share|confidential)\b/i;
const MAX_BODY = 20_000;

/**
 * Splits a plain-text or Markdown document into sections at its headings:
 *   "SAIF MEDIA / POSITIONING      AUTHORIZED INTERNAL USE"  (the brand documents' page headers), or "# Title" / "## Title".
 * Consecutive pages with the same header join into one section. Text before the first heading becomes "Introduction".
 */
export function splitDocument(text: string): Section[] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\f/g, "\n").split("\n");
  const out: Array<{ title: string; lines: string[] }> = [];
  let cur: { title: string; lines: string[] } = { title: "Introduction", lines: [] };
  const push = () => { if (cur.lines.join("").trim()) out.push(cur); };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const saif = line.match(/^\s*SAIF MEDIA\s*\/\s*(.+?)(?:\s{2,}.*)?$/);
    const md = line.match(/^\s{0,3}#{1,3}\s+(.+?)\s*#*\s*$/);
    const title = (saif?.[1] ?? md?.[1])?.replace(/\s+AUTHORIZED INTERNAL USE.*$/i, "").trim();
    if (title) {
      const t = titleCase(title);
      if (t === cur.title) continue;
      push();
      cur = { title: t, lines: [] };
      continue;
    }
    cur.lines.push(line);
  }
  push();
  return out.flatMap((s) => {
    const body = s.lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{3,}/g, "  ").trim();
    const flaggedPrivate = PRIVATE_MARK.test(s.title) || /\b(private|owner-only)\b[^.\n]{0,40}\b(section|material|information|context)\b/i.test(body);
    if (body.length <= MAX_BODY) return [{ title: s.title, body, flaggedPrivate }];
    const parts: Section[] = [];
    for (let i = 0, n = 1; i < body.length; i += MAX_BODY, n++) parts.push({ title: `${s.title} (part ${n})`, body: body.slice(i, i + MAX_BODY), flaggedPrivate });
    return parts;
  });
}

function titleCase(s: string) {
  const t = s.replace(/\s+/g, " ").trim();
  return t === t.toUpperCase() ? t.toLowerCase().replace(/(^|[\s/&(-])([a-z])/g, (_m, a: string, b: string) => a + b.toUpperCase()) : t;
}

/** A first guess at a section's category from its title; the owner can change it (that writes a new version). */
export function guessCategory(title: string): Category {
  const t = title.toLowerCase();
  const rules: Array<[RegExp, Category]> = [
    [/forbidden|never say|off[- ]limits/, "forbidden_topic"], [/restriction|privacy|private|sensitive/, "story_restriction"],
    [/claim|proof|substantiat/, "approved_claim"], [/life story|timeline|story/, "life_story"], [/biograph|about|who (he|you) (is|are)/, "biography"],
    [/faith|philosoph|belief|values/, "faith_philosophy"], [/voice|tone|style|communicat/, "communication_style"],
    [/position|brand intelligence|brand direction/, "positioning"], [/audience|funnel|attribution|offer/, "audience"],
    [/pillar|creative system|series/, "content_pillar"], [/objective|goal|revenue|business/, "business_objective"],
    [/decision|action register/, "brand_decision"], [/strategy|diagnosis|channel|testing|evaluation|distribution/, "strategy"],
    [/operating|team|handoff|production|data contract|run the team|model/, "operating_model"],
  ];
  return rules.find(([re]) => re.test(t))?.[1] ?? "other";
}

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);

const audit = (db: Db, user: string, action: string, key: string, detail: object) =>
  db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'brand_entry', $3, $4)", [user, action, key, JSON.stringify(detail)]);

/** Imports a document as private drafts. Re-importing the same text is a no-op; changed sections become new draft versions. */
export async function importDocument(db: Db, userId: string, text: string, sourceDoc: string) {
  if (!sourceDoc.trim()) throw fail("Name the source document");
  const sections = splitDocument(text);
  if (!sections.length) throw fail("No text found in that document");
  if (sections.length > 300) throw fail("That document splits into more than 300 sections; split it first");
  let created = 0, unchanged = 0;
  const docKey = slug(sourceDoc);
  const seen = new Map<string, number>();
  for (const s of sections) {
    let key = `${docKey}/${slug(s.title) || "section"}`;
    const n = (seen.get(key) ?? 0) + 1; seen.set(key, n);
    if (n > 1) key += `-${n}`;
    const r = await writeVersion(db, userId, key, {
      title: s.title, category: guessCategory(s.title), body: s.body, sourceDoc,
      sourceRef: s.flaggedPrivate ? `${s.title} (marked private in the source)` : s.title,
    }, "brand_entry_imported");
    if (r.created) created++; else unchanged++;
  }
  return { sections: sections.length, created, unchanged, flaggedPrivate: sections.filter((s) => s.flaggedPrivate).length };
}

/** Writes a new version of an entry (always a private draft). Returns created=false when the text is unchanged. */
export async function writeVersion(db: Db, userId: string, key: string, v: { title: string; category: string; body: string; sourceDoc?: string | null; sourceRef?: string | null }, action = "brand_entry_edited") {
  if (!(CATEGORIES as readonly string[]).includes(v.category)) throw fail("Pick a category");
  const body = v.body.trim();
  if (!body || !v.title.trim()) throw fail("Give the entry a title and text");
  const cur = (await db.query(
    "SELECT id, version, title, category, body, source_doc, source_ref FROM brand_memory_entries WHERE entry_key = $1 AND is_current FOR UPDATE", [key])).rows[0];
  if (cur && cur.title === v.title.trim() && cur.category === v.category && cur.body === body) return { created: false, version: cur.version as number };
  const version = ((await db.query("SELECT coalesce(max(version), 0) + 1 AS v FROM brand_memory_entries WHERE entry_key = $1", [key])).rows[0].v) as number;
  if (cur) await db.query("UPDATE brand_memory_entries SET is_current = false WHERE id = $1", [cur.id]);
  await db.query(
    `INSERT INTO brand_memory_entries (entry_key, version, category, title, body, visibility, status, authored_by, source_doc, source_ref, created_at)
     VALUES ($1, $2, $3, $4, $5, 'owner_only', 'draft', $6, $7, $8, clock_timestamp())`,
    [key, version, v.category, v.title.trim().slice(0, 200), body, userId, v.sourceDoc ?? cur?.source_doc ?? null, v.sourceRef ?? cur?.source_ref ?? null]);
  await audit(db, userId, action, key, { version, category: v.category, previous_version: cur?.version ?? null });
  return { created: true, version };
}

export type Audience = { kind: "all" } | { kind: "some"; agents: string[] } | { kind: "private" };

/** Owner decision on the current version: approve for all agents, for named agents, or keep private (no agent sees it). */
export async function decideEntry(db: Db, user: { id: string; role: string }, key: string, version: number, audience: Audience) {
  if (user.role !== "owner") throw fail("Only the owner can approve brand knowledge");
  const cur = (await db.query("SELECT id, version FROM brand_memory_entries WHERE entry_key = $1 AND is_current FOR UPDATE", [key])).rows[0];
  if (!cur || cur.version !== version) throw fail("That entry changed; review the latest version");
  if (audience.kind === "some") {
    const bad = audience.agents.filter((a) => !(AGENT_SLUGS as readonly string[]).includes(a));
    if (bad.length || !audience.agents.length) throw fail("Pick at least one agent");
  }
  if (audience.kind === "private") {
    await db.query("UPDATE brand_memory_entries SET visibility = 'owner_only', allowed_agent_slugs = '{}', status = 'approved', approved_by = $2, approved_at = now() WHERE id = $1", [cur.id, user.id]);
  } else {
    await db.query(
      "UPDATE brand_memory_entries SET visibility = $2, allowed_agent_slugs = $3, status = 'approved', approved_by = $4, approved_at = now() WHERE id = $1",
      [cur.id, audience.kind === "all" ? "all_agents" : "restricted_roles", audience.kind === "some" ? audience.agents : [], user.id]);
  }
  await audit(db, user.id, "brand_entry_decided", key, { version, audience });
}

export async function retireEntry(db: Db, user: { id: string; role: string }, key: string) {
  if (user.role !== "owner") throw fail("Only the owner can retire brand knowledge");
  const r = await db.query("UPDATE brand_memory_entries SET status = 'retired', retired_at = now() WHERE entry_key = $1 AND is_current AND status <> 'retired' RETURNING version", [key]);
  if (!r.rowCount) throw fail("Entry not found or already retired");
  await audit(db, user.id, "brand_entry_retired", key, { version: r.rows[0].version });
}

export interface AgentKnowledge { entryKey: string; version: number; category: string; title: string | null; body: string; sourceDoc: string | null; sourceRef: string | null; approvedAt: Date; sha256: string }

/** The only path from the knowledge base to an agent. */
export async function agentKnowledge(db: Db | pg.Pool, agentSlug: string): Promise<AgentKnowledge[]> {
  return (await db.query(
    `SELECT entry_key AS "entryKey", version, category, title, body, source_doc AS "sourceDoc", source_ref AS "sourceRef", approved_at AS "approvedAt", content_sha256 AS sha256
     FROM agent_brand_knowledge($1)`, [agentSlug])).rows;
}
