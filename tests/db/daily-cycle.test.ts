import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProviderError, type AgentProvider, type ModelRequest, type ModelResult } from "../../src/agents/provider.ts";
import { approveAgentVersion, createAgentVersion } from "../../src/agents/queue.ts";
import { runAgentTasks } from "../../src/agents/runner.ts";
import { advanceCycle, cancelCycle, dataFreshness, getCycleSettings, nyClock, parseCycleSettings, runDailyCycle, saveCycleSettings, startCycle } from "../../src/cycle/daily.ts";
import { TEST_DB, freshDb } from "./helpers.ts";

// Directive section 9: the daily cycle runs research -> plan -> briefs -> script drafts on its own each morning, through the
// normal agent queue, and never publishes. Steps that fail are reported; later steps carry on where they can.

let db: pg.Client, pool: pg.Pool;
let owner: { id: string; role: string };
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const tx = async <T>(fn: () => Promise<T>) => { await db.query("BEGIN"); try { const r = await fn(); await db.query("COMMIT"); return r; } catch (e) { await db.query("ROLLBACK"); throw e; } };

class Fake implements AgentProvider {
  calls: ModelRequest[] = [];
  constructor(readonly name: "openai" | "xai" | "anthropic", private answer: (req: ModelRequest) => unknown) {}
  async complete(req: ModelRequest): Promise<ModelResult> {
    this.calls.push(req);
    const out = this.answer(req);
    if (out instanceof ProviderError) throw out;
    return { output: out, model: req.model, inputTokens: 1000, outputTokens: 500, costUsd: 0.02, stopReason: "completed" };
  }
}

const brief = (title: string) => ({
  working_title: title, workflow: "short_form", objective: "Test objective", pillar: "Test pillar", target_audience: "Test audience",
  core_message: "Test message", emotional_response: "", evidence: "", hook_direction: "Hook", recommended_duration_s: 30, visual_direction: "",
  recording_environment: "", cta: "", experiment_design: "", primary_metric: "views", secondary_metrics: [], deadline: "", priority: "p2",
  notes_for_editorial: "", notes_for_owner: "",
});
const rec = (rank: number) => ({ rank, working_title: `Test idea ${rank}`, workflow: "short_form", angle: "Angle", why: "Why", evidence: "" });
let grokFails = false;
const grok = new Fake("xai", () => grokFails ? new ProviderError("test refusal", "fatal") :
  ({ summary: "Test research summary for today.", opportunities: [{ topic: "Test topic", why_now: "now", evidence: "", sources: [{ url: "https://example.com", what: "x" }] }], competitor_moves: [], cautions: [] }));
const ccd = new Fake("openai", (req) => req.prompt.startsWith("Today's plan")
  ? { recommendations: [rec(2), rec(1), rec(3)], notes_for_owner: "" }
  : brief(`Brief for ${/#(\d)/.exec(req.prompt)?.[1]}`));
const claude = new Fake("anthropic", () => ({ title: "x" }));
const run = () => runAgentTasks(db, { providers: { openai: ccd, xai: grok, anthropic: claude }, limit: 10, monthlyCapUsd: 25 });

beforeAll(async () => {
  db = await freshDb();
  pool = new pg.Pool({ connectionString: TEST_DB, max: 4 });
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Hakim','owner') RETURNING id")).id, role: "owner" };
  for (const [slug, model] of [["creative_director", "gpt-6.3-astra"], ["intelligence_director", "grok-4.7"], ["editorial_director", "claude-opus-5-5"]] as const) {
    const v = await tx(() => createAgentVersion(db, owner.id, slug, { instructions: `You are ${slug}.`, model, effort: "medium", dailyBudgetUsd: 5, maxTokensPerRun: 4000 }));
    await tx(() => approveAgentVersion(db, owner, v.id, v.content_hash));
  }
});
afterAll(async () => { await pool.end(); await db.end(); });

