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

export const AGENTS_ONLY = ["creative_director", "editorial_director", "intelligence_director", "publishing_agent"] as const;
/** What "all agents" means in a document or preset: the three working agents. The Publishing Agent (not active yet) and
 *  SAIF Studio never get the archive by a blanket phrase; the owner ticks them one entry at a time. */
export const ACTIVE_AGENTS = ["creative_director", "editorial_director", "intelligence_director"] as const;
export type Slug = (typeof AGENT_SLUGS)[number];

export const AGENT_NAME: Record<Slug, string> = {
  creative_director: "Chief Creative Director", editorial_director: "Editorial Director", intelligence_director: "Chief Intelligence Officer",
  publishing_agent: "Publishing Agent", ai_chats: "Your AI chats",
};

export type RecStatus = "none" | "private" | "recommended" | "ambiguous";
export interface Recommendation { status: RecStatus; agents: Slug[]; note: string }
export interface Section { title: string; body: string; flaggedPrivate: boolean; recommendation: Recommendation }

/** Names a document may use for each reader. The team calls its agents by their models (ChatGPT, Claude, Grok), so those
 *  shorthands mean the agents; the connected chats are only ever "Your AI chats". */
const ALIASES: Record<string, Slug[] | "private" | "ignore"> = {};
const alias = (target: Slug[] | "private" | "ignore", ...names: string[]) => { for (const n of names) ALIASES[n] = target; };
alias([...ACTIVE_AGENTS], "all", "all agents", "every agent", "everyone", "all ai agents", "ai agents", "ai team", "ai organization", "ai org", "all departments");
alias("private", "private", "owner only", "owner", "hakim only", "founder only", "only hakim", "none", "no agents", "nobody", "no one", "do not share", "confidential", "restricted", "not shared");
alias(["creative_director"], "creative director", "chief creative director", "ccd", "creative_director", "chatgpt", "chat gpt", "gpt", "openai");
alias(["editorial_director"], "editorial director", "editorial", "editorial_director", "editorial team", "claude", "anthropic");
alias(["intelligence_director"], "chief intelligence officer", "intelligence officer", "intelligence director", "intelligence", "cio", "grok", "grokbot", "grok bot", "xai", "intelligence_director");
// Readers that exist but never receive brand knowledge from this page. They are noted and skipped, never granted.
alias("ignore", "saif studio", "studio", "media editor", "video editor", "editing", "saif studio editor", "studio editor");
alias(["publishing_agent"], "publishing agent", "publishing", "publisher", "publishing_agent", "distribution agent");
alias(["ai_chats"], "ai chats", "your ai chats", "ai_chats", "chats", "ai chat", "mcp", "connected chats", "connector");

/** "Recommended access: …", "**Agent permissions:** …", "Access - …", "<!-- access: … -->" (Markdown emphasis and list marks allowed). */
const REC_LINE = /^\s*(?:<!--\s*)?(?:[-*>]\s+)?(?:\*\*|__)?\s*(?:recommended\s+(?:agent\s+)?(?:access|permissions?|agents?|visibility)|(?:agent\s+)?access|(?:agent\s+)?permissions?|visibility|share\s+with)\s*(?:\*\*|__)?\s*[:=\u2013\u2014-]\s*(?:\*\*|__)?\s*(.+?)\s*(?:\*\*|__)?\s*(?:-->)?\s*$/i;

