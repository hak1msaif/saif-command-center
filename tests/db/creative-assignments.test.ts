import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentProvider, ModelRequest, ModelResult } from "../../src/agents/provider.ts";
import { approveAgentVersion, createAgentVersion, createTask, decideTask } from "../../src/agents/queue.ts";
import { runAgentTasks } from "../../src/agents/runner.ts";
import { briefSchema, type CreativeBrief } from "../../src/agents/brief.ts";
import { decideProposal, proposeCreativeAssignment } from "../../src/mcp/tools.ts";
import type { McpPrincipal } from "../../src/mcp/oauth.ts";
import { expectDbError, freshDb } from "./helpers.ts";

// Directive section 8: the Chief files a complete structured assignment; one approval turns it into a content item and a
// queued script draft for the Editorial Director. Nothing recurs and nothing is produced without the owner's acceptance.

let db: pg.Client;
let owner: { id: string; role: string }, admin: { id: string; role: string };
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const tx = async <T>(fn: () => Promise<T>) => { await db.query("BEGIN"); try { const r = await fn(); await db.query("COMMIT"); return r; } catch (e) { await db.query("ROLLBACK"); throw e; } };

const BRIEF: CreativeBrief = {
  working_title: "The first sale I almost lost", workflow: "trial_first", objective: "Convert new viewers into followers", pillar: "Sales lessons",
  target_audience: "Young people starting in remote sales", core_message: "Silence after the price is where deals close",
  emotional_response: "Tension, then relief", evidence: "No breakout data in the packet; based on the sales-lessons pillar.",
  hook_direction: "Start on the moment of silence", recommended_duration_s: 40, visual_direction: "Handheld, close", recording_environment: "Car, daylight",
  cta: "Follow for part 2", experiment_design: "Change only the spoken hook: V1 silence, V2 price, V3 outcome", primary_metric: "Follows per 1,000 views",
  secondary_metrics: ["Shares", "Non-follower reach"], deadline: "2026-12-20", priority: "p1", notes_for_editorial: "Keep the price vague", notes_for_owner: "Check the year of the story.",
};

class FakeOpenAI implements AgentProvider {
  readonly name = "openai" as const;
  calls: ModelRequest[] = [];
  next: unknown = BRIEF;
  async complete(req: ModelRequest): Promise<ModelResult> {
    this.calls.push(req);
    return { output: this.next, model: req.model, inputTokens: 3000, outputTokens: 800, costUsd: 0.056, stopReason: "end_turn" };
  }
}
const fake = new FakeOpenAI();
const run = () => runAgentTasks(db, { providers: { openai: fake }, now: new Date(), limit: 5, monthlyCapUsd: 25 });

beforeAll(async () => {
  db = await freshDb();
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Owner','owner') RETURNING id")).id, role: "owner" };
  admin = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@example.com','Ops','admin') RETURNING id")).id, role: "admin" };
  const v = await tx(() => createAgentVersion(db, admin.id, "creative_director", { instructions: "You are the Chief Creative Director.", model: "gpt-6.2-sol", effort: "medium", dailyBudgetUsd: 2, maxTokensPerRun: 16000 }));
  await tx(() => approveAgentVersion(db, owner, v.id, v.content_hash));
});
afterAll(async () => { await db?.end(); });