describe("daily cycle", () => {
  it("checks settings and New York time", async () => {
    expect(nyClock(new Date("2026-12-17T12:59:00Z"))).toEqual({ date: "2026-12-17", time: "07:59" });
    expect(nyClock(new Date("2026-07-01T03:30:00Z"))).toEqual({ date: "2026-06-30", time: "23:30" });
    expect(parseCycleSettings({ enabled: "on", startTime: "8:00", briefsPerDay: 5 }).ok).toBe(false);
    expect(parseCycleSettings({ enabled: "on", startTime: "08:00", briefsPerDay: 9 }).ok).toBe(false);
    expect((await getCycleSettings(pool)).settings).toEqual({ enabled: true, startTime: "08:00", briefsPerDay: 5, research: true });
    await expect(saveCycleSettings(pool, { id: owner.id, role: "admin" }, { enabled: true, startTime: "08:00", briefsPerDay: 2, research: true })).rejects.toThrow(/Only the owner/);
    await saveCycleSettings(pool, owner, { enabled: true, startTime: "08:00", briefsPerDay: 2, research: true });
    const f = await dataFreshness(pool);
    expect(f.instagram).toMatchObject({ last_success: null, stale: true });
  });

  it("waits for 8 AM, then runs research -> plan -> briefs -> script drafts, and never twice a day", async () => {
    expect(await runDailyCycle(pool, new Date("2026-12-17T12:55:00Z"))).toMatchObject({ started: false });
    const t0 = new Date("2026-12-17T13:00:30Z");
    expect(await runDailyCycle(pool, t0)).toMatchObject({ started: true });
    const cy = await one("SELECT * FROM daily_cycles");
    expect(cy).toMatchObject({ status: "running", trigger: "schedule" });
    expect(cy.log[0].message).toMatch(/Stale: instagram, tiktok, youtube, competitors/);

    expect(await advanceCycle(pool, cy.id, t0)).toBe("waiting for research");
    await run();                                     // Grok researches with live search
    expect(grok.calls[0]!.liveSearch).toBe(true);
    expect(await advanceCycle(pool, cy.id, t0)).toBe("plan requested");
    await run();                                     // Chief ranks recommendations
    expect(ccd.calls[0]!.prompt).toContain("Test research summary");
    expect(ccd.calls[0]!.system).toContain("Recommend exactly 2");
    expect(await advanceCycle(pool, cy.id, t0)).toBe("2 briefs requested");
    await run();                                     // two briefs -> content items + script draft tasks
    expect(await advanceCycle(pool, cy.id, t0)).toBe("done");

    const done = await one("SELECT * FROM daily_cycles WHERE id = $1", [cy.id]);
    expect(done.status).toBe("done");
    expect(done.content_codes).toHaveLength(2);
    const items = (await db.query("SELECT working_title, lifecycle_state::text AS s FROM master_contents ORDER BY master_code")).rows;
    expect(items).toEqual([{ working_title: "Brief for 1", s: "script_requested" }, { working_title: "Brief for 2", s: "script_requested" }]);
    const scripts = (await db.query("SELECT status::text AS s, requires_approval FROM agent_tasks WHERE kind = 'script_draft'")).rows;
    expect(scripts).toEqual([{ s: "ready", requires_approval: true }, { s: "ready", requires_approval: true }]);
    // Ranked: the plan's #1 is briefed first even though the model listed #2 first.
    expect(ccd.calls[1]!.prompt).toContain("Test idea 1");

    expect(await runDailyCycle(pool, new Date("2026-12-17T15:00:00Z"))).toMatchObject({ started: false });
    await expect(startCycle(pool, { trigger: "manual", userId: owner.id, now: new Date("2026-12-17T15:00:00Z") })).rejects.toThrow(/already ran/);
    expect((await one("SELECT count(*)::int AS n FROM agent_tasks WHERE kind = 'publish'"))?.n ?? 0).toBe(0);
  });

  it("goes on without research when Grok fails, and stops when the plan can't be made", async () => {
    grokFails = true;
    const day = new Date("2026-12-18T13:05:00Z");
    const id = await startCycle(pool, { trigger: "manual", userId: owner.id, now: day });
    await run();
    expect(await advanceCycle(pool, id, day)).toBe("plan requested");
    const cy = await one("SELECT log FROM daily_cycles WHERE id = $1", [id]);
    expect(cy.log.at(-2).message).toMatch(/Going on without research: research failed: test refusal/);
    // The plan never comes back (provider not run): after an hour the cycle stops with the reason.
    expect(await advanceCycle(pool, id, new Date(day.getTime() + 61 * 60_000))).toBe("failed");
    expect((await one("SELECT error FROM daily_cycles WHERE id = $1", [id])).error).toMatch(/plan not back after 60 minutes/);
    grokFails = false;
  });

  it("lets only the owner stop a running cycle, and a stopped day can start again", async () => {
    const day = new Date("2026-12-19T13:05:00Z");
    const id = await startCycle(pool, { trigger: "manual", userId: owner.id, now: day });
    await expect(cancelCycle(pool, { id: owner.id, role: "admin" }, id)).rejects.toThrow(/Only the owner/);
    await cancelCycle(pool, owner, id);
    expect((await one("SELECT status FROM daily_cycles WHERE id = $1", [id])).status).toBe("cancelled");
    await startCycle(pool, { trigger: "manual", userId: owner.id, now: day });
  });
});
