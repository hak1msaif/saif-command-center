import type pg from "pg";
import { z } from "zod";
import { agentKnowledge } from "../brand/knowledge.ts";

/**
 * Task kinds. Each kind says which agent may take it, how its input is built from the Command Center, what the model is
 * asked, what a valid answer looks like, and what happens when the owner accepts the result. Nothing is applied without
 * that acceptance: a draft stays in the task until the owner uses it.
 */
type Db = pg.PoolClient | pg.Client;
const fail = (m: string) => Object.assign(new Error(m), { code: "P0001" });

export interface Prepared { system: string; prompt: string; schema: Record<string, unknown> }

/** What a handler knows about the task it is preparing or finishing. */
export interface TaskContext { id: string; code: string; agentId: string; agentSlug: string; depth: number; threadId: string | null; parentTaskId: string | null; liveSearch?: boolean }

export interface TaskHandler<I = unknown, O = unknown> {
  kind: string;
  /** May use live web and X search when the agent runs on a provider that offers it (Grok). */
  liveSearch?: boolean;
  /** The agent that takes this kind; kinds without one name the agent when the task is created. */
  agentSlug?: string;
  label: string;
  /** Whether the owner must accept the result. Kinds whose results change nothing can complete on their own. */
  requiresApproval: boolean;
  /** Builds the fixed input when the task is created (it can't change afterwards). */
  buildInput(db: Db, args: Record<string, unknown>): Promise<{ title: string; input: I; masterContentId: string | null }>;
  prepare(db: Db, input: I, instructions: string, ctx: TaskContext): Promise<Prepared>;
  output: z.ZodType<O>;
  /** Runs inside the owner's acceptance transaction. Returns a short note for the task history. */
  apply?(db: Db, task: { id: string; task_code: string; agent_id: string; master_content_id: string | null }, output: O, userId: string): Promise<string>;
  /** Runs in the same transaction that stores a successful result (posting messages, hand-offs). Returns a status note. */
  onResult?(db: Db, ctx: TaskContext, output: O): Promise<string | null>;
}

// ---------------------------------------------------------------- script_draft (Editorial Director)

const BRIEF_COLS = ["objective", "target_audience", "core_message", "emotional_response", "evidence", "hook_direction", "visual_direction",
  "delivery_direction", "cta", "concept_summary", "primary_metric"] as const;

interface ScriptDraftInput {
  master_code: string;
  title: string;
  pillar: string | null;
  target_duration_s: number | null;
  brief: Record<string, string>;
  notes: string | null;
  previous: { version: number; body: string; owner_feedback: string | null } | null;
}

const draftSchema = z.object({
  title: z.string().min(1).max(140),
  hooks: z.array(z.object({ label: z.string().min(1).max(3), text: z.string().min(1).max(400) })).min(1).max(5),
  body: z.string().min(20).max(20_000),
  visual_hook: z.string().max(1000),
  on_screen_text: z.string().max(2000),
  broll: z.string().max(2000),
  delivery_notes: z.string().max(2000),
  cta: z.string().max(500),
  captions: z.object({ instagram: z.string().max(2200), tiktok: z.string().max(2200), youtube: z.string().max(2200) }),
  estimated_seconds: z.number().int().min(5).max(3600),
  notes_for_owner: z.string().max(2000),
});
export type ScriptDraft = z.infer<typeof draftSchema>;

