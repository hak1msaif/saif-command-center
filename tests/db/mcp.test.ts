import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  allowedRedirect, AuthorizePageError, endpoints, issueCode, OAuthError, redirectMatches, registerClient, revokeConnection, tokenRequest,
  validateAuthorize, verifyAccessToken, type McpPrincipal,
} from "../../src/mcp/oauth.ts";
import { buildMcpServer } from "../../src/mcp/server.ts";
import { decideProposal } from "../../src/mcp/tools.ts";
import { freshDb } from "./helpers.ts";

// Chief's Dec 15 item 5: a secure MCP server so Hakim's existing AI chats can reach the Command Center.
const BASE = "https://app.example.test";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
let db: pg.Client;
let owner: { id: string; role: string };
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const tx = async <T>(fn: () => Promise<T>) => { await db.query("BEGIN"); try { const r = await fn(); await db.query("COMMIT"); return r; } catch (e) { await db.query("COMMIT"); throw e; } };
const pkce = () => { const v = randomBytes(32).toString("base64url"); return { verifier: v, challenge: createHash("sha256").update(v).digest("base64url") }; };

async function connect(scope = "saif:read saif:propose") {
  const client = await registerClient(db, { client_name: "Claude", redirect_uris: [CLAUDE] });
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({ client_id: client.client_id, redirect_uri: CLAUDE, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1", scope, resource: `${BASE}/api/mcp` });
  const req = await validateAuthorize(db, BASE, q);
  const code = await issueCode(db, owner, req, req.scopes);
  const tokens = await tx(() => tokenRequest(db, BASE, new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE, client_id: client.client_id, code_verifier: verifier, resource: `${BASE}/api/mcp` })));
  return { client, code, verifier, tokens };
}

beforeAll(async () => {
  db = await freshDb();
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Hakim','owner') RETURNING id")).id, role: "owner" };
});
afterAll(async () => { await db?.end(); });

