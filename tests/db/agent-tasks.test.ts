import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decideEntry, importDocument } from "../../src/brand/knowledge.ts";
import { ProviderError, type AgentProvider, type ModelRequest, type ModelResult } from "../../src/agents/provider.ts";
import { classify } from "../../src/agents/providers/anthropic.ts";
import { approveAgentVersion, cancelTask, createAgentVersion, createTask, decideTask, retryTask, setAgentEnabled } from "../../src/agents/queue.ts";
import { runAgentTasks } from "../../src/agents/runner.ts";
import Anthropic from "@anthropic-ai/sdk";
import { expectDbError, freshDb } from "./helpers.ts";

// Directive section 18: durable queue, budgets, timeouts, retries, owner approval; section 8: Claude takes assignments from the queue.

let db: pg.Client;
let owner: { id: string; role: string }, admin: { id: string; role: string };
let code: string;
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const tx = async <T>(fn: () => Promise<T>) => { await db.query("BEGIN"); try { const r = await fn(); await db.query("COMMIT"); return r; } catch (e) { await db.query("ROLLBACK"); throw e; } };

const DRAFT = {
  title: "Why I quit", hooks: [{ label: "A", text: "I walked away at 19." }, { label: "B", text: "Nobody tells you this." }],
  body: "Line one of the script.\nLine two of the script.", visual_hook: "Close-up", on_screen_text: "", broll: "", delivery_notes: "Calm",
  cta: "Follow for part 2", captions: { instagram: "ig", tiktok: "tt", youtube: "yt" }, estimated_seconds: 45, notes_for_owner: "Check the age claim.",
};

class FakeProvider implements AgentProvider {
  readonly name = "anthropic" as const;
  calls: ModelRequest[] = [];
  queue: Array<ModelResult | ProviderError> = [];
  async complete(req: ModelRequest): Promise<ModelResult> {
    this.calls.push(req);
    const next = this.queue.shift() ?? { output: DRAFT, model: req.model, inputTokens: 1000, outputTokens: 2000, costUsd: 0.044, stopReason: "end_turn" };
    if (next instanceof ProviderError) throw next;
    return next;
  }
}
const fake = new FakeProvider();
const run = (now = new Date()) => runAgentTasks(db, { providers: { anthropic: fake }, now, limit: 5, monthlyCapUsd: 25 });
const task = (id: string) => one("SELECT status::text AS status, attempts, blocked_reason, last_error, output_sha256, cost_usd, next_attempt_at FROM agent_tasks WHERE id = $1", [id]);
const VERSION = { instructions: "You are the Editorial Director.", model: "claude-opus-5-5", effort: "medium" as const, dailyBudgetUsd: 2, maxTokensPerRun: 16000 };

beforeAll(async () => {
  db = await freshDb();
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Owner','owner') RETURNING id")).id, role: "owner" };
  admin = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@example.com','Ops','admin') RETURNING id")).id, role: "admin" };
  const mc = await one("INSERT INTO master_contents (working_title, objective) VALUES ('Why I quit', 'Explain the decision') RETURNING id, master_code");
  await db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id) VALUES ($1, 'idea_submitted', $2)", [mc.id, owner.id]);
  code = mc.master_code;
});
afterAll(async () => { await db?.end(); });

