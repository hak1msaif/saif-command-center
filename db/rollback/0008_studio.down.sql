-- Rollback for 0008_studio. Run manually (psql -v ON_ERROR_STOP=1 -1 -f ...) after a backup.
-- Drops Studio jobs, events, renders and the outbox. creative_assets rows made for renders are kept (they are plain assets);
-- final_asset approvals are kept. Restores the 0007 gate function.
DROP TABLE IF EXISTS studio_approval_confirmations, studio_outbox, studio_renders, studio_deliveries, studio_jobs, approval_revocations;
DROP SEQUENCE IF EXISTS studio_job_seq;
DROP FUNCTION IF EXISTS studio_append_only();
CREATE OR REPLACE FUNCTION content_gate_passed(p_content uuid, p_subject_type text) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE
  mc master_contents%ROWTYPE;
  latest approvals%ROWTYPE;
BEGIN
  SELECT * INTO mc FROM master_contents WHERE id = p_content;
  IF p_subject_type = 'script_version' THEN
    IF mc.current_script_id IS NULL THEN RETURN false; END IF;
    SELECT a.* INTO latest FROM approvals a
      WHERE a.subject_type = 'script_version' AND a.subject_id = mc.current_script_id
      ORDER BY a.decided_at DESC, a.id DESC LIMIT 1;
    RETURN FOUND AND latest.decision = 'approved'
      AND EXISTS (SELECT 1 FROM app_users u WHERE u.id = latest.approver_id AND u.role = 'owner')
      AND latest.subject_hash = (SELECT s.content_sha256 FROM scripts s WHERE s.id = mc.current_script_id);
  END IF;
  SELECT a.* INTO latest FROM approvals a
    WHERE a.master_content_id = p_content AND a.subject_type = p_subject_type
    ORDER BY a.decided_at DESC, a.id DESC LIMIT 1;
  RETURN FOUND AND latest.decision = 'approved'
    AND EXISTS (SELECT 1 FROM app_users u WHERE u.id = latest.approver_id AND u.role = 'owner');
END $$;

CREATE OR REPLACE FUNCTION content_backward_allowed(p_from content_state, p_to content_state) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_from, p_to) IN (
    ('script_ready_for_review'::content_state, 'script_revisions_requested'::content_state),
    ('script_approved', 'script_revisions_requested'),
    ('ready_to_record', 'script_revisions_requested'),
    ('recording_underway', 'script_revisions_requested'),
    ('script_revisions_requested', 'script_in_progress'),
    ('raw_footage_uploaded', 'recording_underway'),
    ('edit_under_review', 'edit_revisions_requested'),
    ('edit_revisions_requested', 'editing_underway'),
    ('trials_awaiting_approval', 'trial_variations_generated'),
    ('distribution_decision_pending', 'trial_variations_generated'),
    ('repurpose_or_archived', 'idea_submitted'));
$$;
