// Shared (client + server) definitions for the content lifecycle. The database (migration 0007) is the authority:
// these mirror its rules so the UI can offer only moves the database will accept, and explain why others are blocked.

export const STATES = [
  "idea_submitted", "research_underway", "research_complete", "brief_assigned",
  "script_requested", "script_in_progress", "script_ready_for_review", "script_revisions_requested", "script_approved",
  "ready_to_record", "recording_underway", "raw_footage_uploaded",
  "editing_queued", "editing_underway", "initial_edit_complete", "edit_under_review", "edit_revisions_requested", "final_edit_approved",
  "platform_versions_generated", "trial_variations_generated", "trials_awaiting_approval", "trials_scheduled", "trials_published",
  "trial_performance_collection", "evaluation_complete", "distribution_decision_pending",
  "main_publication_approved", "scheduled", "published", "performance_monitored", "analysis_complete", "repurpose_or_archived",
] as const;
export type ContentState = (typeof STATES)[number];
export type Workflow = "short_form" | "trial_first" | "long_form" | "repurposed";

export const STATE_LABEL: Record<ContentState, string> = {
  idea_submitted: "Idea submitted", research_underway: "Research underway", research_complete: "Research complete", brief_assigned: "Creative brief assigned",
  script_requested: "Script requested", script_in_progress: "Script in progress", script_ready_for_review: "Script ready for review",
  script_revisions_requested: "Script revisions requested", script_approved: "Script approved", ready_to_record: "Ready to record",
  recording_underway: "Recording underway", raw_footage_uploaded: "Raw footage uploaded", editing_queued: "Editing queued", editing_underway: "Editing underway",
  initial_edit_complete: "Initial edit complete", edit_under_review: "Edit under review", edit_revisions_requested: "Editing revisions requested",
  final_edit_approved: "Final edit approved", platform_versions_generated: "Platform versions generated", trial_variations_generated: "Trial variations generated",
  trials_awaiting_approval: "Trials awaiting approval", trials_scheduled: "Trials scheduled or awaiting manual publication", trials_published: "Trials published",
  trial_performance_collection: "Trial performance collection underway", evaluation_complete: "Evaluation complete",
  distribution_decision_pending: "Distribution decision pending", main_publication_approved: "Main publication approved", scheduled: "Scheduled",
  published: "Published", performance_monitored: "Performance monitored", analysis_complete: "Post-publication analysis complete",
  repurpose_or_archived: "Repurpose candidate or archived",
};

export const WORKFLOW_LABEL: Record<Workflow, string> = {
  short_form: "Short-form", trial_first: "Trial-first", long_form: "YouTube long-form", repurposed: "Repurposed",
};

export const PRIORITY_LABEL: Record<string, string> = { p0: "P0 urgent", p1: "P1 high", p2: "P2 normal", p3: "P3 low" };

export const ASSIGNEES: Array<[string, string]> = [
  ["hakim", "Hakim (Founder)"], ["chatgpt", "ChatGPT (Creative Director)"], ["claude", "Claude (Editorial Director)"],
  ["grokbot", "GrokBot (Intelligence)"], ["saif_studio", "SAIF Studio (Editing)"], ["publishing_agent", "Publishing Agent"], ["lead_engineer", "Lead Engineer"],
];

const TRIAL_STATES = new Set<ContentState>([
  "trial_variations_generated", "trials_awaiting_approval", "trials_scheduled", "trials_published",
  "trial_performance_collection", "evaluation_complete", "distribution_decision_pending",
]);
export const stateAllowed = (w: Workflow, s: ContentState) => w === "short_form" || w === "trial_first" || !TRIAL_STATES.has(s);

/** Approval that must exist before reaching or passing a state. */
export const GATES: Partial<Record<ContentState, { type: string; label: string }>> = {
  script_approved: { type: "script_version", label: "your approval of the current script version" },
  final_edit_approved: { type: "final_asset", label: "your approval of the final edit" },
  trials_scheduled: { type: "trial_experiment", label: "your approval of the trial variants" },
  main_publication_approved: { type: "main_distribution", label: "your approval of the main publication" },
};

export const BACKWARD: Array<[ContentState, ContentState]> = [
  ["script_ready_for_review", "script_revisions_requested"], ["script_approved", "script_revisions_requested"],
  ["ready_to_record", "script_revisions_requested"], ["recording_underway", "script_revisions_requested"],
  ["script_revisions_requested", "script_in_progress"], ["raw_footage_uploaded", "recording_underway"],
  ["edit_under_review", "edit_revisions_requested"], ["edit_revisions_requested", "editing_underway"],
  ["final_edit_approved", "edit_under_review"],
  ["trials_awaiting_approval", "trial_variations_generated"], ["distribution_decision_pending", "trial_variations_generated"],
  ["repurpose_or_archived", "idea_submitted"],
];