const norm = (t: string) => t.toLowerCase().replace(/[`*"'\u2018\u2019\u201c\u201d.!]/g, " ").replace(/[-_]/g, " ").replace(/\s+/g, " ").trim()
  .replace(/^(?:the|our|only)\s+/, "").replace(/\s+only$/, "").trim();

function lookup(token: string): Slug[] | "private" | "ignore" | null {
  const t = norm(token);
  if (!t) return [];
  // Any mention of an editor or SAIF Studio ("authorized editor when available") is noted, never granted.
  if (/\b(?:editor|editors|studio)\b/.test(t) && !/\beditorial\b/.test(t)) return "ignore";
  return ALIASES[t] ?? ALIASES[t.replace(/\s+agent$/, "")] ?? ALIASES[t.replace(/s$/, "")] ?? null;
}

/** Reads one access value. Anything it can't read with certainty is "ambiguous", which the app treats as private. */
export function parseAccess(value: string): Recommendation {
  let v = value.replace(/\([^)]*\)/g, " ").replace(/\[[^\]]*\]\([^)]*\)/g, " ").trim();
  // "creative and editorial directors" = Creative Director + Editorial Director.
  // Each ";" part is read on its own: "creative and editorial directors; authorized editor when available".
  v = v.split(/\s*;\s*/).map((part) => {
    const plural = part.match(/^(.*?)\s+(directors|officers)\s*$/i);
    if (!plural || !/,|\band\b|&|\//i.test(plural[1]!)) return part;
    const unit = plural[2]!.toLowerCase().replace(/s$/, "");
    return plural[1]!.split(/\s*(?:,|\/|\+|&|\band\b)\s*/i).filter(Boolean).map((t) => (/\b(director|officer)$/i.test(t) ? t : `${t} ${unit}`)).join(", ");
  }).join("; ");
  const except = norm(v).match(/^(?:all|all agents|everyone|every agent)\s+(?:except|but|apart from|other than)\s+(.+)$/);
  const split = (x: string) => x.split(/\s*(?:,|;|\/|\+|&|\band\b|\|)\s*/i).map((t) => t.trim()).filter(Boolean);
  const unknown: string[] = [];
  const ignored: string[] = [];
  const read = (tokens: string[]) => {
    let priv = false; const agents = new Set<Slug>();
    for (const raw of tokens) {
      // "Grok ✓", "Claude: yes", "SAIF Studio ✗", "Studio (no)" — a mark after a name says whether it is included.
      const m = raw.match(/^(.+?)\s*(✅|✓|✔|☑|❌|✗|✘|×)\s*$/) ?? raw.match(/^(.+?)(?:\s*[:=]\s*|\s+-\s+|\s+)\(?(yes|no)\)?\s*$/i);
      const t = m ? m[1]! : raw;
      const off = m ? /^(❌|✗|✘|×|no)$/i.test(m[2]!) : false;
      const r = lookup(t);
      if (r === null) { unknown.push(raw.trim()); continue; }
      if (off) continue;
      if (r === "ignore") ignored.push(t.trim());
      else if (r === "private") priv = true;
      else r.forEach((a) => agents.add(a));
    }
    return { priv, agents };
  };
  const skipped = () => (ignored.length ? ` (${[...new Set(ignored)].join(", ")} noted but not given access here)` : "");
  if (except) {
    const { priv, agents: minus } = read(split(except[1]!));
    if (unknown.length || priv) return { status: "ambiguous", agents: [], note: `Couldn't read "${value.trim()}"; kept private` };
    const agents = ACTIVE_AGENTS.filter((a) => !minus.has(a));
    return agents.length ? { status: "recommended", agents, note: `Recommended in the source: ${value.trim()}${skipped()}` } : { status: "private", agents: [], note: "The source excludes every agent" };
  }
  const { priv, agents } = read(split(v));
  if (unknown.length) return { status: "ambiguous", agents: [], note: `Didn't recognise ${unknown.map((u) => `"${u}"`).join(", ")}; kept private` };
  if (priv && agents.size) return { status: "ambiguous", agents: [], note: `The source says both private and some agents ("${value.trim()}"); kept private` };
  if (priv) return { status: "private", agents: [], note: "Marked private in the source" };
  if (!agents.size) return ignored.length
    ? { status: "private", agents: [], note: `Only ${[...new Set(ignored)].join(", ")} named, which doesn't receive brand knowledge here; kept private` }
    : { status: "none", agents: [], note: "No access named in the source; private by default" };
  const ordered = AGENT_SLUGS.filter((a) => agents.has(a));
  return { status: "recommended", agents: ordered, note: `Recommended in the source: ${value.trim()}${skipped()}` };
}

/** A line that marks the whole section private ("PRIVATE — DO NOT SHARE", "Owner only:", "**Confidential**"). */
const PRIVATE_LINE = /^\s*(?:[-*>]\s*)?(?:\*\*|__)?\s*(?:private|confidential|owner[- ]only|do not share)\b(?![ \t]+[a-z])/im;

/** Splits "Recommended access: all agents. Internal only." into the access value and the rest of the line. */
function splitValue(v: string): { value: string; rest: string } {
  const m = v.match(/^(.*?[^.\s])\.(?:\s+(.*))?$/);
  if (!m) return { value: v, rest: "" };
  return { value: m[1]!, rest: (m[2] ?? "").trim() };
}

/**
 * Finds the access line(s) in a section and decides the recommendation. A cleanly read line is replaced by whatever
 * followed the access value on it ("Internal only."), so no guidance is lost; an unreadable line is kept as it was.
 * With an access line, only an explicit marker (in the title or a line of its own) counts as "the source says private".
 * Without one, the older wording heuristic still flags likely-private sections. Either way they stay private.
 */
