-- Rollback for 0007_content_lifecycle. Run manually (psql -v ON_ERROR_STOP=1 -1 -f ...) after a backup.
-- Drops production pipeline data (transitions, recording sessions, takes, review comments, script fields).
-- Approvals whose subject_type is new in 0007 are kept only if the old check is relaxed; delete them first or the
-- constraint restore fails.
DROP TABLE IF EXISTS review_comments, takes, recording_sessions, content_transitions;
DROP TRIGGER IF EXISTS master_contents_lifecycle_guard ON master_contents;
DROP FUNCTION IF EXISTS master_contents_lifecycle_guard(), content_transitions_append_only(), content_transitions_apply(),
  content_gate_for(content_state), content_backward_allowed(content_state, content_state),
  content_state_allowed(content_workflow, content_state), content_gate_passed(uuid, text);
DROP TRIGGER IF EXISTS approvals_immutable ON approvals;
DROP FUNCTION IF EXISTS approvals_immutable();
DELETE FROM approvals WHERE subject_type IN ('script_version', 'main_distribution');
ALTER TABLE approvals DROP CONSTRAINT approvals_subject_type_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_subject_type_check CHECK (subject_type IN (
  'filming_concept','final_asset','publish_job','trial_graduation','trial_experiment','agent_version',
  'infrastructure_change','report_distribution'));
DROP INDEX IF EXISTS approvals_content_idx;
ALTER TABLE approvals DROP COLUMN IF EXISTS master_content_id;
ALTER TABLE master_contents DROP CONSTRAINT IF EXISTS master_contents_current_script_fk;
DROP TRIGGER IF EXISTS scripts_immutable ON scripts;
DROP TRIGGER IF EXISTS scripts_hash ON scripts;
DROP FUNCTION IF EXISTS scripts_immutable(), scripts_hash();
ALTER TABLE scripts DROP COLUMN IF EXISTS title, DROP COLUMN IF EXISTS hooks, DROP COLUMN IF EXISTS visual_hook,
  DROP COLUMN IF EXISTS delivery_notes, DROP COLUMN IF EXISTS broll, DROP COLUMN IF EXISTS on_screen_text, DROP COLUMN IF EXISTS cta,
  DROP COLUMN IF EXISTS captions, DROP COLUMN IF EXISTS trial_instructions, DROP COLUMN IF EXISTS change_note,
  DROP COLUMN IF EXISTS estimated_seconds, DROP COLUMN IF EXISTS content_sha256;
DROP INDEX IF EXISTS master_contents_lifecycle_idx;
ALTER TABLE master_contents DROP COLUMN IF EXISTS workflow, DROP COLUMN IF EXISTS lifecycle_state, DROP COLUMN IF EXISTS priority,
  DROP COLUMN IF EXISTS deadline_at, DROP COLUMN IF EXISTS record_on, DROP COLUMN IF EXISTS objective, DROP COLUMN IF EXISTS target_audience,
  DROP COLUMN IF EXISTS core_message, DROP COLUMN IF EXISTS emotional_response, DROP COLUMN IF EXISTS evidence,
  DROP COLUMN IF EXISTS hook_direction, DROP COLUMN IF EXISTS visual_direction, DROP COLUMN IF EXISTS recording_location,
  DROP COLUMN IF EXISTS camera_direction, DROP COLUMN IF EXISTS delivery_direction, DROP COLUMN IF EXISTS cta,
  DROP COLUMN IF EXISTS experiment_design, DROP COLUMN IF EXISTS primary_metric, DROP COLUMN IF EXISTS secondary_metrics,
  DROP COLUMN IF EXISTS reference_urls, DROP COLUMN IF EXISTS assigned_to, DROP COLUMN IF EXISTS blocked_reason,
  DROP COLUMN IF EXISTS current_script_id;
DROP TYPE IF EXISTS content_workflow;
DROP TYPE IF EXISTS content_state;
DELETE FROM schema_migrations WHERE version = '0007_content_lifecycle';
