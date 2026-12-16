import type pg from "pg";
import { z } from "zod";
import { agentKnowledge } from "../brand/knowledge.ts";
import { listVideos, platformOverview, trialReelResults } from "../mcp/analytics.ts";
import type { TaskHandler } from "./handlers.ts";

/**
 * Structured creative assignments (directive section 8). The Chief Creative Director files a brief with every field the
 * directive lists; nothing happens until Hakim accepts it. Accepting creates the content item with the brief filled in,
 * moves it to "script requested" and queues a script draft for the Editorial Director, all in one transaction.
 * The same brief shape arrives from the in-app Chief (task kind creative_brief) and from a connected AI chat (MCP proposal).
 */
type Db = pg.PoolClient | pg.Client;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export const WORKFLOWS = ["short_form", "trial_first", "long_form", "repurposed"] as const;

export const briefSchema = z.object({
  working_title: z.string().trim().min(3).max(140),
  workflow: z.enum(WORKFLOWS),
  objective: z.string().trim().min(3).max(1000),
  pillar: z.string().trim().max(80),
  target_audience: z.string().trim().min(3).max(1000),
  core_message: z.string().trim().min(3).max(1000),
  emotional_response: z.string().trim().max(500),
  evidence: z.string().trim().max(3000),
  hook_direction: z.string().trim().max(1000),
  recommended_duration_s: z.number().int().min(5).max(3600),
  visual_direction: z.string().trim().max(1000),
  recording_environment: z.string().trim().max(500),
  cta: z.string().trim().max(500),
  experiment_design: z.string().trim().max(2000),
  primary_metric: z.string().trim().min(2).max(200),
  secondary_metrics: z.array(z.string().trim().min(1).max(120)).max(6),
  deadline: z.string().trim().regex(/^(\d{4}-\d{2}-\d{2})?$/, "Use YYYY-MM-DD or leave it empty"),
  priority: z.enum(["p0", "p1", "p2", "p3"]),
  notes_for_editorial: z.string().trim().max(2000),
  notes_for_owner: z.string().trim().max(2000),
});
export type CreativeBrief = z.infer<typeof briefSchema>;

// Length limits live in briefSchema (zod) only: providers differ in which JSON Schema keywords strict mode accepts.
const s = (_max: number, description?: string) => ({ type: "string", ...(description ? { description } : {}) });
export const BRIEF_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: Object.keys(briefSchema.shape),
  properties: {
    working_title: s(140),
    workflow: { type: "string", enum: [...WORKFLOWS], description: "short_form; trial_first when the plan is Trial Reels before the main post; long_form for weekly YouTube" },
    objective: s(1000),
    pillar: s(80, "One of Hakim's content pillars, or empty"),
    target_audience: s(1000),
    core_message: s(1000),
    emotional_response: s(500, "What the viewer should feel"),
    evidence: s(3000, "The analytics behind this idea, quoting the numbers and dates you were given. Empty if there is none; never invent numbers."),
    hook_direction: s(1000),
    recommended_duration_s: { type: "integer", description: "Seconds" },
    visual_direction: s(1000),
    recording_environment: s(500, "Where and how to film"),
    cta: s(500),
    experiment_design: s(2000, "For Trial Reels: the one variable to change and the variants. Empty if not an experiment."),
    primary_metric: s(200),
    secondary_metrics: { type: "array", items: s(120), description: "Up to 6" },
    deadline: s(10, "YYYY-MM-DD, or empty"),
    priority: { type: "string", enum: ["p0", "p1", "p2", "p3"] },
    notes_for_editorial: s(2000, "Anything the Editorial Director needs for the script"),
    notes_for_owner: s(2000, "Assumptions, claims to check, open questions for Hakim"),
  },
};

/** Field labels in the order the directive lists them; used by every screen that shows a brief. */
export const BRIEF_LABELS: Array<[keyof CreativeBrief, string]> = [
  ["working_title", "Working title"], ["objective", "Objective"], ["pillar", "Content pillar"], ["target_audience", "Target audience"],
  ["core_message", "Core message"], ["emotional_response", "Intended emotional response"], ["evidence", "Supporting evidence"],
  ["hook_direction", "Hook direction"], ["recommended_duration_s", "Recommended duration (s)"], ["visual_direction", "Visual direction"],
  ["recording_environment", "Recording environment"], ["cta", "CTA"], ["experiment_design", "Experiment design"],
  ["primary_metric", "Primary success metric"], ["secondary_metrics", "Secondary metrics"], ["deadline", "Deadline"], ["priority", "Priority"],
  ["workflow", "Workflow"], ["notes_for_editorial", "Notes for the Editorial Director"],
];

/**
 * Turns an accepted brief into a content item and a queued script draft. Runs inside the owner's acceptance transaction.
 * Content ID is minted here (SAIF-NNNNNN); the assigned agent is always the Editorial Director; approval status is the
 * owner's acceptance plus the normal script approval that still follows.
 */
