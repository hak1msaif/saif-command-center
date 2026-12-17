import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProviderError, type AgentProvider, type ModelRequest, type ModelResult } from "../../src/agents/provider.ts";
import { approveAgentVersion, createAgentVersion } from "../../src/agents/queue.ts";
import { sendOrgMessage } from "../../src/agents/org.ts";
import { agentHousekeeping, readyProviders, runAgentTasks } from "../../src/agents/runner.ts";
import { expectDbError, freshDb } from "./helpers.ts";

// Directive section 18 + Chief's Dec 15 request: agents exchange assignments and reports through the War Room, Hakim talks
// to one agent or everyone, chains stay bounded, budgets and safeguards unchanged.

let db: pg.Client;
let owner: { id: string; role: string };
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const tx = async <T>(fn: () => Promise<T>) => { await db.query("BEGIN"); try { const r = await fn(); await db.query("COMMIT"); return r; } catch (e) { await db.query("ROLLBACK"); throw e; } };

type Answer = (req: ModelRequest) => unknown;
class Fake implements AgentProvider {
  calls: ModelRequest[] = [];
  constructor(readonly name: "openai" | "xai" | "anthropic", private answer: Answer) {}
  async complete(req: ModelRequest): Promise<ModelResult> {
    this.calls.push(req);
    const out = this.answer(req);
    if (out instanceof ProviderError) throw out;
    return { output: out, model: req.model, inputTokens: 500, outputTokens: 300, costUsd: 0.01, stopReason: "completed" };
  }
}
const reply = (text: string, assignments: unknown[] = []) => ({ reply: text, message_type: "report", deliverable_title: "", deliverable: "", assignments });

const ccd = new Fake("openai", (req) => req.prompt.includes("Combine your colleagues' reports")
  ? reply("Team answer: three test hooks, ranked.")
  : reply("I'll ask the team.", [
      { to: "intelligence_director", title: "Test trend scan", instructions: "List two made-up test trends. Test data only." },
      { to: "editorial_director", title: "Test hooks", instructions: "Write two test hooks." },
      { to: "creative_director", title: "Self", instructions: "Should be ignored" },
    ]));
const grok = new Fake("xai", () => reply("Two test trends: A and B.", [{ to: "creative_director", title: "Loop back", instructions: "should be ignored" }]));
const claude = new Fake("anthropic", () => reply("Hook 1, Hook 2."));
const providers = { openai: ccd, xai: grok, anthropic: claude };
const run = () => runAgentTasks(db, { providers, limit: 10, monthlyCapUsd: 25 });

beforeAll(async () => {
  db = await freshDb();
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Hakim','owner') RETURNING id")).id, role: "owner" };
  for (const [slug, model] of [["creative_director", "gpt-6.3-astra"], ["intelligence_director", "grok-4.7"], ["editorial_director", "claude-opus-5-5"]] as const) {
    const v = await tx(() => createAgentVersion(db, owner.id, slug, { instructions: `You are ${slug}.`, model, effort: "medium", dailyBudgetUsd: 1, maxTokensPerRun: 4000 }));
    await tx(() => approveAgentVersion(db, owner, v.id, v.content_hash));
  }
});
afterAll(async () => { await db?.end(); });