describe("structured creative assignments", () => {
  it("the Chief's brief waits for the owner; accepting creates the content item and queues the script draft", async () => {
    const t = await tx(() => createTask(db, admin.id, { kind: "creative_brief", args: { request: "A Trial Reel test on the first sale" } }));
    const input = (await one("SELECT input FROM agent_tasks WHERE id = $1", [t.id])).input;
    expect(input.analytics).toHaveProperty("overview_30d");
    await run();
    expect(fake.calls[0]!.prompt).toMatch(/first sale/);
    const done = await one("SELECT status::text AS status, output_sha256 FROM agent_tasks WHERE id = $1", [t.id]);
    expect(done.status).toBe("awaiting_approval");
    expect(Number((await one("SELECT count(*) FROM master_contents")).count)).toBe(0); // nothing created before acceptance

    await expectDbError(tx(() => decideTask(db, admin, t.id, "accept", done.output_sha256)), /Only the owner/);
    const note = await tx(() => decideTask(db, owner, t.id, "accept", done.output_sha256));
    expect(note).toMatch(/^Created SAIF-\d{6} and asked the Editorial Director for a script \(AT-/);

    const mc = await one("SELECT * FROM master_contents ORDER BY created_at DESC LIMIT 1");
    expect(mc).toMatchObject({
      working_title: BRIEF.working_title, workflow: "trial_first", priority: "p1", lifecycle_state: "script_requested", assigned_to: "claude",
      objective: BRIEF.objective, core_message: BRIEF.core_message, experiment_design: BRIEF.experiment_design, primary_metric: BRIEF.primary_metric,
      secondary_metrics: "Shares, Non-follower reach", recording_location: BRIEF.recording_environment, target_duration_s: 40,
    });
    expect(new Date(mc.deadline_at).toISOString()).toBe("2026-12-21T04:59:00.000Z"); // 23:59 New York
    const states = (await db.query("SELECT to_state::text AS s FROM content_transitions WHERE master_content_id = $1 ORDER BY id", [mc.id])).rows.map((r) => r.s);
    expect(states).toEqual(["idea_submitted", "brief_assigned", "script_requested"]);
    expect((await one("SELECT body FROM creative_briefs WHERE master_content_id = $1", [mc.id])).body).toMatchObject({ working_title: BRIEF.working_title });
    const draft = await one("SELECT kind, status::text AS status, input FROM agent_tasks WHERE kind = 'script_draft' AND master_content_id = $1", [mc.id]);
    expect(draft).toMatchObject({ kind: "script_draft", status: "ready" });
    expect(draft.input.brief).toMatchObject({ objective: BRIEF.objective, core_message: BRIEF.core_message });
    expect(draft.input.notes).toBe("Keep the price vague");
    expect((await one("SELECT detail FROM audit_log WHERE action = 'creative_assignment_accepted'")).detail).toMatchObject({ code: mc.master_code });
  });

  it("an incomplete brief from the model never reaches the owner", async () => {
    fake.next = { ...BRIEF, primary_metric: undefined };
    const t = await tx(() => createTask(db, admin.id, { kind: "creative_brief", args: { request: "Something about discipline" } }));
    await run();
    expect((await one("SELECT status::text AS status FROM agent_tasks WHERE id = $1", [t.id])).status).not.toBe("awaiting_approval");
    fake.next = BRIEF;
    await expectDbError(tx(() => createTask(db, admin.id, { kind: "creative_brief", args: { request: "  " } })), /Say what the assignment/);
  });

  it("a connected chat can propose the same brief; nothing is created until the owner accepts", async () => {
    await db.query("INSERT INTO mcp_clients (client_id, client_name, redirect_uris) VALUES ('c1', 'ChatGPT', '{https://chatgpt.com/cb}')");
    const g = await one("INSERT INTO mcp_grants (client_id, user_id, scopes, resource) VALUES ('c1', $1, '{saif:read,saif:propose}', 'x') RETURNING id", [owner.id]);
    const who: McpPrincipal = { grantId: g.id, clientId: "c1", clientName: "ChatGPT", app: "chatgpt", userId: owner.id, scopes: ["saif:read", "saif:propose"], expiresAt: 0 };
    await expectDbError(tx(() => proposeCreativeAssignment(db, who, { ...BRIEF, objective: "" })), /brief is incomplete/);
    const before = Number((await one("SELECT count(*) FROM master_contents")).count);
    const p = await tx(() => proposeCreativeAssignment(db, who, { ...BRIEF, working_title: "From the chat" }));
    expect(Number((await one("SELECT count(*) FROM master_contents")).count)).toBe(before);
    await expectDbError(tx(() => decideProposal(db, admin, p.proposal_id, true)), /Only the owner/);
    const note = await tx(() => decideProposal(db, owner, p.proposal_id, true));
    expect(note).toMatch(/^Created SAIF-\d{6}/);
    expect((await one("SELECT lifecycle_state::text AS s, assigned_to FROM master_contents WHERE working_title = 'From the chat'"))).toMatchObject({ s: "script_requested", assigned_to: "claude" });
    expect((await one("SELECT body FROM creative_briefs ORDER BY created_at DESC LIMIT 1")).body.source).toBe("an AI chat (ChatGPT)");
    await expectDbError(tx(() => decideProposal(db, owner, p.proposal_id, true)), /already decided/);
  });

  it("the schema the model gets matches the one the app enforces", () => {
    expect(briefSchema.safeParse(BRIEF).success).toBe(true);
    expect(briefSchema.safeParse({ ...BRIEF, deadline: "next week" }).success).toBe(false);
    expect(briefSchema.safeParse({ ...BRIEF, deadline: "" }).success).toBe(true);
  });
});