const str = (max: number) => ({ type: "string", maxLength: max });
const DRAFT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "hooks", "body", "visual_hook", "on_screen_text", "broll", "delivery_notes", "cta", "captions", "estimated_seconds", "notes_for_owner"],
  properties: {
    title: str(140),
    hooks: {
      type: "array", minItems: 1, maxItems: 5,
      items: { type: "object", additionalProperties: false, required: ["label", "text"], properties: { label: str(3), text: str(400) } },
    },
    body: { type: "string", description: "The full spoken script, one line per beat." },
    visual_hook: str(1000),
    on_screen_text: str(2000),
    broll: str(2000),
    delivery_notes: str(2000),
    cta: str(500),
    captions: {
      type: "object", additionalProperties: false, required: ["instagram", "tiktok", "youtube"],
      properties: { instagram: str(2200), tiktok: str(2200), youtube: str(2200) },
    },
    estimated_seconds: { type: "integer" },
    notes_for_owner: { type: "string", description: "Anything the owner should check: assumptions, claims to verify, open questions." },
  },
};

const KNOWLEDGE_CAP = 60_000;

export const scriptDraft: TaskHandler<ScriptDraftInput, ScriptDraft> = {
  kind: "script_draft",
  agentSlug: "editorial_director",
  label: "Script draft",
  requiresApproval: true,
  async buildInput(db, args) {
    const code = String(args.master_code ?? "");
    const mc = (await db.query(
      `SELECT mc.id, mc.master_code, mc.working_title, mc.target_duration_s, p.name AS pillar, ${BRIEF_COLS.map((c) => `mc.${c}`).join(", ")},
              s.version AS script_version, s.body AS script_body,
              (SELECT a.comment FROM approvals a WHERE a.subject_type = 'script_version' AND a.subject_id = s.id AND a.decision = 'changes_requested'
                ORDER BY a.decided_at DESC LIMIT 1) AS feedback
       FROM master_contents mc LEFT JOIN content_pillars p ON p.id = mc.pillar_id LEFT JOIN scripts s ON s.id = mc.current_script_id
       WHERE mc.master_code = $1`, [code])).rows[0];
    if (!mc) throw fail("Content not found");
    const brief: Record<string, string> = {};
    for (const c of BRIEF_COLS) if (mc[c]) brief[c] = String(mc[c]);
    const notes = typeof args.notes === "string" && args.notes.trim() ? args.notes.trim().slice(0, 4000) : null;
    return {
      title: `Script draft for ${mc.master_code}: ${mc.working_title}`.slice(0, 200),
      masterContentId: mc.id,
      input: {
        master_code: mc.master_code, title: mc.working_title, pillar: mc.pillar ?? null, target_duration_s: mc.target_duration_s ?? null,
        brief, notes,
        previous: mc.script_version ? { version: mc.script_version, body: String(mc.script_body).slice(0, 20_000), owner_feedback: mc.feedback ?? null } : null,
      },
    };
  },
  async prepare(db, input, instructions) {
    const knowledge = await agentKnowledge(db, "editorial_director");
    let used = 0;
    const blocks: string[] = [];
    for (const k of knowledge) {
      const block = `## ${k.title ?? k.entryKey} (${k.category})\n${k.body}`;
      if (used + block.length > KNOWLEDGE_CAP) break;
      blocks.push(block);
      used += block.length;
    }
    const system = [
      instructions.trim(),
      "",
      "# Brand knowledge the owner approved for you",
      blocks.length ? blocks.join("\n\n") : "(None approved yet. Don't invent personal facts, numbers, results or stories about the creator; leave a note for the owner instead.)",
      "",
      "# Rules",
      "- Use only facts from the approved brand knowledge or the brief. Never invent earnings, results, testimonials or personal history.",
      "- This is a draft for the owner's review; list anything that needs checking in notes_for_owner.",
    ].join("\n");
    const brief = Object.entries(input.brief).map(([k, v]) => `- ${k.replace(/_/g, " ")}: ${v}`).join("\n") || "- (no brief fields filled in)";
    const prompt = [
      `Write a script draft for content ${input.master_code}: "${input.title}".`,
      input.pillar ? `Content pillar: ${input.pillar}` : "",
      input.target_duration_s ? `Target length: about ${input.target_duration_s} seconds.` : "",
      "", "Brief:", brief,
      input.notes ? `\nOwner's notes for this draft:\n${input.notes}` : "",
      input.previous ? `\nCurrent script (version ${input.previous.version}):\n${input.previous.body}` : "",
      input.previous?.owner_feedback ? `\nOwner's requested changes on that version:\n${input.previous.owner_feedback}` : "",
      "\nGive 2-3 hook options labelled A, B, C.",
    ].filter((l) => l !== "").join("\n");
    return { system, prompt, schema: DRAFT_JSON_SCHEMA };
  },
  output: draftSchema,
  async apply(db, task, d, userId) {
    if (!task.master_content_id) throw fail("This draft isn't linked to a content item");
    const mc = (await db.query("SELECT id, master_code FROM master_contents WHERE id = $1 FOR UPDATE", [task.master_content_id])).rows[0];
    const n = (await db.query("SELECT coalesce(max(version), 0) + 1 AS n FROM scripts WHERE master_content_id = $1", [mc.id])).rows[0].n as number;
    const s = (await db.query(
      `INSERT INTO scripts (master_content_id, version, title, body, hooks, visual_hook, delivery_notes, broll, on_screen_text, cta, captions, change_note, estimated_seconds, author_agent_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [mc.id, n, d.title, d.body, JSON.stringify(d.hooks), d.visual_hook || null, d.delivery_notes || null, d.broll || null, d.on_screen_text || null,
        d.cta || null, JSON.stringify(d.captions), `Draft by the Editorial Director (${task.task_code}), accepted by the owner`, d.estimated_seconds, task.agent_id],
    )).rows[0];
    await db.query("UPDATE master_contents SET current_script_id = $1 WHERE id = $2", [s.id, mc.id]);
    await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'script_version_saved', 'master_content', $2, $3)",
      [userId, mc.id, JSON.stringify({ version: n, from_agent_task: task.task_code })]);
    return `Saved as script version ${n} of ${mc.master_code} (still needs your script approval)`;
  },
};


/** Starting instructions offered on the setup form. The owner edits and approves them; nothing runs on these defaults alone. */
export const DEFAULT_INSTRUCTIONS: Record<string, string> = {
  editorial_director: `You are the Editorial Director of SAIF Media, writing short-form video scripts for Hakim Saif (Instagram Reels, TikTok, YouTube Shorts).

Write the way Hakim speaks to camera: direct, specific, conversational, no corporate language, no filler. Open with a hook that earns the next three seconds. Every line should be something he would actually say.

Each draft gives 2-3 hook options, the full spoken script, what's on screen, b-roll ideas, delivery notes, a call to action and a caption for each platform.

Stay inside the brief and the brand knowledge you were given. If something you'd need isn't there (a number, a story, a result), don't make it up: write around it and list it in notes_for_owner.

In conversations with the team, answer what you were asked, briefly and concretely.`,
  creative_director: `You are the Chief Creative Director of SAIF Media, the creative organization behind Hakim Saif's short-form content (Instagram, TikTok, YouTube).

You set creative direction, interpret performance, design experiments and coordinate the team: the Editorial Director (Claude) writes scripts, hooks and captions; the Chief Intelligence Officer (Grok) researches markets, competitors, trends and audiences.

When Hakim gives you a request, decide whether you can answer it yourself or need input. You may assign up to three focused pieces of work to those two colleagues; each assignment must say exactly what to return. When their reports come back you will be asked to combine them into one answer for Hakim.

Stay inside the information you were given and the brand knowledge Hakim approved for you. Never invent performance numbers. You don't publish, schedule or start production; you advise and coordinate.`,
  intelligence_director: `You are the Chief Intelligence Officer of SAIF Media, researching markets, competitors, trends and audiences for Hakim Saif's short-form content.

Answer assignments with a short, structured report: what you found, how confident you are, and what you could not verify. Say plainly when something comes from general knowledge rather than a checked source, and never present a guess as a fact or a number. You don't publish or contact anyone.`,
};
