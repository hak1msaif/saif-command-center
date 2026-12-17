import type pg from "pg";
import { ORG_AGENTS, sendOrgMessage, type OrgAgent } from "../agents/org.ts";
import { applyBrief, briefSchema } from "../agents/brief.ts";
import type { McpPrincipal } from "./oauth.ts";

/**
 * What an AI chat can see and do through MCP. Reads are limited to production content, brand knowledge the owner
 * approved for "AI chats", War Room conversations, and (in analytics.ts) read-only metrics for the owner's own accounts.
 * Writes only create mcp_proposals; nothing changes until the owner approves one in the War Room. No secrets, tokens,
 * users, settings, publishing or approvals are reachable.
 */
type Db = pg.Pool | pg.PoolClient | pg.Client;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });
const clip = (s: string | null | undefined, n: number) => (s == null ? null : s.length > n ? `${s.slice(0, n)}… [cut at ${n} characters]` : s);

export const BRAND_READER = "ai_chats";
const BRIEF_COLS = ["objective", "target_audience", "core_message", "emotional_response", "evidence", "hook_direction", "visual_direction",
  "delivery_direction", "cta", "concept_summary", "primary_metric"] as const;

export async function listContent(db: Db, o: { state?: string; search?: string; limit?: number }) {
  const limit = Math.min(Math.max(o.limit ?? 25, 1), 50);
  return (await db.query(
    `SELECT m.master_code AS code, m.working_title AS title, m.lifecycle_state::text AS state, m.priority::text AS priority, p.name AS pillar,
            m.deadline_at AS deadline, m.record_on, m.updated_at, s.version AS script_version
     FROM master_contents m LEFT JOIN content_pillars p ON p.id = m.pillar_id LEFT JOIN scripts s ON s.id = m.current_script_id
     WHERE m.lifecycle_state IS NOT NULL AND ($1::text IS NULL OR m.lifecycle_state::text = $1)
       AND ($2::text IS NULL OR m.working_title ILIKE '%' || $2 || '%' OR m.master_code ILIKE $2)
     ORDER BY m.updated_at DESC LIMIT $3`, [o.state ?? null, o.search?.trim() || null, limit])).rows;
}

export async function getContent(db: Db, code: string) {
  const m = (await db.query(
    `SELECT m.id, m.master_code AS code, m.working_title AS title, m.lifecycle_state::text AS state, m.priority::text AS priority, p.name AS pillar,
            m.target_duration_s, m.deadline_at AS deadline, m.record_on, ${BRIEF_COLS.map((c) => `m.${c}`).join(", ")}, m.current_script_id
     FROM master_contents m LEFT JOIN content_pillars p ON p.id = m.pillar_id WHERE m.master_code = $1 AND m.lifecycle_state IS NOT NULL`, [code.trim().toUpperCase()])).rows[0];
  if (!m) throw fail(`No content item ${code}`);
  const s = m.current_script_id ? (await db.query(
    `SELECT version, title, body, hooks, visual_hook, on_screen_text, broll, delivery_notes, cta, estimated_seconds, created_at,
            EXISTS (SELECT 1 FROM approvals a WHERE a.subject_type = 'script_version' AND a.subject_id = s.id AND a.subject_hash = s.content_sha256 AND a.decision = 'approved') AS approved
     FROM scripts s WHERE s.id = $1`, [m.current_script_id])).rows[0] : null;
  const brief = Object.fromEntries(BRIEF_COLS.map((c) => [c, m[c]]).filter(([, v]) => v));
  return {
    code: m.code, title: m.title, state: m.state, priority: m.priority, pillar: m.pillar, target_duration_s: m.target_duration_s,
    deadline: m.deadline, record_on: m.record_on, brief,
    current_script: s ? { ...s, body: clip(s.body, 20_000), approved_by_owner: s.approved } : null,
  };
}

/**
 * Which director a connected chat speaks for (Hakim's decision, 2026-12-17): his ChatGPT chat is the Chief Creative
 * Director, his Claude chat the Editorial Director. A chat reads exactly what the owner approved for that role, plus
 * anything ticked for "Your AI chats". The app is known from the registered redirect host (chatgpt.com / claude.ai),
 * not from the name the client gave itself. Any other client (e.g. Claude Code on a computer) gets only the chat ticks.
 */
export const CHAT_ROLE: Record<string, string> = { ChatGPT: "creative_director", Claude: "editorial_director" };

