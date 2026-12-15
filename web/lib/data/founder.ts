import "server-only";
import { db } from "../db";
import { type ContentState, estimateSeconds } from "../production";
import { productionItems, type ContentCard } from "./production";

const TZ = "America/New_York";
export const todayNY = () => new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const DONE = new Set<ContentState>(["published", "performance_monitored", "analysis_complete", "repurpose_or_archived"]);

export interface ScriptReview {
  contentId: string; code: string; title: string; workflow: string; priority: string; pillar: string | null; deadlineAt: Date | null; recordOn: string | null;
  objective: string | null; targetAudience: string | null; coreMessage: string | null; cta: string | null; evidence: string | null;
  scriptId: string; version: number; sha: string; body: string; hooks: Array<{ label: string; text: string }>; changeNote: string | null;
  seconds: number; author: string | null; createdAt: Date; previousVersion: number | null; openComments: number;
}

/** Scripts waiting for the owner: content in "script ready for review" whose current version has no decision yet. */
export async function scriptsToReview(): Promise<ScriptReview[]> {
  const rows = (await db().query(
    `SELECT mc.id AS "contentId", mc.master_code AS code, mc.working_title AS title, mc.workflow::text AS workflow, mc.priority::text AS priority,
            cp.name AS pillar, mc.deadline_at AS "deadlineAt", to_char(mc.record_on, 'YYYY-MM-DD') AS "recordOn",
            mc.objective, mc.target_audience AS "targetAudience", mc.core_message AS "coreMessage", mc.cta, mc.evidence,
            s.id AS "scriptId", s.version, s.content_sha256 AS sha, s.body, s.hooks, s.change_note AS "changeNote", s.estimated_seconds AS est,
            u.display_name AS author, s.created_at AS "createdAt",
            (SELECT max(p.version) FROM scripts p WHERE p.master_content_id = mc.id AND p.version < s.version) AS "previousVersion",
            (SELECT count(*)::int FROM review_comments rc WHERE rc.master_content_id = mc.id AND rc.resolved_at IS NULL) AS "openComments"
     FROM master_contents mc
     JOIN scripts s ON s.id = mc.current_script_id
     LEFT JOIN content_pillars cp ON cp.id = mc.pillar_id
     LEFT JOIN app_users u ON u.id = s.author_user_id
     WHERE mc.lifecycle_state = 'script_ready_for_review'
       AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.subject_type = 'script_version' AND a.subject_id = s.id)
     ORDER BY mc.priority, mc.deadline_at NULLS LAST, s.created_at`,
  )).rows;
  return rows.map((r) => ({ ...r, hooks: Array.isArray(r.hooks) ? r.hooks : [], seconds: estimateSeconds(r.body, r.est) }));
}

export interface DecisionRecord {
  type: string; decision: string; comment: string | null; at: Date; who: string; code: string | null; title: string | null; version: number | null;
}

/** The permanent approval history, newest first. */
export async function recentDecisions(limit = 25): Promise<DecisionRecord[]> {
  return (await db().query(
    `SELECT a.subject_type AS type, a.decision::text AS decision, a.comment, a.decided_at AS at, u.display_name AS who,
            mc.master_code AS code, mc.working_title AS title, s.version
     FROM approvals a JOIN app_users u ON u.id = a.approver_id
     LEFT JOIN master_contents mc ON mc.id = a.master_content_id
     LEFT JOIN scripts s ON a.subject_type = 'script_version' AND s.id = a.subject_id
     ORDER BY a.decided_at DESC, a.id DESC LIMIT $1`, [limit],
  )).rows as DecisionRecord[];
}

export interface Founder {
  items: ContentCard[];
  today: string;
  /** Approved scripts to record today or earlier (or with no date), plus anything mid-recording. */
  recordNow: ContentCard[];
  recordLater: ContentCard[];
  recordSeconds: number;
  approvedScripts: number;
  editing: ContentCard[];
  editReview: ContentCard[];
  scheduled: ContentCard[];
  needsYou: ContentCard[];
  blocked: ContentCard[];
  behind: Array<{ c: ContentCard; why: string }>;
  week: Array<{ day: string; record: ContentCard[]; due: ContentCard[] }>;
  workload: Array<{ who: string | null; active: number; waitingOnYou: number; overdue: number }>;
}

/** Everything the founder dashboard shows about production, from the content lifecycle tables. */
export async function founderView(): Promise<Founder> {
  const items = await productionItems();
  const today = todayNY();
  const now = Date.now();
  const st = (c: ContentCard) => c.state;
  const recordable = items.filter((c) => ["script_approved", "ready_to_record", "recording_underway"].includes(st(c)));
  const recordNow = recordable.filter((c) => c.state === "recording_underway" || !c.recordOn || c.recordOn <= today);
  const recordLater = recordable.filter((c) => !recordNow.includes(c));
  const editingStates: ContentState[] = ["raw_footage_uploaded", "editing_queued", "editing_underway", "initial_edit_complete", "edit_revisions_requested"];

  const behind: Array<{ c: ContentCard; why: string }> = [];
  for (const c of items) {
    if (DONE.has(c.state)) continue;
    if (c.deadlineAt && new Date(c.deadlineAt).getTime() < now) behind.push({ c, why: "Past its deadline" });
    else if (c.recordOn && c.recordOn < today && STATES_BEFORE_RECORDED.has(c.state)) behind.push({ c, why: `Was planned for recording on ${c.recordOn}` });
  }

  const week = Array.from({ length: 7 }, (_, i) => {
    const day = addDays(today, i);
    return {
      day,
      record: items.filter((c) => c.recordOn === day && STATES_BEFORE_RECORDED.has(c.state)),
      due: items.filter((c) => c.deadlineAt && new Date(c.deadlineAt).toLocaleDateString("en-CA", { timeZone: TZ }) === day && !DONE.has(c.state)),
    };
  });

  const byWho = new Map<string | null, { who: string | null; active: number; waitingOnYou: number; overdue: number }>();
  for (const c of items) {
    if (DONE.has(c.state)) continue;
    const k = c.assignedTo ?? null;
    const w = byWho.get(k) ?? { who: k, active: 0, waitingOnYou: 0, overdue: 0 };
    w.active++;
    if (NEEDS_YOU.has(c.state)) w.waitingOnYou++;
    if (c.deadlineAt && new Date(c.deadlineAt).getTime() < now) w.overdue++;
    byWho.set(k, w);
  }

  return {
    items, today, recordNow, recordLater,
    recordSeconds: recordNow.reduce((s, c) => s + (c.scriptSeconds ?? 0), 0),
    approvedScripts: recordable.length,
    editing: items.filter((c) => editingStates.includes(c.state)),
    editReview: items.filter((c) => c.state === "edit_under_review"),
    scheduled: items.filter((c) => c.state === "scheduled" || c.state === "main_publication_approved"),
    needsYou: items.filter((c) => NEEDS_YOU.has(c.state)),
    blocked: items.filter((c) => !!c.blockedReason),
    behind,
    week,
    workload: [...byWho.values()].sort((a, b) => b.active - a.active),
  };
}