export function detectRecommendation(body: string, o: { titlePrivate: boolean; wordingPrivate: boolean }): { body: string; recommendation: Recommendation; flaggedPrivate: boolean } {
  const lines = body.split("\n");
  const found: Array<{ i: number; rec: Recommendation; rest: string }> = [];
  lines.forEach((l, i) => {
    const m = l.match(REC_LINE);
    if (!m) return;
    const { value, rest } = splitValue(m[1]!);
    found.push({ i, rec: parseAccess(value), rest });
  });
  if (!found.length) {
    const flaggedPrivate = o.titlePrivate || o.wordingPrivate;
    return { body, flaggedPrivate, recommendation: flaggedPrivate
      ? { status: "private", agents: [], note: "Marked private in the source" }
      : { status: "none", agents: [], note: "No access named in the source; private by default" } };
  }
  const keep = new Map(found.filter((f) => f.rec.status !== "ambiguous").map((f) => [f.i, f.rest]));
  const stripped = lines.flatMap((l, i) => (keep.has(i) ? (keep.get(i) ? [keep.get(i)!] : []) : [l])).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const recs = found.map((f) => f.rec);
  let rec: Recommendation;
  if (recs.some((r) => r.status === "ambiguous")) rec = recs.find((r) => r.status === "ambiguous")!;
  else if (recs.length > 1 && new Set(recs.map((r) => `${r.status}:${r.agents.join(",")}`)).size > 1) rec = { status: "ambiguous", agents: [], note: "The section names different access more than once; kept private" };
  else rec = recs[0]!;
  const flaggedPrivate = o.titlePrivate || PRIVATE_LINE.test(stripped);
  // An explicit private marker outweighs a recommendation to share.
  if (flaggedPrivate && rec.status === "recommended") rec = { status: "ambiguous", agents: [], note: `The section is marked private but also recommends ${rec.agents.map((a) => AGENT_NAME[a]).join(", ")}; kept private` };
  return { body: stripped || body, recommendation: rec, flaggedPrivate };
}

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
    const raw = s.lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{3,}/g, "  ").trim();
    const { body, recommendation, flaggedPrivate } = detectRecommendation(raw, {
      titlePrivate: PRIVATE_MARK.test(s.title),
      wordingPrivate: /\b(private|owner-only)\b[^.\n]{0,40}\b(section|material|information|context)\b/i.test(raw),
    });
    if (body.length <= MAX_BODY) return [{ title: s.title, body, flaggedPrivate, recommendation }];
    const parts: Section[] = [];
    for (let i = 0, n = 1; i < body.length; i += MAX_BODY, n++) parts.push({ title: `${s.title} (part ${n})`, body: body.slice(i, i + MAX_BODY), flaggedPrivate, recommendation });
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
      sourceRef: s.flaggedPrivate ? `${s.title} (marked private in the source)` : s.title, recommendation: s.recommendation,
    }, "brand_entry_imported");
    if (r.created) created++; else unchanged++;
  }
  const count = (st: RecStatus) => sections.filter((s) => s.recommendation.status === st).length;
  return { sections: sections.length, created, unchanged, flaggedPrivate: sections.filter((s) => s.flaggedPrivate).length,
    recommended: count("recommended"), privateBySource: count("private"), missing: count("none"), ambiguous: count("ambiguous") };
}

/** Writes a new version of an entry (always a private draft). Returns created=false when the text is unchanged. */
export async function writeVersion(db: Db, userId: string, key: string,
  v: { title: string; category: string; body: string; sourceDoc?: string | null; sourceRef?: string | null; recommendation?: Recommendation }, action = "brand_entry_edited") {
  if (!(CATEGORIES as readonly string[]).includes(v.category)) throw fail("Pick a category");
  const body = v.body.trim();
  if (!body || !v.title.trim()) throw fail("Give the entry a title and text");
  const cur = (await db.query(
    `SELECT id, version, title, category, body, source_doc, source_ref, recommended_agents, recommendation_status, recommendation_note
     FROM brand_memory_entries WHERE entry_key = $1 AND is_current FOR UPDATE`, [key])).rows[0];
  // An edit keeps the source's recommendation; a re-import with a different recommendation is a new version.
  const rec: Recommendation = v.recommendation ?? (cur ? { status: cur.recommendation_status, agents: cur.recommended_agents, note: cur.recommendation_note ?? "" }
    : { status: "none", agents: [], note: "Written in the Command Center; private until you choose" });
  const sameRec = cur && cur.recommendation_status === rec.status && (cur.recommended_agents as string[]).join(",") === rec.agents.join(",");
  if (cur && cur.title === v.title.trim() && cur.category === v.category && cur.body === body && sameRec) return { created: false, version: cur.version as number };
  const version = ((await db.query("SELECT coalesce(max(version), 0) + 1 AS v FROM brand_memory_entries WHERE entry_key = $1", [key])).rows[0].v) as number;
  if (cur) await db.query("UPDATE brand_memory_entries SET is_current = false WHERE id = $1", [cur.id]);
  await db.query(
    `INSERT INTO brand_memory_entries (entry_key, version, category, title, body, visibility, status, authored_by, source_doc, source_ref, created_at,
       recommended_agents, recommendation_status, recommendation_note)
     VALUES ($1, $2, $3, $4, $5, 'owner_only', 'draft', $6, $7, $8, clock_timestamp(), $9, $10, $11)`,
    [key, version, v.category, v.title.trim().slice(0, 200), body, userId, v.sourceDoc ?? cur?.source_doc ?? null, v.sourceRef ?? cur?.source_ref ?? null,
      rec.agents, rec.status, rec.note.slice(0, 500) || null]);
  await audit(db, userId, action, key, { version, category: v.category, previous_version: cur?.version ?? null, recommendation: { status: rec.status, agents: rec.agents } });
  return { created: true, version };
}