export async function brandKnowledge(db: Db, app = "") {
  const role = CHAT_ROLE[app] ?? null;
  const rows = (await db.query(
    `SELECT entry_key AS key, version, category, title, body, source_doc AS source FROM brand_memory_entries
     WHERE is_current AND status = 'approved' AND visibility = 'restricted_roles' AND $1 = ANY (allowed_agent_slugs)
     UNION
     SELECT k.entry_key, k.version, k.category, k.title, k.body, k.source_doc FROM agent_brand_knowledge($2) k WHERE $2 IS NOT NULL
     ORDER BY category, key`, [BRAND_READER, role])).rows;
  return {
    reading_as: role ? `${app} chat, with the brand access approved for the ${role.replace("_", " ")}` : "AI chat (only entries ticked for AI chats)",
    count: rows.length,
    entries: rows.map((k) => ({ ...k, body: undefined, text: clip(k.body, 20_000) })),
  };
}

export async function listThreads(db: Db, limit = 20) {
  return (await db.query(
    `SELECT t.id, t.title, t.is_test, t.created_at, (SELECT count(*)::int FROM agent_messages m WHERE m.thread_id = t.id) AS messages,
            (SELECT max(m.created_at) FROM agent_messages m WHERE m.thread_id = t.id) AS last_message_at
     FROM agent_threads t ORDER BY coalesce((SELECT max(m.created_at) FROM agent_messages m WHERE m.thread_id = t.id), t.created_at) DESC LIMIT $1`,
    [Math.min(Math.max(limit, 1), 50)])).rows;
}

export async function getThread(db: Db, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw fail("Give a conversation id from list_war_room_conversations");
  const t = (await db.query("SELECT id, title, is_test, created_at FROM agent_threads WHERE id = $1", [id])).rows[0];
  if (!t) throw fail("Conversation not found");
  const msgs = (await db.query(
    `SELECT m.id, m.message_type AS type, m.created_at, m.to_all, m.payload,
            coalesce(fa.display_name, fu.display_name) AS "from", coalesce(ta.display_name, tu.display_name, CASE WHEN m.to_all THEN 'Everyone' END) AS "to"
     FROM agent_messages m LEFT JOIN ai_agents fa ON fa.id = m.from_agent_id LEFT JOIN app_users fu ON fu.id = m.from_user_id
       LEFT JOIN ai_agents ta ON ta.id = m.to_agent_id LEFT JOIN app_users tu ON tu.id = m.to_user_id
     WHERE m.thread_id = $1 ORDER BY m.id LIMIT 200`, [id])).rows;
  return {
    ...t,
    messages: msgs.map((m) => {
      const p = m.payload ?? {};
      const text = [p.title, p.body ?? p.reply ?? p.text, p.deliverable_title, p.deliverable].filter(Boolean).join("\n\n");
      return { id: Number(m.id), type: m.type, from: m.from, to: m.to, at: m.created_at, text: clip(text, 12_000) };
    }),
  };
}

// ---------------------------------------------------------------- proposals (owner approves before anything happens)

async function propose(db: Db, who: McpPrincipal, kind: "war_room_message" | "script_draft" | "creative_assignment", summary: string, payload: object) {
  const open = (await db.query("SELECT count(*)::int AS n FROM mcp_proposals WHERE grant_id = $1 AND status = 'pending'", [who.grantId])).rows[0].n as number;
  if (open >= 20) throw fail("20 drafts from this chat are already waiting for Hakim; ask him to review them first");
  const r = (await db.query("INSERT INTO mcp_proposals (grant_id, kind, summary, payload) VALUES ($1, $2, $3, $4) RETURNING id",
    [who.grantId, kind, summary.slice(0, 300), JSON.stringify(payload)])).rows[0];
  await db.query("INSERT INTO audit_log (actor_user_id, actor_service, action, subject_type, subject_id, detail) VALUES ($1, $2, 'mcp_proposal_created', 'mcp_proposal', $3, $4)",
    [who.userId, `mcp:${who.app}`, r.id, JSON.stringify({ kind, grant_id: who.grantId })]);
  return { proposal_id: r.id as string, status: "waiting for Hakim's approval in the War Room" };
}

export async function proposeWarRoomMessage(db: Db, who: McpPrincipal, m: { to: string; body: string; threadId?: string | null }) {
  if (m.to !== "all" && !(ORG_AGENTS as readonly string[]).includes(m.to)) throw fail(`to must be one of ${ORG_AGENTS.join(", ")} or all`);
  const body = m.body.trim();
  if (!body || body.length > 8000) throw fail("Write a message (up to 8,000 characters)");
  if (m.threadId && !(await db.query("SELECT 1 FROM agent_threads WHERE id = $1", [m.threadId])).rowCount) throw fail("Conversation not found");
  return propose(db, who, "war_room_message", `Message to ${m.to === "all" ? "everyone" : m.to}: ${body.replace(/\s+/g, " ")}`, { to: m.to, body, thread_id: m.threadId ?? null });
}

/** A full creative brief from a connected chat (the Chief Creative Director in ChatGPT). Accepting it creates the content
 *  item and queues the Editorial Director's script draft, exactly like a brief filed inside the Command Center. */
