/**
 * Controlled AI-organization test (manual / CI only). Runs the real War Room code, with the real provider keys, against a
 * THROWAWAY database: sets up and approves the three agents, then
 *   1. sends one message to everyone (each provider answers once: connection check),
 *   2. sends a request to the Chief Creative Director, who may assign work to the other two; their reports go back to it
 *      and it sends one combined answer - with no person copying anything between them.
 * Test data is made up and non-sensitive. Spend is capped at $2 per provider for the run. Writes a Markdown report.
 * Usage: DATABASE_URL=... [OPENAI_API_KEY XAI_API_KEY ANTHROPIC_API_KEY] npx tsx scripts/ai-org-test.ts [report.md]
 */
import { writeFileSync } from "node:fs";
import pg from "pg";
import { approveAgentVersion, createAgentVersion } from "../src/agents/queue.ts";
import { DEFAULT_INSTRUCTIONS } from "../src/agents/handlers.ts";
import { sendOrgMessage } from "../src/agents/org.ts";
import { hasAgentWork, runAgentTasks } from "../src/agents/runner.ts";
import { AnthropicProvider } from "../src/agents/providers/anthropic.ts";
import { OpenAICompatibleProvider } from "../src/agents/providers/openai.ts";
import type { AgentProvider } from "../src/agents/provider.ts";

const env = process.env;
if (!env.DATABASE_URL) throw new Error("DATABASE_URL (a throwaway database) is required");
const db = new pg.Client({ connectionString: env.DATABASE_URL });
await db.connect();
if ((await db.query("SELECT count(*)::int AS n FROM app_users")).rows[0].n > 0) throw new Error("Refusing to run: this database has users. Use a throwaway database.");

const providers: Partial<Record<AgentProvider["name"], AgentProvider>> = {
  ...(env.OPENAI_API_KEY ? { openai: new OpenAICompatibleProvider("openai", env.OPENAI_API_KEY) } : {}),
  ...(env.XAI_API_KEY ? { xai: new OpenAICompatibleProvider("xai", env.XAI_API_KEY) } : {}),
  ...(env.ANTHROPIC_API_KEY ? { anthropic: new AnthropicProvider(env.ANTHROPIC_API_KEY) } : {}),
};
const tx = async <T>(fn: () => Promise<T>) => { await db.query("BEGIN"); try { const r = await fn(); await db.query("COMMIT"); return r; } catch (e) { await db.query("ROLLBACK"); throw e; } };

const owner = { id: (await db.query("INSERT INTO app_users (email, display_name, role) VALUES ('test-owner@example.invalid', 'Hakim (test)', 'owner') RETURNING id")).rows[0].id as string, role: "owner" };
const AGENTS = [
  ["creative_director", env.OPENAI_TEST_MODEL || "gpt-6.3-astra"],
  ["intelligence_director", env.XAI_TEST_MODEL || "grok-4.7"],
  ["editorial_director", env.ANTHROPIC_TEST_MODEL || "claude-opus-5-5"],
] as const;
for (const [slug, model] of AGENTS) {
  const v = await tx(() => createAgentVersion(db, owner.id, slug, { instructions: DEFAULT_INSTRUCTIONS[slug]!, model, effort: "low", dailyBudgetUsd: 2, maxTokensPerRun: 6000 }));
  await tx(() => approveAgentVersion(db, owner, v.id, v.content_hash));
}

async function drain(label: string) {
  // Simulated clock: each pass is "20 minutes later", so a retry's back-off doesn't stall the test. Real calls, real time.
  let t = Date.now();
  for (let pass = 1; pass <= 10; pass++) {
    const r = await runAgentTasks(db, { providers, now: new Date(t), limit: 6, monthlyCapUsd: 2 });
    console.log(JSON.stringify({ label, pass, ran: r.ran }));
    t += 20 * 60_000;
    if (!(await hasAgentWork(db, new Date(t)))) break;
    const left = (await db.query("SELECT count(*)::int AS n FROM agent_tasks WHERE status IN ('ready','running') OR (status = 'pending' AND NOT EXISTS (SELECT 1 FROM agent_task_dependencies d JOIN agent_tasks x ON x.id = d.depends_on_id WHERE d.task_id = agent_tasks.id AND x.status IN ('blocked','failed','cancelled')))")).rows[0].n;
    if (!left) break;
  }
}

const hello = await tx(() => sendOrgMessage(db, owner, { title: "TEST 1: connection check", to: "all", isTest: true,
  body: "CONTROLLED TEST (no real data). Please reply in one sentence: your role, and one thing you would need from Hakim to do it well." }));