export type Audience = { kind: "all" } | { kind: "some"; agents: string[] } | { kind: "private" };

/** Owner decision on the current version: approve for all agents, for named agents, or keep private (no agent sees it). */
export async function decideEntry(db: Db, user: { id: string; role: string }, key: string, version: number, audience: Audience, auditExtra: object = {}) {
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
  await audit(db, user.id, "brand_entry_decided", key, { version, audience, ...auditExtra });
}

/**
 * Role presets for the permission matrix: which categories each agent needs for its job. Personal categories
 * (biography, life story, faith, business history, accomplishments) are never shared by a preset, and neither is
 * anything for "Your AI chats": those need the owner's own tick.
 */
export const ROLE_CATEGORIES: Record<(typeof AGENTS_ONLY)[number], readonly Category[]> = {
  creative_director: ["positioning", "audience", "content_pillar", "creative_preference", "communication_style", "approved_claim", "story_restriction",
    "forbidden_topic", "brand_decision", "strategy", "business_objective", "operating_model"],
  editorial_director: ["positioning", "audience", "content_pillar", "creative_preference", "communication_style", "approved_claim", "story_restriction", "forbidden_topic"],
  intelligence_director: ["positioning", "audience", "content_pillar", "strategy", "business_objective"],
  publishing_agent: ["communication_style", "approved_claim", "story_restriction", "forbidden_topic"],
};
export function roleAgents(category: string): Slug[] {
  return AGENTS_ONLY.filter((a) => (ROLE_CATEGORIES[a] as readonly string[]).includes(category));
}

export interface PermissionItem { key: string; version: number; agents: string[] }
export interface PermissionSummary { batch: string; applied: number; shared: number; madePrivate: number; unchanged: number; followedRecommendation: number; overrides: number; perAgent: Record<string, number> }

/**
 * Applies one reviewed permission plan in a single decision. Each item names the exact version the owner looked at;
 * if any entry changed since, nothing is applied. An empty agent list approves the entry as private. Approved entries
 * whose access is unchanged are left as they were. Run inside one transaction.
 */