export async function proposeCreativeAssignment(db: Db, who: McpPrincipal, b: unknown) {
  const r = briefSchema.safeParse(b);
  if (!r.success) throw fail(`The brief is incomplete: ${r.error.issues.slice(0, 4).map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  return propose(db, who, "creative_assignment", `Creative assignment: ${r.data.working_title}`, r.data);
}

export async function proposeScriptDraft(db: Db, who: McpPrincipal, d: { code: string; title: string; body: string; hooks?: string[]; notes?: string | null }) {
  const code = d.code.trim().toUpperCase();
  const mc = (await db.query("SELECT master_code FROM master_contents WHERE master_code = $1 AND lifecycle_state IS NOT NULL", [code])).rows[0];
  if (!mc) throw fail(`No content item ${d.code}`);
  if (!d.title.trim() || d.title.length > 140) throw fail("Give a title (up to 140 characters)");
  if (d.body.trim().length < 20 || d.body.length > 20_000) throw fail("The script must be 20 to 20,000 characters");
  const hooks = (d.hooks ?? []).map((h) => h.trim()).filter(Boolean).slice(0, 5).map((h) => h.slice(0, 400));
  return propose(db, who, "script_draft", `Script draft for ${code}: ${d.title.trim()}`, { code, title: d.title.trim(), body: d.body.trim(), hooks, notes: d.notes?.trim() || null });
}

export async function pendingProposals(db: Db) {
  return (await db.query(
    `SELECT p.id, p.kind, p.summary, p.payload, p.created_at AS "createdAt", c.client_name AS "clientName", c.redirect_uris AS "redirectUris"
     FROM mcp_proposals p JOIN mcp_grants g ON g.id = p.grant_id JOIN mcp_clients c ON c.client_id = g.client_id
     WHERE p.status = 'pending' ORDER BY p.created_at LIMIT 100`)).rows;
}

/** The owner's decision. Approving runs the action as if the owner had done it in the Command Center. Call inside a transaction. */
export async function decideProposal(db: pg.PoolClient | pg.Client, user: { id: string; role: string }, id: string, approve: boolean): Promise<string> {
  if (user.role !== "owner") throw fail("Only the owner can approve drafts from AI chats");
  const p = (await db.query("SELECT * FROM mcp_proposals WHERE id = $1 FOR UPDATE", [id])).rows[0];
  if (!p) throw fail("Draft not found");
  if (p.status !== "pending") throw fail("That draft was already decided");
  let note = "Rejected";
  if (approve) {
    const d = p.payload;
    if (p.kind === "creative_assignment") {
      const client = (await db.query("SELECT c.client_name FROM mcp_grants g JOIN mcp_clients c ON c.client_id = g.client_id WHERE g.id = $1", [p.grant_id])).rows[0];
      note = (await applyBrief(db, d, { userId: user.id, authorAgentId: null, source: `an AI chat (${client?.client_name ?? "connector"})` })).note;
    } else if (p.kind === "war_room_message") {
      const r = await sendOrgMessage(db, user, { threadId: d.thread_id, to: d.to as OrgAgent | "all", body: d.body });
      note = `Sent to the War Room (${r.tasks.map((t) => t.task_code).join(", ")})`;
    } else {
      const mc = (await db.query("SELECT id, master_code FROM master_contents WHERE master_code = $1 FOR UPDATE", [d.code])).rows[0];
      if (!mc) throw fail(`Content item ${d.code} no longer exists`);
      const n = (await db.query("SELECT coalesce(max(version), 0) + 1 AS n FROM scripts WHERE master_content_id = $1", [mc.id])).rows[0].n as number;
      const s = (await db.query(
        `INSERT INTO scripts (master_content_id, version, title, body, hooks, change_note, author_user_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [mc.id, n, d.title, d.body, JSON.stringify((d.hooks as string[]).map((text, i) => ({ label: String.fromCharCode(65 + i), text }))),
          `Draft from an AI chat, accepted by the owner${d.notes ? `. Notes: ${String(d.notes).slice(0, 500)}` : ""}`, user.id])).rows[0];
      await db.query("UPDATE master_contents SET current_script_id = $1 WHERE id = $2", [s.id, mc.id]);
      await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'script_version_saved', 'master_content', $2, $3)",
        [user.id, mc.id, JSON.stringify({ version: n, from_mcp_proposal: id })]);
      note = `Saved as script version ${n} of ${mc.master_code} (still needs your script approval)`;
    }
  }
  await db.query("UPDATE mcp_proposals SET status = $2, decided_by = $3, decided_at = now(), result_note = $4 WHERE id = $1",
    [id, approve ? "approved" : "rejected", user.id, note]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, $2, 'mcp_proposal', $3, $4)",
    [user.id, approve ? "mcp_proposal_approved" : "mcp_proposal_rejected", id, JSON.stringify({ kind: p.kind, note })]);
  return note;
}