export async function applyBrief(db: Db, brief: CreativeBrief, o: { userId: string; authorAgentId: string | null; source: string }) {
  const b = briefSchema.parse(brief);
  const pillar = b.pillar
    ? (await db.query("INSERT INTO content_pillars (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id", [b.pillar.slice(0, 80)])).rows[0].id
    : null;
  if (b.deadline && Number.isNaN(Date.parse(`${b.deadline}T12:00:00Z`))) throw fail("The deadline isn't a real date");
  const mc = (await db.query(
    `INSERT INTO master_contents (working_title, pillar_id, workflow, priority, deadline_at, target_duration_s, assigned_to, objective, target_audience, core_message,
       emotional_response, evidence, hook_direction, visual_direction, recording_location, cta, experiment_design, primary_metric, secondary_metrics, created_by)
     VALUES ($1, $2, $3, $4, CASE WHEN $5 = '' THEN NULL ELSE ($5 || ' 23:59')::timestamp AT TIME ZONE 'America/New_York' END, $6, 'claude', $7, $8, $9,
       $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id, master_code`,
    [b.working_title, pillar, b.workflow, b.priority, b.deadline, b.recommended_duration_s, b.objective, b.target_audience, b.core_message,
      b.emotional_response || null, b.evidence || null, b.hook_direction || null, b.visual_direction || null, b.recording_environment || null, b.cta || null,
      b.experiment_design || null, b.primary_metric, b.secondary_metrics.join(", ") || null, o.userId],
  )).rows[0];
  await db.query(
    "INSERT INTO creative_briefs (master_content_id, author_agent_id, priority, body) VALUES ($1, $2, $3, $4)",
    [mc.id, o.authorAgentId, b.priority, JSON.stringify({ ...b, source: o.source })]);
  for (const [to, reason] of [["idea_submitted", `Creative assignment from ${o.source}`], ["brief_assigned", "Brief accepted by the owner"], ["script_requested", "Script draft queued for the Editorial Director"]])
    await db.query("INSERT INTO content_transitions (master_content_id, to_state, actor_user_id, reason) VALUES ($1, $2, $3, $4)", [mc.id, to, o.userId, reason]);
  const { createTask } = await import("./queue.ts");
  const t = await createTask(db, o.userId, { kind: "script_draft", args: { master_code: mc.master_code, notes: b.notes_for_editorial || null }, priority: b.priority });
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'creative_assignment_accepted', 'master_content', $2, $3)",
    [o.userId, mc.id, JSON.stringify({ code: mc.master_code, source: o.source, script_task: t.task_code })]);
  return { code: mc.master_code as string, scriptTask: t.task_code, note: `Created ${mc.master_code} and asked the Editorial Director for a script (${t.task_code})` };
}

// ---------------------------------------------------------------- creative_brief (Chief Creative Director)

interface BriefInput { request: string; analytics: Record<string, unknown> }
const EVIDENCE_CAP = 24_000;
const KNOWLEDGE_CAP = 40_000;

export const creativeBrief: TaskHandler<BriefInput, CreativeBrief> = {
  kind: "creative_brief",
  agentSlug: "creative_director",
  label: "Creative assignment",
  requiresApproval: true,
  async buildInput(db, args) {
    const request = String(args.request ?? "").trim().slice(0, 4000);
    if (request.length < 5) throw fail("Say what the assignment is about");
    // The evidence packet is captured when the task is created, so the brief can be checked against exactly what the Chief saw.
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const analytics = {
      captured_at: new Date().toISOString(),
      overview_30d: await platformOverview(db, { days: 30 }),
      top_videos_30d: await listVideos(db, { since, sort: "views", limit: 12 }),
      trial_reels_best: await trialReelResults(db, { sort: "best", limit: 10 }),
    };
    return { title: `Creative assignment: ${request.replace(/\s+/g, " ").slice(0, 120)}`, masterContentId: null, input: { request, analytics } };
  },
  async prepare(db, input, instructions) {
    const knowledge = await agentKnowledge(db, "creative_director");
    let used = 0;
    const blocks: string[] = [];
    for (const k of knowledge) {
      const block = `## ${k.title ?? k.entryKey} (${k.category})\n${k.body}`;
      if (used + block.length > KNOWLEDGE_CAP) break;
      blocks.push(block);
      used += block.length;
    }
    let evidence = JSON.stringify(input.analytics);
    if (evidence.length > EVIDENCE_CAP) evidence = `${evidence.slice(0, EVIDENCE_CAP)}…(cut)`;
    const system = [
      instructions.trim(), "",
      "# Brand knowledge the owner approved for you",
      blocks.length ? blocks.join("\n\n") : "(None approved yet. Don't invent personal facts about the creator; leave a note for the owner.)",
      "", "# Rules",
      "- Fill every field of the brief. Quote numbers only from the analytics packet, with their dates; a null there means the platform doesn't report it.",
      "- If the packet has no evidence for the idea, say so in evidence instead of inventing support.",
      "- This brief waits for Hakim's approval. Nothing is produced or published from it until he accepts it.",
    ].join("\n");
    const prompt = [
      "Write one structured creative assignment for this request from Hakim:", input.request, "",
      "Analytics packet (observed data, captured when the request was made):", evidence,
    ].join("\n");
    return { system, prompt, schema: BRIEF_JSON_SCHEMA };
  },
  output: briefSchema,
  async apply(db, task, b, userId) {
    return (await applyBrief(db, b, { userId, authorAgentId: task.agent_id, source: `the Chief Creative Director (${task.task_code})` })).note;
  },
};