await drain("hello");
const chain = await tx(() => sendOrgMessage(db, owner, { title: "TEST 2: assignment round trip", to: "creative_director", isTest: true,
  body: "CONTROLLED TEST with made-up, non-sensitive data. Imagine a 3-video test series called 'Morning routines for students'. " +
    "Ask the Chief Intelligence Officer for two audience questions this series could answer (label them as hypotheses, no statistics), " +
    "and the Editorial Director for two hook lines. Then send me one short combined plan." }));
await drain("chain");

// ---------------------------------------------------------------- report
const lines: string[] = ["# AI organization test", "", `Run at ${new Date().toISOString()} on a throwaway database. Test data only.`, ""];
const per = (await db.query(
  `SELECT a.slug, a.provider::text AS provider, v.model,
     count(r.*) FILTER (WHERE r.status = 'succeeded')::int AS ok, count(r.*) FILTER (WHERE r.status = 'failed')::int AS failed,
     coalesce(sum(r.cost_usd), 0)::float AS cost, string_agg(DISTINCT r.model, ', ') AS answered_by
   FROM ai_agents a JOIN ai_agent_versions v ON v.id = a.active_version_id LEFT JOIN agent_runs r ON r.agent_id = a.id
   GROUP BY 1, 2, 3 ORDER BY 1`)).rows;
const blocked = (await db.query("SELECT a.slug, t.status::text AS status, coalesce(t.blocked_reason, t.last_error) AS why FROM agent_tasks t JOIN ai_agents a ON a.id = t.agent_id WHERE t.status IN ('blocked','failed') OR t.last_error IS NOT NULL")).rows;
lines.push("| Agent | Provider | Model | Calls OK | Calls failed | Cost (USD) | Status |", "| --- | --- | --- | --- | --- | --- | --- |");
for (const p of per) {
  const why = blocked.find((b) => b.slug === p.slug);
  const status = !providers[p.provider as AgentProvider["name"]] ? "no key in this run" : p.ok > 0 ? "WORKS" : why ? `${why.status}: ${why.why}` : "not reached";
  lines.push(`| ${p.slug} | ${p.provider} | ${p.answered_by ?? p.model} | ${p.ok} | ${p.failed} | ${p.cost.toFixed(4)} | ${status} |`);
}
for (const [title, id] of [["TEST 1: connection check", hello.threadId], ["TEST 2: assignment round trip", chain.threadId]] as const) {
  lines.push("", `## ${title}`, "");
  const msgs = (await db.query(
    `SELECT m.message_type AS type, m.payload, m.to_all, coalesce(fa.display_name, fu.display_name) AS f, coalesce(ta.display_name, tu.display_name) AS t
     FROM agent_messages m LEFT JOIN ai_agents fa ON fa.id = m.from_agent_id LEFT JOIN app_users fu ON fu.id = m.from_user_id
       LEFT JOIN ai_agents ta ON ta.id = m.to_agent_id LEFT JOIN app_users tu ON tu.id = m.to_user_id WHERE m.thread_id = $1 ORDER BY m.id`, [id])).rows;
  for (const m of msgs) {
    const p = m.payload ?? {};
    lines.push(`**${m.f} → ${m.to_all ? "everyone" : m.t}** (${m.type}${p.task_code ? `, ${p.task_code}` : ""})`, "",
      ...String([p.title, p.body ?? p.reply ?? p.instructions, p.deliverable ? `${p.deliverable_title || "Deliverable"}:\n${p.deliverable}` : ""].filter(Boolean).join("\n\n")).split("\n").map((l) => `> ${l}`), "");
  }
  const tasks = (await db.query("SELECT t.task_code, a.slug, t.kind, t.status::text AS s, t.depth, coalesce(t.blocked_reason, t.last_error, '') AS why FROM agent_tasks t JOIN ai_agents a ON a.id = t.agent_id WHERE t.thread_id = $1 ORDER BY t.created_at", [id])).rows;
  lines.push("| Task | Agent | Kind | Depth | Status | Note |", "| --- | --- | --- | --- | --- | --- |", ...tasks.map((t) => `| ${t.task_code} | ${t.slug} | ${t.kind} | ${t.depth} | ${t.s} | ${String(t.why).replace(/\|/g, "/").slice(0, 160)} |`));
}
const report = lines.join("\n");
console.log(report);
if (process.argv[2]) writeFileSync(process.argv[2], report);
await db.end();