export const idx = (s: ContentState) => STATES.indexOf(s);

/** Kanban columns from the directive, with the states each one holds. */
export const COLUMNS: Array<{ key: string; label: string; states: ContentState[] }> = [
  { key: "ideas", label: "Ideas", states: ["idea_submitted", "research_underway", "research_complete", "brief_assigned"] },
  { key: "writing", label: "Writing", states: ["script_requested", "script_in_progress", "script_revisions_requested"] },
  { key: "script_review", label: "Script Review", states: ["script_ready_for_review"] },
  { key: "ready", label: "Ready to Record", states: ["script_approved", "ready_to_record", "recording_underway"] },
  { key: "recorded", label: "Recorded", states: ["raw_footage_uploaded"] },
  { key: "editing", label: "Editing", states: ["editing_queued", "editing_underway", "initial_edit_complete", "edit_revisions_requested"] },
  { key: "edit_review", label: "Edit Review", states: ["edit_under_review"] },
  { key: "trials", label: "Trial Testing", states: ["final_edit_approved", "platform_versions_generated", "trial_variations_generated", "trials_awaiting_approval",
    "trials_scheduled", "trials_published", "trial_performance_collection", "evaluation_complete", "distribution_decision_pending"] },
  { key: "approved", label: "Approved", states: ["main_publication_approved"] },
  { key: "scheduled", label: "Scheduled", states: ["scheduled"] },
  { key: "published", label: "Published", states: ["published", "performance_monitored", "analysis_complete"] },
];
export const columnOf = (s: ContentState) => COLUMNS.find((c) => c.states.includes(s))?.key ?? "archived";

/** States where the next step belongs to Hakim (recording or an approval); these get the action colour. */
export const NEEDS_FOUNDER = new Set<ContentState>([
  "script_ready_for_review", "script_approved", "ready_to_record", "recording_underway", "edit_under_review", "trials_awaiting_approval", "distribution_decision_pending",
]);

/** Words per second used to estimate recording time when a script gives none (about 150 words a minute). */
export const WPS = 2.5;

// ------------------------------------------------------------------ script text
export type LineKind = "heading" | "direction" | "spoken" | "blank";
export type SectionKind = "hook" | "story" | "cta";
export interface ScriptLine { n: number; text: string; kind: LineKind; section: SectionKind }

/**
 * Script body format: "## Hook", "## Story", "## CTA" (any heading; hook/cta detected by name) start sections;
 * a line in [square brackets] is a delivery instruction; everything else is spoken.
 */
export function parseScript(body: string): ScriptLine[] {
  let section: SectionKind = "story";
  return body.split(/\r?\n/).map((raw, i) => {
    const text = raw.trimEnd();
    const h = text.match(/^#{1,3}\s+(.*)$/);
    if (h) {
      const name = h[1]!.toLowerCase();
      section = /hook|open/.test(name) ? "hook" : /cta|call to action|close/.test(name) ? "cta" : "story";
      return { n: i + 1, text: h[1]!, kind: "heading" as const, section };
    }
    if (!text.trim()) return { n: i + 1, text: "", kind: "blank" as const, section };
    if (/^\s*\[.*\]\s*$/.test(text)) return { n: i + 1, text: text.trim().slice(1, -1), kind: "direction" as const, section };
    return { n: i + 1, text, kind: "spoken" as const, section };
  });
}

export function spokenWords(body: string): number {
  return parseScript(body).filter((l) => l.kind === "spoken").reduce((n, l) => n + l.text.split(/\s+/).filter(Boolean).length, 0);
}

export function estimateSeconds(body: string, explicit?: number | null): number {
  return explicit && explicit > 0 ? explicit : Math.max(5, Math.round(spokenWords(body) / WPS));
}

/** Line diff (LCS) for side-by-side version comparison. */
export function diffLines(a: string[], b: string[]): Array<{ kind: "same" | "del" | "add"; a?: string; b?: string }> {
  const n = a.length, m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: Array<{ kind: "same" | "del" | "add"; a?: string; b?: string }> = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ kind: "same", a: a[i], b: b[j] }); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ kind: "del", a: a[i++] });
    else out.push({ kind: "add", b: b[j++] });
  }
  while (i < n) out.push({ kind: "del", a: a[i++] });
  while (j < m) out.push({ kind: "add", b: b[j++] });
  return out;
}