describe("AI organization conversations", () => {
  it("routes Hakim's request through the Chief Creative Director, its assignments and back, with no one copying anything", async () => {
    const { threadId } = await tx(() => sendOrgMessage(db, owner, { to: "creative_director", body: "TEST: suggest three test hooks.", isTest: true }));
    await run();   // CCD replies and assigns (self-assignment dropped)
    let tasks = (await db.query("SELECT kind, status::text AS status, depth FROM agent_tasks WHERE thread_id = $1 ORDER BY created_at", [threadId])).rows;
    expect(tasks.map((t) => t.kind)).toEqual(["org_message", "org_assignment", "org_assignment", "org_synthesis"]);
    expect(ccd.calls[0]!.model).toBe("gpt-6.3-astra");
    expect(ccd.calls[0]!.prompt).toContain("You may assign up to 3");
    await run();   // colleagues report; synthesis becomes ready
    await run();   // CCD combines
    tasks = (await db.query("SELECT kind, status::text AS status, depth FROM agent_tasks WHERE thread_id = $1 ORDER BY created_at", [threadId])).rows;
    expect(tasks.every((t) => t.status === "completed")).toBe(true);
    expect(tasks.map((t) => t.depth)).toEqual([0, 1, 1, 1]);
    expect(grok.calls[0]!.prompt).toContain("Test trend scan");
    expect(grok.calls[0]!.prompt).toContain("Leave assignments empty");
    expect(ccd.calls.at(-1)!.prompt).toContain("Two test trends: A and B.");
    expect(ccd.calls.at(-1)!.prompt).toContain("Hook 1, Hook 2.");
    const msgs = (await db.query(
      `SELECT m.message_type AS type, coalesce(fa.slug, 'hakim') AS f, coalesce(ta.slug, CASE WHEN m.to_user_id IS NOT NULL THEN 'hakim' END) AS t
       FROM agent_messages m LEFT JOIN ai_agents fa ON fa.id = m.from_agent_id LEFT JOIN ai_agents ta ON ta.id = m.to_agent_id
       WHERE thread_id = $1 ORDER BY m.id`, [threadId])).rows.map((r) => `${r.f}>${r.t}:${r.type}`);
    expect(msgs).toEqual([
      "hakim>creative_director:message", "creative_director>hakim:report",
      "creative_director>intelligence_director:assignment", "creative_director>editorial_director:assignment",
      expect.stringMatching(/^(intelligence|editorial)_director>creative_director:report$/), expect.stringMatching(/^(intelligence|editorial)_director>creative_director:report$/),
      "creative_director>hakim:report",
    ]);
    // Only 4 assignments-worth of calls: no loops from the ignored self/loop-back assignments.
    expect(ccd.calls.length + grok.calls.length + claude.calls.length).toBe(4);
    expect(await one("SELECT count(*)::int AS n FROM agent_runs")).toEqual({ n: 4 });
    expect(await one("SELECT count(*)::int AS n FROM scripts")).toEqual({ n: 0 });
    await expectDbError(db.query("UPDATE agent_messages SET payload = '{}' WHERE thread_id = $1", [threadId]), /append-only/);

    // Every agent sees the same data packet, captured once when Hakim sent the message.
    const inputs = (await db.query("SELECT input->>'data' AS data FROM agent_tasks WHERE thread_id = $1", [threadId])).rows.map((r) => r.data);
    expect(new Set(inputs).size).toBe(1);
    expect(JSON.parse(inputs[0]!)).toMatchObject({ hakim_last_30_days: expect.any(Object), hakim_breakouts_last_72h: expect.any(Object), competitors_last_30_days: expect.any(Object) });
    for (const c of [ccd.calls[0]!, grok.calls[0]!, claude.calls[0]!]) expect(c.prompt).toContain("Data packet from the Command Center");
    // Only Grok searches the web and X, and only Grok is told how to cite what it finds.
    expect(grok.calls[0]!.liveSearch).toBe(true);
    expect(grok.calls[0]!.system).toContain("You can search the web and X");
    expect(ccd.calls[0]!.liveSearch).toBe(false);
    expect(claude.calls[0]!.system).not.toContain("search the web");
  });

  it("a message to everyone gets one answer from each agent and no hand-offs", async () => {
    const before = ccd.calls.length + grok.calls.length + claude.calls.length;
    const { threadId, tasks } = await tx(() => sendOrgMessage(db, owner, { to: "all", body: "TEST: say hello.", isTest: true }));
    expect(tasks).toHaveLength(3);
    await run();
    const kinds = (await db.query("SELECT kind FROM agent_tasks WHERE thread_id = $1", [threadId])).rows.map((r) => r.kind);
    expect(kinds).toEqual(["org_message", "org_message", "org_message"]);
    expect(ccd.calls.at(-1)!.prompt).toContain("Leave assignments empty");
    expect(ccd.calls.length + grok.calls.length + claude.calls.length - before).toBe(3);
  });

  it("a provider without credits blocks only its own part, and the team answer waits for it", async () => {
    const broke = new Fake("xai", () => new ProviderError("The xAI account has no credits or hit its spending limit; add credits or raise the limit, then retry", "blocked"));
    const { threadId } = await tx(() => sendOrgMessage(db, owner, { to: "creative_director", body: "TEST again." }));
    for (let i = 0; i < 3; i++) await runAgentTasks(db, { providers: { ...providers, xai: broke }, limit: 10 });
    const st = (await db.query("SELECT kind, status::text AS s, blocked_reason FROM agent_tasks WHERE thread_id = $1 ORDER BY created_at", [threadId])).rows;
    expect(st.find((t) => t.s === "blocked")?.blocked_reason).toMatch(/no credits/);
    expect(st.find((t) => t.kind === "org_synthesis")?.s).toBe("pending");
  });

  it("only the owner can message the organization", async () => {
    await expectDbError(tx(() => sendOrgMessage(db, { id: owner.id, role: "admin" }, { to: "all", body: "hi" })), /Only the owner/);
  });
});

describe("worker lanes (one per provider, so agents answer in parallel)", () => {
  it("a lane only claims its own provider's tasks, and bookkeeping runs once for all lanes", async () => {
    const { threadId } = await tx(() => sendOrgMessage(db, owner, { to: "all", body: "TEST: lanes.", isTest: true }));
    const status = async () => Object.fromEntries((await db.query(
      `SELECT a.provider::text AS p, t.status::text AS s FROM agent_tasks t JOIN ai_agents a ON a.id = t.agent_id WHERE t.thread_id = $1`, [threadId])).rows.map((r) => [r.p, r.s]));
    await agentHousekeeping(db);
    expect(await readyProviders(db)).toEqual(expect.arrayContaining(["anthropic", "openai", "xai"]));
    const before = grok.calls.length;
    const lane = await runAgentTasks(db, { providers, limit: 5, monthlyCapUsd: 25, provider: "xai", skipHousekeeping: true });
    expect(lane.ran.length).toBeGreaterThanOrEqual(1);
    expect(grok.calls.length - before).toBe(lane.ran.length);
    expect(await status()).toMatchObject({ xai: "completed", openai: "ready", anthropic: "ready" });
    await runAgentTasks(db, { providers, limit: 5, monthlyCapUsd: 25, provider: "openai", skipHousekeeping: true });
    await runAgentTasks(db, { providers, limit: 5, monthlyCapUsd: 25, provider: "anthropic", skipHousekeeping: true });
    expect(await status()).toMatchObject({ xai: "completed", openai: "completed", anthropic: "completed" });
    expect(await readyProviders(db)).not.toContain("xai");
  });
});