describe("agent task queue", () => {
  it("blocks tasks for an agent with no approved version, and runs them once the owner approves one", async () => {
    const t = await tx(() => createTask(db, admin.id, { kind: "script_draft", args: { master_code: code, notes: "Keep it under a minute" } }));
    expect(t.task_code).toMatch(/^AT-\d{4}-\d{6}$/);
    await run();
    expect(await task(t.id)).toMatchObject({ status: "blocked", blocked_reason: expect.stringMatching(/^Agent not set up/) });
    expect(fake.calls).toHaveLength(0);

    const v = await tx(() => createAgentVersion(db, admin.id, "editorial_director", VERSION));
    await expectDbError(tx(() => approveAgentVersion(db, admin, v.id, v.content_hash)), /Only the owner/);
    await expectDbError(tx(() => approveAgentVersion(db, owner, v.id, "0".repeat(64))), /changed after you reviewed/);
    // The database guard still refuses activation without an approval of the exact hash.
    const agent = await one("SELECT id FROM ai_agents WHERE slug = 'editorial_director'");
    await expectDbError(db.query("UPDATE ai_agents SET active_version_id = $1 WHERE id = $2", [v.id, agent.id]), /owner approval/);
    await tx(() => approveAgentVersion(db, owner, v.id, v.content_hash));
    expect(await task(t.id)).toMatchObject({ status: "ready" });
  });

  it("only sends approved brand knowledge for this agent, then waits for the owner's decision", async () => {
    await tx(() => importDocument(db, owner.id, "# Story\nI started at 19.\n\n# Private money\nPRIVATE: revenue numbers.", "Brief"));
    await tx(() => decideEntry(db, owner, "brief/story", 1, { kind: "some", agents: ["editorial_director"] }));
    const s = await run();
    expect(s.ran[0]!.outcome).toBe("awaiting approval");
    const req = fake.calls[0]!;
    expect(req.model).toBe("claude-opus-5-5");
    expect(req.effort).toBe("medium");
    expect(req.system).toContain("I started at 19.");
    expect(req.system).not.toContain("revenue numbers");
    expect(req.prompt).toContain("Keep it under a minute");
    expect(req.prompt).toContain("Explain the decision");
    const t = await one("SELECT id, output_sha256 FROM agent_tasks ORDER BY created_at LIMIT 1");
    expect(await task(t.id)).toMatchObject({ status: "awaiting_approval", cost_usd: "0.044000" });
    expect(await one("SELECT count(*)::int AS n FROM agent_runs WHERE agent_task_id = $1 AND status = 'succeeded'", [t.id])).toEqual({ n: 1 });
    // Nothing was applied yet.
    expect(await one("SELECT count(*)::int AS n FROM scripts")).toEqual({ n: 0 });

    await expectDbError(tx(() => decideTask(db, admin, t.id, "accept", t.output_sha256)), /Only the owner/);
    await expectDbError(tx(() => decideTask(db, owner, t.id, "accept", "f".repeat(64))), /changed after you reviewed/);
    const note = await tx(() => decideTask(db, owner, t.id, "accept", t.output_sha256));
    expect(note).toMatch(/script version 1/);
    const script = await one("SELECT s.version, s.author_agent_id, s.hooks, mc.current_script_id = s.id AS current FROM scripts s JOIN master_contents mc ON mc.id = s.master_content_id");
    expect(script).toMatchObject({ version: 1, current: true });
    expect(script.hooks).toHaveLength(2);
    // The content still needs the normal script approval; accepting a draft doesn't approve it.
    expect(await one("SELECT lifecycle_state::text AS s FROM master_contents WHERE master_code = $1", [code])).toEqual({ s: "idea_submitted" });
    await expectDbError(db.query("UPDATE agent_tasks SET status = 'ready' WHERE id = $1", [t.id]), /is closed/);
    const events = (await db.query("SELECT to_status::text AS s FROM agent_task_events WHERE task_id = $1 ORDER BY id", [t.id])).rows.map((r) => r.s);
    expect(events).toEqual(["ready", "blocked", "ready", "running", "awaiting_approval", "completed"]);
  });

  it("retries temporary errors with backoff, blocks on missing credits, and fails after the attempt limit", async () => {
    const t = await tx(() => createTask(db, admin.id, { kind: "script_draft", args: { master_code: code } }));
    fake.queue.push(new ProviderError("Claude API rate limit; will retry", "retry"));
    const now = new Date();
    await run(now);
    const a = await task(t.id);
    expect(a).toMatchObject({ status: "ready", attempts: 1, last_error: expect.stringMatching(/rate limit/) });
    expect(new Date(a.next_attempt_at).getTime()).toBeGreaterThan(now.getTime());
    await run(now);   // not due yet
    expect((await task(t.id)).attempts).toBe(1);

    fake.queue.push(new ProviderError("The Anthropic account has no credits; add credits in the Claude Console, then retry", "blocked"));
    await run(new Date(now.getTime() + 3 * 60_000));
    expect(await task(t.id)).toMatchObject({ status: "blocked", blocked_reason: expect.stringMatching(/no credits/) });

    await tx(() => retryTask(db, admin.id, t.id));
    fake.queue.push(new ProviderError("x", "retry"), new ProviderError("x", "retry"), new ProviderError("x", "retry"));
    let at = now.getTime();
    for (let i = 0; i < 3; i++) { at += 20 * 60_000; await run(new Date(at)); }
    expect(await task(t.id)).toMatchObject({ status: "failed", attempts: 3 });
    await tx(() => cancelTask(db, admin.id, t.id));
    await expectDbError(tx(() => retryTask(db, admin.id, t.id)), /Only failed or blocked/);
  });

  it("gives model calls 5 minutes, and more time when a timed-out task is retried", async () => {
    const t = await tx(() => createTask(db, admin.id, { kind: "script_draft", args: { master_code: code } }));
    const timeout = async () => (await one("SELECT timeout_seconds FROM agent_tasks WHERE id = $1", [t.id])).timeout_seconds;
    expect(await timeout()).toBe(300);
    const late = new ProviderError("xAI didn't answer within the task's time limit", "retry");
    fake.queue.push(late, late, late);
    let at = Date.now();
    for (let i = 0; i < 3; i++) { await run(new Date(at)); at += 20 * 60_000; }
    expect(fake.calls.at(-1)?.timeoutMs).toBe(300_000);
    expect(await task(t.id)).toMatchObject({ status: "failed" });
    await tx(() => retryTask(db, admin.id, t.id));
    expect(await timeout()).toBe(600);
    await tx(() => cancelTask(db, admin.id, t.id));
  });

  it("rejects answers that don't match the expected shape and never runs past the daily budget", async () => {
    const t = await tx(() => createTask(db, admin.id, { kind: "script_draft", args: { master_code: code } }));
    fake.queue.push({ output: { title: "missing everything" }, model: "claude-opus-5-5", inputTokens: 10, outputTokens: 10, costUsd: 0.0002, stopReason: "end_turn" });
    const s = await run();
    expect(s.ran[0]!.outcome).toMatch(/^retrying: The answer didn't match/);

    // Spend today close to the $2 budget: worst case of one more call (16k output tokens at $20/MTok = $0.32) doesn't fit.
    const agent = await one("SELECT id, active_version_id FROM ai_agents WHERE slug = 'editorial_director'");
    // The spend is dated at the run's own clock, so the check holds even when CI crosses midnight UTC.
    const later = new Date(Date.now() + 10 * 60_000);
    await db.query("INSERT INTO agent_runs (agent_id, agent_version_id, status, model, cost_usd, created_at) VALUES ($1, $2, 'succeeded', 'claude-opus-5-5', 1.9, $3)", [agent.id, agent.active_version_id, later]);
    const before = fake.calls.length;
    await run(later);
    expect(fake.calls.length).toBe(before);
    expect(await task(t.id)).toMatchObject({ status: "ready", last_error: expect.stringMatching(/Daily budget/) });
    await tx(() => cancelTask(db, owner.id, t.id));
  });

  it("blocks tasks whose provider isn't connected, and holds dependent tasks until their dependency completes", async () => {
    const t = await tx(() => createTask(db, admin.id, { kind: "script_draft", args: { master_code: code } }));
    await runAgentTasks(db, { providers: {}, limit: 1 });
    expect(await task(t.id)).toMatchObject({ status: "blocked", blocked_reason: expect.stringMatching(/^Not connected/) });

    const dep = await tx(() => createTask(db, admin.id, { kind: "script_draft", args: { master_code: code }, dependsOn: [t.id] }));
    expect(await task(dep.id)).toMatchObject({ status: "pending" });
    await tx(() => cancelTask(db, admin.id, t.id));
    await run();
    expect(await task(dep.id)).toMatchObject({ status: "blocked", blocked_reason: expect.stringMatching(/depends on/) });
  });

  it("turning an agent off blocks its tasks; turning it back on releases them", async () => {
    await tx(() => setAgentEnabled(db, owner, "editorial_director", false));
    const t = await tx(() => createTask(db, admin.id, { kind: "script_draft", args: { master_code: code } }));
    await run();
    expect(await task(t.id)).toMatchObject({ status: "blocked", blocked_reason: expect.stringMatching(/turned off/) });
    await expectDbError(tx(() => setAgentEnabled(db, admin, "editorial_director", true)), /Only the owner/);
    await tx(() => setAgentEnabled(db, owner, "editorial_director", true));
    expect(await task(t.id)).toMatchObject({ status: "ready" });
    await expectDbError(tx(() => setAgentEnabled(db, owner, "creative_director", true)), /Approve a version/);
    await expectDbError(tx(() => createAgentVersion(db, owner.id, "creative_director", VERSION)), /runs on openai/);
  });

  it("sorts Claude API errors into retry, blocked and fatal", () => {
    const h = new Headers();
    expect(classify(new Anthropic.RateLimitError(429, {}, "rate", h)).kind).toBe("retry");
    expect(classify(new Anthropic.AuthenticationError(401, {}, "bad key", h)).kind).toBe("blocked");
    expect(classify(new Anthropic.BadRequestError(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }, undefined, h)).message).toMatch(/no credits/);
    expect(classify(new Anthropic.BadRequestError(400, {}, "invalid schema", h)).kind).toBe("fatal");
    expect(classify(new Anthropic.InternalServerError(529, {}, "overloaded", h)).kind).toBe("retry");
  });
});
