import "server-only";
import { db } from "../db";
import { type ContentState, type Workflow, estimateSeconds } from "../production";

export interface ContentCard {
  id: string; code: string; title: string; workflow: Workflow; state: ContentState; priority: string;
  deadlineAt: Date | null; recordOn: string | null; pillar: string | null; assignedTo: string | null; blockedReason: string | null;
  scriptVersion: number | null; scriptSeconds: number | null; updatedAt: Date; stateSince: Date | null;
  takes: number; uploadedTakes: number; thumbPublicationId: string | null; thumbnailUrl: string | null; thumbPlatform: string | null; openComments: number;
}

const CARD_SQL = `
  SELECT mc.id, mc.master_code AS code, mc.working_title AS title, mc.workflow::text AS workflow, mc.lifecycle_state::text AS state,
         mc.priority::text AS priority, mc.deadline_at AS "deadlineAt", to_char(mc.record_on, 'YYYY-MM-DD') AS "recordOn",
         cp.name AS pillar, mc.assigned_to AS "assignedTo", mc.blocked_reason AS "blockedReason", mc.updated_at AS "updatedAt",
         s.version AS "scriptVersion", s.body AS "scriptBody", s.estimated_seconds AS "scriptSecondsSet",
         (SELECT max(t.created_at) FROM content_transitions t WHERE t.master_content_id = mc.id) AS "stateSince",
         (SELECT count(*)::int FROM takes k WHERE k.master_content_id = mc.id) AS takes,
         (SELECT count(*)::int FROM takes k WHERE k.master_content_id = mc.id AND k.asset_id IS NOT NULL) AS "uploadedTakes",
         (SELECT count(*)::int FROM review_comments rc WHERE rc.master_content_id = mc.id AND rc.resolved_at IS NULL) AS "openComments",
         th.id AS "thumbPublicationId", th.thumbnail_url AS "thumbnailUrl", th.platform AS "thumbPlatform"
  FROM master_contents mc
  LEFT JOIN content_pillars cp ON cp.id = mc.pillar_id
  LEFT JOIN scripts s ON s.id = mc.current_script_id
  LEFT JOIN LATERAL (SELECT p.id, p.thumbnail_url, p.platform::text AS platform FROM publications p WHERE p.master_content_id = mc.id
                     ORDER BY p.thumbnail_url IS NULL, p.published_at DESC LIMIT 1) th ON true`;

type Row = ContentCard & { scriptBody: string | null; scriptSecondsSet: number | null };
const toCard = (r: Row): ContentCard => {
  const { scriptBody, scriptSecondsSet, ...rest } = r;
  return { ...rest, scriptSeconds: scriptBody != null ? estimateSeconds(scriptBody, scriptSecondsSet) : null };
};

/** Every content item in the production pipeline (lifecycle_state set). Archived items only when asked. */
export async function productionItems(opts: { archived?: boolean } = {}): Promise<ContentCard[]> {
  const rows = (await db().query(
    `${CARD_SQL} WHERE mc.lifecycle_state IS NOT NULL ${opts.archived ? "" : "AND mc.lifecycle_state <> 'repurpose_or_archived'"}
     ORDER BY mc.priority, mc.deadline_at NULLS LAST, mc.created_at`,
  )).rows as Row[];
  return rows.map(toCard);
}

export interface QueueItem extends ContentCard {
  objective: string | null; targetAudience: string | null; recordingLocation: string | null; cameraDirection: string | null; deliveryDirection: string | null;
  cta: string | null; evidence: string | null; referenceUrls: string[]; scriptId: string | null; scriptApproved: boolean; hook: string | null; openSession: boolean;
}

/** Recording queue: approved scripts waiting to be recorded, plus anything mid-recording. */
export async function recordingQueue(): Promise<QueueItem[]> {
  const rows = (await db().query(
    `SELECT q.*, mc.objective, mc.target_audience AS "targetAudience", mc.recording_location AS "recordingLocation", mc.camera_direction AS "cameraDirection",
            mc.delivery_direction AS "deliveryDirection", mc.cta, mc.evidence, mc.reference_urls AS "referenceUrls", mc.current_script_id AS "scriptId",
            content_gate_passed(mc.id, 'script_version') AS "scriptApproved",
            EXISTS (SELECT 1 FROM recording_sessions r WHERE r.master_content_id = mc.id AND r.ended_at IS NULL) AS "openSession"
     FROM (${CARD_SQL} WHERE mc.lifecycle_state IN ('script_approved', 'ready_to_record', 'recording_underway')
    ) q JOIN master_contents mc ON mc.id = q.id
     ORDER BY q.state = 'recording_underway' DESC, q."recordOn" NULLS LAST, q.priority, q."deadlineAt" NULLS LAST`,
  )).rows as Array<Row & QueueItem>;
  return rows.map((r) => {
    const card = toCard(r);
    const hookLine = (r.scriptBody ?? "").split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#") && !l.startsWith("["));
    return { ...r, ...card, hook: hookLine ?? null } as QueueItem;
  });
}

