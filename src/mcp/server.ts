import type pg from "pg";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { ORG_AGENTS } from "../agents/org.ts";
import type { McpPrincipal } from "./oauth.ts";
import * as T from "./tools.ts";

/**
 * One MCP server instance per request, bound to the caller's connection (grant). Read tools need saif:read; the two
 * propose_* tools are only listed when the connection was approved with saif:propose. Every call is audited.
 */
const CALLS_PER_MINUTE = 60;
const recent = new Map<string, number[]>();

export function rateLimited(grantId: string, now = Date.now()): boolean {
  const list = (recent.get(grantId) ?? []).filter((t) => now - t < 60_000);
  const over = list.length >= CALLS_PER_MINUTE;
  if (!over) list.push(now);
  recent.set(grantId, list);
  return over;
}

const SERVER_INSTRUCTIONS = `This is Hakim Saif's SAIF Media Command Center. You can read production content (scripts, briefs, status),
brand knowledge Hakim approved for AI chats, and AI War Room conversations. You cannot publish, approve, or change anything directly:
propose_* tools create drafts that wait for Hakim's approval in the War Room. Don't invent facts about Hakim; use brand knowledge.`;

export function buildMcpServer(db: pg.Pool | pg.Client, who: McpPrincipal): McpServer {
  const server = new McpServer({ name: "saif-command-center", version: "1.0.0" }, { instructions: SERVER_INSTRUCTIONS });

  const run = (tool: string, scope: "saif:read" | "saif:propose", fn: (args: any) => Promise<unknown>) => async (args: any) => {
    const started = Date.now();
    let ok = true, error: string | null = null;
    try {
      if (!who.scopes.includes(scope)) throw Object.assign(new Error(`This connection wasn't approved for ${scope}`), { code: "P0001" });
      if (rateLimited(who.grantId)) throw Object.assign(new Error("Too many calls; wait a minute"), { code: "P0001" });
      const out = await fn(args ?? {});
      return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 1) }] };
    } catch (e) {
      ok = false;
      const known = (e as { code?: string }).code === "P0001";
      error = known ? (e as Error).message : "Internal error";
      if (!known) console.error("[mcp]", tool, e);
      return { content: [{ type: "text" as const, text: error }], isError: true };
    } finally {
      const idArgs = Object.fromEntries(Object.entries(args ?? {}).filter(([k]) => ["code", "id", "state", "to", "thread_id", "limit"].includes(k)));
      await db.query("INSERT INTO audit_log (actor_user_id, actor_service, action, subject_type, subject_id, detail) VALUES ($1, $2, 'mcp_tool_called', 'mcp_grant', $3, $4)",
        [who.userId, `mcp:${who.app}`, who.grantId, JSON.stringify({ tool, ok, error, args: idArgs, ms: Date.now() - started })]).catch((e) => console.error("[mcp] audit", e));
    }
  };
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

  server.registerTool("list_content", {
    title: "List production content",
    description: "Content items in the production pipeline, newest first: code (SAIF-000123), title, lifecycle state, priority, pillar, deadline, current script version.",
    inputSchema: z.object({
      state: z.string().max(60).optional().describe("Only items in this lifecycle state, e.g. script_ready_for_review"),
      search: z.string().max(100).optional().describe("Text in the title, or a code"),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    annotations: read,
  }, run("list_content", "saif:read", (a) => T.listContent(db, a)));

  server.registerTool("get_content", {
    title: "Get one content item",
    description: "One content item by code: its creative brief, status, and current script (with whether Hakim approved that exact version).",
    inputSchema: z.object({ code: z.string().min(4).max(20).describe("Content code, e.g. SAIF-000123") }),
    annotations: read,
  }, run("get_content", "saif:read", (a) => T.getContent(db, a.code)));

  server.registerTool("get_brand_knowledge", {
    title: "Brand knowledge approved for AI chats",
    description: "Brand facts, voice, positioning and restrictions that Hakim approved for AI chats. Anything not here is not approved: don't invent personal facts.",
    inputSchema: z.object({}),
    annotations: read,
  }, run("get_brand_knowledge", "saif:read", () => T.brandKnowledge(db)));

  server.registerTool("list_war_room_conversations", {
    title: "List War Room conversations",
    description: "Recent conversations between Hakim and the AI organization (Chief Creative Director, Editorial Director, Chief Intelligence Officer).",
    inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
    annotations: read,
  }, run("list_war_room_conversations", "saif:read", (a) => T.listThreads(db, a.limit)));

  server.registerTool("get_war_room_conversation", {
    title: "Read a War Room conversation",
    description: "All messages, assignments, reports and deliverables in one War Room conversation.",
    inputSchema: z.object({ id: z.string().uuid().describe("Conversation id from list_war_room_conversations") }),
    annotations: read,
  }, run("get_war_room_conversation", "saif:read", (a) => T.getThread(db, a.id)));

  if (who.scopes.includes("saif:propose")) {
    const draft = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
    server.registerTool("propose_war_room_message", {
      title: "Draft a War Room message",
      description: "Drafts a message to one agent or the whole AI organization. It is NOT sent: Hakim reviews it in the War Room and sends or rejects it.",
      inputSchema: z.object({
        to: z.enum([...ORG_AGENTS, "all"]),
        body: z.string().min(1).max(8000),
        thread_id: z.string().uuid().optional().describe("Reply in this conversation instead of starting a new one"),
      }),
      annotations: draft,
    }, run("propose_war_room_message", "saif:propose", (a) => T.proposeWarRoomMessage(db, who, { to: a.to, body: a.body, threadId: a.thread_id })));

    server.registerTool("propose_script_draft", {
      title: "Draft a script for a content item",
      description: "Submits a script draft for a content item. It is NOT saved as a script until Hakim accepts it, and an accepted draft still needs his normal script approval.",
      inputSchema: z.object({
        code: z.string().min(4).max(20),
        title: z.string().min(1).max(140),
        body: z.string().min(20).max(20000).describe("The full script as Hakim would say it"),
        hooks: z.array(z.string().max(400)).max(5).optional(),
        notes: z.string().max(2000).optional().describe("Anything Hakim should know when reviewing"),
      }),
      annotations: draft,
    }, run("propose_script_draft", "saif:propose", (a) => T.proposeScriptDraft(db, who, a)));
  }
  return server;
}