export async function applyPermissions(db: Db, user: { id: string; role: string }, items: PermissionItem[]): Promise<PermissionSummary> {
  if (user.role !== "owner") throw fail("Only the owner can approve brand knowledge");
  if (!items.length) throw fail("Select at least one entry");
  if (items.length > 500) throw fail("Apply at most 500 entries at a time");
  const keys = new Set<string>();
  for (const it of items) {
    if (keys.has(it.key)) throw fail(`${it.key} appears twice`);
    keys.add(it.key);
    const bad = it.agents.filter((a) => !(AGENT_SLUGS as readonly string[]).includes(a));
    if (bad.length) throw fail(`Unknown agent ${bad[0]}`);
  }
  const batch = (await db.query("SELECT gen_random_uuid()::text AS id")).rows[0].id as string;
  const sum: PermissionSummary = { batch, applied: 0, shared: 0, madePrivate: 0, unchanged: 0, followedRecommendation: 0, overrides: 0, perAgent: {} };
  const stale: string[] = [];
  for (const it of items) {
    const cur = (await db.query(
      `SELECT version, title, status, visibility::text AS visibility, allowed_agent_slugs AS agents, recommended_agents AS rec, recommendation_status AS rec_status
       FROM brand_memory_entries WHERE entry_key = $1 AND is_current FOR UPDATE`, [it.key])).rows[0];
    if (!cur || cur.version !== it.version || cur.status === "retired") { stale.push(cur?.title ?? it.key); continue; }
    const want = AGENT_SLUGS.filter((a) => it.agents.includes(a));
    const now = cur.status !== "approved" ? null : cur.visibility === "owner_only" ? [] : cur.visibility === "all_agents" ? [...AGENTS_ONLY] : AGENT_SLUGS.filter((a) => (cur.agents as string[]).includes(a));
    if (now && now.join(",") === want.join(",")) { sum.unchanged++; continue; }
    const followed = want.join(",") === (cur.rec_status === "recommended" ? AGENT_SLUGS.filter((a) => (cur.rec as string[]).includes(a)) : []).join(",");
    await decideEntry(db, user, it.key, it.version, want.length ? { kind: "some", agents: want } : { kind: "private" },
      { batch, followed_recommendation: followed, recommendation: { status: cur.rec_status, agents: cur.rec }, previous: now ?? "draft" });
    sum.applied++;
    if (want.length) sum.shared++; else sum.madePrivate++;
    if (followed) sum.followedRecommendation++; else sum.overrides++;
    for (const a of want) sum.perAgent[a] = (sum.perAgent[a] ?? 0) + 1;
  }
  if (stale.length) throw fail(`${stale.length} entr${stale.length === 1 ? "y" : "ies"} changed since you opened the review (${stale.slice(0, 3).join(", ")}${stale.length > 3 ? ", …" : ""}). Nothing was applied; reload and review again.`);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'brand_permissions_applied', 'brand_batch', $2, $3)",
    [user.id, batch, JSON.stringify({ ...sum, entries: items.map((i) => ({ key: i.key, version: i.version, agents: i.agents })) })]);
  return sum;
}

export async function retireEntry(db: Db, user: { id: string; role: string }, key: string) {
  if (user.role !== "owner") throw fail("Only the owner can retire brand knowledge");
  const r = await db.query("UPDATE brand_memory_entries SET status = 'retired', retired_at = now() WHERE entry_key = $1 AND is_current AND status <> 'retired' RETURNING version", [key]);
  if (!r.rowCount) throw fail("Entry not found or already retired");
  await audit(db, user.id, "brand_entry_retired", key, { version: r.rows[0].version });
}

/**
 * Retires every draft from one imported document in one step. Approved and private-approved entries are left alone, so
 * nothing an agent can read today changes. The owner confirms the number of drafts they saw; if it differs (a new import
 * or an approval since), nothing is retired.
 */
export async function retireImport(db: Db, user: { id: string; role: string }, source: string, expected: number) {
  if (user.role !== "owner") throw fail("Only the owner can retire brand knowledge");
  if (!source.trim()) throw fail("Pick a document first");
  const drafts = (await db.query(
    "SELECT id, entry_key, version FROM brand_memory_entries WHERE source_doc = $1 AND is_current AND status = 'draft' ORDER BY entry_key FOR UPDATE", [source])).rows;
  if (!drafts.length) throw fail("That document has no drafts left to retire");
  if (drafts.length !== expected) throw fail(`That document now has ${drafts.length} drafts, not ${expected}. Nothing was retired; reload and try again.`);
  const batch = (await db.query("SELECT gen_random_uuid()::text AS id")).rows[0].id as string;
  await db.query("UPDATE brand_memory_entries SET status = 'retired', retired_at = now() WHERE id = ANY($1::uuid[])", [drafts.map((d) => d.id)]);
  for (const d of drafts) await audit(db, user.id, "brand_entry_retired", d.entry_key, { version: d.version, batch, source });
  const kept = Number((await db.query("SELECT count(*) FROM brand_memory_entries WHERE source_doc = $1 AND is_current AND status = 'approved'", [source])).rows[0].count);
  await audit(db, user.id, "brand_import_retired", source, { batch, retired: drafts.length, approvedKept: kept });
  return { retired: drafts.length, approvedKept: kept, batch };
}

export interface AgentKnowledge { entryKey: string; version: number; category: string; title: string | null; body: string; sourceDoc: string | null; sourceRef: string | null; approvedAt: Date; sha256: string }

/** The only path from the knowledge base to an agent. */
export async function agentKnowledge(db: Db | pg.Pool, agentSlug: string): Promise<AgentKnowledge[]> {
  return (await db.query(
    `SELECT entry_key AS "entryKey", version, category, title, body, source_doc AS "sourceDoc", source_ref AS "sourceRef", approved_at AS "approvedAt", content_sha256 AS sha256
     FROM agent_brand_knowledge($1)`, [agentSlug])).rows;
}