/** Decisions only the founder can make (recording is on the dashboard, not here). */
export const NEEDS_YOU = new Set<ContentState>(["script_ready_for_review", "edit_under_review", "trials_awaiting_approval", "distribution_decision_pending"]);

const STATES_BEFORE_RECORDED = new Set<ContentState>([
  "idea_submitted", "research_underway", "research_complete", "brief_assigned", "script_requested", "script_in_progress",
  "script_ready_for_review", "script_revisions_requested", "script_approved", "ready_to_record", "recording_underway",
]);

export interface Published { platform: string; posts: number; trials: number }

/** Real publications from the platform connectors over the last 7 days (Eastern). */
export async function publishedLastWeek(): Promise<Published[]> {
  return (await db().query(
    `SELECT p.platform::text AS platform, count(*)::int AS posts, count(*) FILTER (WHERE p.is_trial_reel)::int AS trials
     FROM publications p WHERE p.published_at >= now() - interval '7 days' GROUP BY 1 ORDER BY 1`,
  )).rows as Published[];
}

export interface ScriptRow {
  code: string; title: string; state: ContentState; pillar: string | null; versions: number; version: number; seconds: number;
  updatedAt: Date; author: string | null; decision: string | null; approvedCurrent: boolean; firstLine: string | null;
}

/** Script library: the current script of every content item, with how many versions it has and its approval status. */
export async function scriptLibrary(q?: string): Promise<ScriptRow[]> {
  const params: unknown[] = [];
  let where = "";
  if (q) { params.push(`%${q.slice(0, 100)}%`); where = `WHERE mc.working_title ILIKE $1 OR mc.master_code ILIKE $1 OR s.body ILIKE $1`; }
  const rows = (await db().query(
    `SELECT mc.master_code AS code, mc.working_title AS title, mc.lifecycle_state::text AS state, cp.name AS pillar,
            (SELECT count(*)::int FROM scripts x WHERE x.master_content_id = mc.id) AS versions, s.version, s.body, s.estimated_seconds AS est,
            s.created_at AS "updatedAt", u.display_name AS author, a.decision::text AS decision,
            content_gate_passed(mc.id, 'script_version') AS "approvedCurrent"
     FROM master_contents mc JOIN scripts s ON s.id = mc.current_script_id
     LEFT JOIN content_pillars cp ON cp.id = mc.pillar_id LEFT JOIN app_users u ON u.id = s.author_user_id
     LEFT JOIN LATERAL (SELECT decision FROM approvals a WHERE a.subject_type = 'script_version' AND a.subject_id = s.id ORDER BY a.decided_at DESC, a.id DESC LIMIT 1) a ON true
     ${where} ORDER BY s.created_at DESC LIMIT 300`, params,
  )).rows;
  return rows.map(({ body, est, ...r }) => ({
    ...r, seconds: estimateSeconds(body, est),
    firstLine: (body as string).split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#") && !l.startsWith("[")) ?? null,
  }));
}

export interface AuditRow { at: Date; who: string; action: string; subjectType: string | null; subjectId: string | null; code: string | null; detail: Record<string, unknown> }

/** The application audit log, newest first (owner only; detail never contains secrets). */
export async function auditLog(o: { action?: string; limit?: number } = {}): Promise<{ rows: AuditRow[]; actions: string[] }> {
  const params: unknown[] = [Math.min(o.limit ?? 200, 500)];
  let where = "";
  if (o.action) { params.push(o.action); where = "WHERE l.action = $2"; }
  const [rows, actions] = await Promise.all([
    db().query(
      `SELECT l.created_at AS at, coalesce(u.display_name, ag.display_name, l.actor_service, 'system') AS who, l.action,
              l.subject_type AS "subjectType", l.subject_id AS "subjectId", mc.master_code AS code, l.detail
       FROM audit_log l LEFT JOIN app_users u ON u.id = l.actor_user_id LEFT JOIN ai_agents ag ON ag.id = l.actor_agent_id
       LEFT JOIN master_contents mc ON l.subject_type = 'master_content' AND mc.id::text = l.subject_id
       ${where} ORDER BY l.created_at DESC, l.id DESC LIMIT $1`, params),
    db().query("SELECT DISTINCT action FROM audit_log ORDER BY 1"),
  ]);
  return { rows: rows.rows as AuditRow[], actions: actions.rows.map((r) => r.action as string) };
}