export interface ScriptVersion {
  id: string; version: number; title: string | null; body: string; hooks: Array<{ label: string; text: string }>; visualHook: string | null;
  deliveryNotes: string | null; broll: string | null; onScreenText: string | null; cta: string | null; captions: Record<string, string>;
  trialInstructions: string | null; changeNote: string | null; estimatedSeconds: number | null; sha: string; createdAt: Date; author: string | null;
  decision: string | null; decidedAt: Date | null; decidedBy: string | null;
}

export async function contentByCode(code: string) {
  const mc = (await db().query(
    `SELECT mc.*, mc.master_code AS code, mc.lifecycle_state::text AS state, mc.workflow::text AS workflow, mc.priority::text AS priority,
            to_char(mc.record_on, 'YYYY-MM-DD') AS record_on_text, cp.name AS pillar
     FROM master_contents mc LEFT JOIN content_pillars cp ON cp.id = mc.pillar_id WHERE mc.master_code = $1`, [code],
  )).rows[0];
  if (!mc) return null;
  const [scripts, transitions, comments, sessions, takes, pubs, approvals] = await Promise.all([
    db().query(
      `SELECT s.id, s.version, s.title, s.body, s.hooks, s.visual_hook AS "visualHook", s.delivery_notes AS "deliveryNotes", s.broll,
              s.on_screen_text AS "onScreenText", s.cta, s.captions, s.trial_instructions AS "trialInstructions", s.change_note AS "changeNote",
              s.estimated_seconds AS "estimatedSeconds", s.content_sha256 AS sha, s.created_at AS "createdAt", u.display_name AS author,
              a.decision::text AS decision, a.decided_at AS "decidedAt", au.display_name AS "decidedBy"
       FROM scripts s LEFT JOIN app_users u ON u.id = s.author_user_id
       LEFT JOIN LATERAL (SELECT * FROM approvals a WHERE a.subject_type = 'script_version' AND a.subject_id = s.id ORDER BY a.decided_at DESC, a.id DESC LIMIT 1) a ON true
       LEFT JOIN app_users au ON au.id = a.approver_id
       WHERE s.master_content_id = $1 ORDER BY s.version DESC`, [mc.id]),
    db().query(
      `SELECT t.from_state::text AS "from", t.to_state::text AS "to", t.reason, t.created_at AS at,
              coalesce(u.display_name, ag.display_name, t.actor_service, 'system') AS who
       FROM content_transitions t LEFT JOIN app_users u ON u.id = t.actor_user_id LEFT JOIN ai_agents ag ON ag.id = t.actor_agent_id
       WHERE t.master_content_id = $1 ORDER BY t.created_at DESC, t.id DESC`, [mc.id]),
    db().query(
      `SELECT c.id, c.subject_id AS "subjectId", c.anchor, c.body, c.created_at AS at, c.resolved_at AS "resolvedAt", u.display_name AS who
       FROM review_comments c LEFT JOIN app_users u ON u.id = c.author_user_id WHERE c.master_content_id = $1 ORDER BY c.created_at`, [mc.id]),
    db().query(
      `SELECT r.id, r.started_at AS "startedAt", r.ended_at AS "endedAt", r.location, r.notes, s.version AS "scriptVersion"
       FROM recording_sessions r LEFT JOIN scripts s ON s.id = r.script_id WHERE r.master_content_id = $1 ORDER BY r.started_at DESC`, [mc.id]),
    db().query(
      `SELECT k.id, k.name, k.kind, k.preferred, k.notes, k.asset_id AS "assetId", k.recording_session_id AS "sessionId", k.created_at AS at,
              a.bytes, a.mime_type AS mime, a.storage_uri AS "storageUri", a.sha256, a.version AS "assetVersion", a.purged_at AS "purgedAt"
       FROM takes k LEFT JOIN creative_assets a ON a.id = k.asset_id WHERE k.master_content_id = $1 ORDER BY k.created_at`, [mc.id]),
    db().query(
      `SELECT p.id, p.platform::text AS platform, p.caption, p.title, p.permalink, p.published_at AS "publishedAt", p.thumbnail_url AS "thumbnailUrl", p.is_trial_reel AS "isTrialReel"
       FROM publications p WHERE p.master_content_id = $1 ORDER BY p.published_at`, [mc.id]),
    db().query(
      `SELECT a.subject_type AS type, a.decision::text AS decision, a.comment, a.decided_at AS at, u.display_name AS who
       FROM approvals a JOIN app_users u ON u.id = a.approver_id WHERE a.master_content_id = $1 ORDER BY a.decided_at DESC`, [mc.id]),
  ]);
  return {
    mc, scripts: scripts.rows as ScriptVersion[], transitions: transitions.rows, comments: comments.rows, sessions: sessions.rows,
    takes: takes.rows, publications: pubs.rows, approvals: approvals.rows,
  };
}

export async function pillars(): Promise<string[]> {
  return (await db().query("SELECT name FROM content_pillars WHERE is_active ORDER BY name")).rows.map((r) => r.name);
}