describe("MCP OAuth", () => {
  it("only lets Claude, Claude Code and ChatGPT register", async () => {
    expect(allowedRedirect(CLAUDE)).toBe(true);
    expect(allowedRedirect("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(allowedRedirect("https://chatgpt.com/connector/oauth/abc_123")).toBe(true);
    expect(allowedRedirect("http://localhost:43123/callback")).toBe(true);
    expect(allowedRedirect("https://evil.example/callback")).toBe(false);
    expect(allowedRedirect("https://claude.ai.evil.example/api/mcp/auth_callback")).toBe(false);
    await expect(registerClient(db, { redirect_uris: ["https://evil.example/cb"] })).rejects.toBeInstanceOf(OAuthError);
    await expect(registerClient(db, { redirect_uris: [CLAUDE], token_endpoint_auth_method: "client_secret_basic" })).rejects.toBeInstanceOf(OAuthError);
    expect(redirectMatches(["http://127.0.0.1/callback"], "http://127.0.0.1:5555/callback")).toBe(true);
    expect(redirectMatches([CLAUDE], "https://chatgpt.com/connector_platform_oauth_redirect")).toBe(false);
  });

  it("refuses an unregistered redirect on the page, and wrong PKCE or resource back to the app", async () => {
    const c = await registerClient(db, { redirect_uris: [CLAUDE] });
    const base = { client_id: c.client_id, redirect_uri: CLAUDE, response_type: "code", code_challenge: "x".repeat(43), code_challenge_method: "S256" };
    await expect(validateAuthorize(db, BASE, new URLSearchParams({ ...base, redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect" }))).rejects.toBeInstanceOf(AuthorizePageError);
    await expect(validateAuthorize(db, BASE, new URLSearchParams({ ...base, code_challenge_method: "plain" }))).rejects.toMatchObject({ error: "invalid_request" });
    await expect(validateAuthorize(db, BASE, new URLSearchParams({ ...base, resource: "https://other.example/mcp" }))).rejects.toMatchObject({ error: "invalid_target" });
    await expect(issueCode(db, { id: owner.id, role: "admin" }, await validateAuthorize(db, BASE, new URLSearchParams(base)), ["saif:read"])).rejects.toMatchObject({ error: "access_denied" });
  });

  it("exchanges a code once with PKCE, rotates refresh tokens, and revokes everything on reuse", async () => {
    const { client, code, verifier, tokens } = await connect();
    expect(tokens.scope).toBe("saif:read saif:propose");
    expect(tokens.access_token).toMatch(/^saif_at_/);
    const stored = await one("SELECT count(*)::int AS n FROM mcp_tokens WHERE token_sha256 = $1", [tokens.access_token]);
    expect(stored.n).toBe(0);   // only hashes are stored
    expect(await verifyAccessToken(db, BASE, tokens.access_token)).toMatchObject({ app: "Claude", scopes: ["saif:read", "saif:propose"] });
    expect(await verifyAccessToken(db, "https://other.example", tokens.access_token)).toBeNull();   // audience-bound

    // The same code again: refused, and the connection it created is revoked.
    await expect(tx(() => tokenRequest(db, BASE, new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE, client_id: client.client_id, code_verifier: verifier }))))
      .rejects.toMatchObject({ error: "invalid_grant" });
    expect(await verifyAccessToken(db, BASE, tokens.access_token)).toBeNull();

    const b = await connect();
    const wrong = pkce();
    const c2 = await registerClient(db, { redirect_uris: [CLAUDE] });
    const req = await validateAuthorize(db, BASE, new URLSearchParams({ client_id: c2.client_id, redirect_uri: CLAUDE, response_type: "code", code_challenge: pkce().challenge, code_challenge_method: "S256" }));
    const code2 = await issueCode(db, owner, req, ["saif:read"]);
    await expect(tx(() => tokenRequest(db, BASE, new URLSearchParams({ grant_type: "authorization_code", code: code2, redirect_uri: CLAUDE, client_id: c2.client_id, code_verifier: wrong.verifier }))))
      .rejects.toMatchObject({ error: "invalid_grant", message: "PKCE verification failed" });

    const r1 = await tx(() => tokenRequest(db, BASE, new URLSearchParams({ grant_type: "refresh_token", refresh_token: b.tokens.refresh_token, client_id: b.client.client_id })));
    expect(await verifyAccessToken(db, BASE, r1.access_token)).not.toBeNull();
    await expect(tx(() => tokenRequest(db, BASE, new URLSearchParams({ grant_type: "refresh_token", refresh_token: b.tokens.refresh_token, client_id: b.client.client_id }))))
      .rejects.toMatchObject({ error: "invalid_grant" });
    expect(await verifyAccessToken(db, BASE, r1.access_token)).toBeNull();   // reuse revoked the whole connection
    const reasons = (await db.query("SELECT detail->>'reason' AS r FROM audit_log WHERE action = 'mcp_connection_revoked'")).rows.map((x) => x.r);
    expect(reasons).toEqual(expect.arrayContaining(["authorization code used twice", "refresh token reused"]));
  });

  it("disconnecting in Settings stops the chat immediately", async () => {
    const { tokens } = await connect();
    const who = (await verifyAccessToken(db, BASE, tokens.access_token))!;
    await revokeConnection(db, owner, who.grantId);
    expect(await verifyAccessToken(db, BASE, tokens.access_token)).toBeNull();
  });
});

describe("MCP tools", () => {
  let who: McpPrincipal;
  let readOnly: McpPrincipal;
  let rpcId = 1;
  const call = async (p: McpPrincipal, method: string, params: object = {}) => {
    const handler = createMcpHandler(() => buildMcpServer(db, p), { legacy: "stateless" });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" };
    const res = await handler.fetch(new Request(endpoints(BASE).resource, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }) }),
      { authInfo: { token: "t", clientId: p.clientId, scopes: p.scopes, extra: { principal: p } } });
    const text = await res.text();
    const json = JSON.parse(text.startsWith("event:") || text.startsWith("data:") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text);
    if (json.error) throw new Error(JSON.stringify(json.error));
    return json.result;
  };
  const tool = async (p: McpPrincipal, name: string, args: object = {}) => {
    const r = await call(p, "tools/call", { name, arguments: args });
    return { error: !!r.isError, text: r.content[0].text as string, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };

  beforeAll(async () => {
    who = (await verifyAccessToken(db, BASE, (await connect()).tokens.access_token))!;
    readOnly = (await verifyAccessToken(db, BASE, (await connect("saif:read")).tokens.access_token))!;
    const mc = (await one("INSERT INTO master_contents (working_title, objective) VALUES ('Morning routine test', 'Test objective') RETURNING id, master_code")) as { id: string; master_code: string };
    await db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id) VALUES ($1, 'idea_submitted', $2)", [mc.id, owner.id]);
    const s = await one("INSERT INTO scripts (master_content_id, version, body, title) VALUES ($1, 1, 'Test script body that is long enough.', 'v1') RETURNING id", [mc.id]);
    await db.query("UPDATE master_contents SET current_script_id = $1 WHERE id = $2", [s.id, mc.id]);
    // Brand knowledge: all agents, ticked for AI chats, one per director, one private.
    for (const [key, vis, slugs] of [["k/all", "all_agents", []], ["k/chats", "restricted_roles", ["ai_chats"]], ["k/cd", "restricted_roles", ["creative_director"]],
      ["k/ed", "restricted_roles", ["editorial_director"]], ["k/private", "owner_only", []]] as const) {
      await db.query(`INSERT INTO brand_memory_entries (entry_key, version, category, title, body, visibility, allowed_agent_slugs, status, approved_by, approved_at)
        VALUES ($1, 1, 'positioning', $1, 'Text of ' || $1, $2, $3, 'approved', $4, now())`, [key, vis, slugs, owner.id]);
    }
  });

  it("lists read tools for everyone and draft tools only when approved", async () => {
    const names = (r: { tools: Array<{ name: string }> }) => r.tools.map((t) => t.name).sort();
    const reads = ["get_audience", "get_brand_knowledge", "get_breakouts", "get_competitors", "get_content", "get_creative_matches", "get_follower_growth", "get_platform_overview", "get_production_targets", "get_reel_classification", "get_trial_reel_results", "get_video_performance",
      "get_war_room_conversation", "list_content", "list_videos", "list_war_room_conversations"];
    expect(names(await call(who, "tools/list"))).toEqual([...reads, "propose_creative_assignment", "propose_script_draft", "propose_war_room_message"].sort());
    expect(names(await call(readOnly, "tools/list"))).toEqual(reads);
  });

  it("serves analytics over MCP to a read-only connection, audited with its filters", async () => {
    const ov = await tool(readOnly, "get_platform_overview", { days: 7 });
    expect(ov.error).toBe(false);
    expect(ov.data.window.days).toBe(7);
    expect((await tool(readOnly, "list_videos", { platform: "youtube", limit: 5 })).data).toMatchObject({ total: 0, videos: [] });
    expect((await tool(readOnly, "get_video_performance", { id: "nope" })).text).toMatch(/No video/);
    const last = await one("SELECT detail FROM audit_log WHERE action = 'mcp_tool_called' AND subject_id = $1 AND detail->>'tool' = 'list_videos'", [readOnly.grantId]);
    expect(last.detail.args).toMatchObject({ platform: "youtube", limit: 5 });
  });

  it("reads content and only the brand knowledge ticked for AI chats", async () => {
    const list = await tool(who, "list_content", {});
    expect(list.data[0]).toMatchObject({ title: "Morning routine test", state: "idea_submitted", script_version: 1 });
    const item = await tool(who, "get_content", { code: list.data[0].code });
    expect(item.data).toMatchObject({ brief: { objective: "Test objective" }, current_script: { version: 1, approved_by_owner: false } });
    // A chat reads what its director role is approved for, plus entries ticked for AI chats; never private ones.
    const keys = async (p: McpPrincipal) => (await tool(p, "get_brand_knowledge")).data.entries.map((k: { key: string }) => k.key);
    expect(await keys(who)).toEqual(["k/all", "k/chats", "k/ed"]);                               // Claude = Editorial Director
    expect(await keys({ ...who, app: "ChatGPT" })).toEqual(["k/all", "k/cd", "k/chats"]);          // ChatGPT = Creative Director
    expect(await keys({ ...who, app: "Claude Code (on a computer)" })).toEqual(["k/chats"]);     // anything else: chat ticks only
    expect((await tool(who, "get_brand_knowledge")).data).toMatchObject({ count: 3, reading_as: expect.stringMatching(/editorial director/) });
    expect((await tool(who, "get_content", { code: "SAIF-999999" })).text).toBe("No content item SAIF-999999");
    const audited = await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'mcp_tool_called' AND subject_id = $1", [who.grantId]);
    expect(audited.n).toBeGreaterThanOrEqual(4);
  });

  it("drafts wait for the owner; approving sends the message or saves a script version", async () => {
    const code = (await tool(who, "list_content")).data[0].code;
    const m = await tool(who, "propose_war_room_message", { to: "creative_director", body: "TEST: plan three test videos." });
    expect(m.data.status).toMatch(/waiting/);
    expect((await one("SELECT count(*)::int AS n FROM agent_messages")).n).toBe(0);   // nothing sent yet
    const s = await tool(who, "propose_script_draft", { code, title: "Chat draft", body: "A draft script from a chat, long enough.", hooks: ["Hook one"] });
    await expect(tool(readOnly, "propose_war_room_message", { to: "all", body: "x" })).rejects.toThrow(/not found/);   // not listed, not callable

    await db.query("BEGIN");
    expect(await decideProposal(db, owner, m.data.proposal_id, true)).toMatch(/Sent to the War Room/);
    expect(await decideProposal(db, owner, s.data.proposal_id, true)).toMatch(/script version 2/);
    await db.query("COMMIT");
    expect((await one("SELECT count(*)::int AS n FROM agent_tasks WHERE kind = 'org_message'")).n).toBe(1);
    const v2 = (await tool(who, "get_content", { code })).data.current_script;
    expect(v2).toMatchObject({ version: 2, title: "Chat draft", approved_by_owner: false });
    await db.query("BEGIN");
    await expect(decideProposal(db, owner, m.data.proposal_id, true)).rejects.toThrow(/already decided/);
    await db.query("ROLLBACK");
  });
});
