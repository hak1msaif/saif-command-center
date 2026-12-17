-- Rollback for 0018_publishing. Take a backup first. Final-edit uploads (take_id NULL) are removed; their files stay in the bucket.
DELETE FROM app_settings WHERE key = 'youtube_uploads_enabled';
DROP INDEX IF EXISTS publish_jobs_media_uidx;
DROP INDEX IF EXISTS publish_jobs_content_idx;
DROP INDEX IF EXISTS publish_jobs_status_idx;
ALTER TABLE publish_jobs
  DROP COLUMN IF EXISTS platform, DROP COLUMN IF EXISTS hold_reason, DROP COLUMN IF EXISTS next_attempt_at,
  DROP COLUMN IF EXISTS step_started_at, DROP COLUMN IF EXISTS platform_media_id, DROP COLUMN IF EXISTS permalink,
  DROP COLUMN IF EXISTS published_at, DROP COLUMN IF EXISTS created_by, DROP COLUMN IF EXISTS approved_at;
DROP INDEX IF EXISTS media_uploads_content_idx;
ALTER TABLE media_uploads DROP CONSTRAINT IF EXISTS media_uploads_purpose_take;
DELETE FROM media_uploads WHERE take_id IS NULL;
ALTER TABLE media_uploads DROP COLUMN IF EXISTS purpose;
ALTER TABLE media_uploads ALTER COLUMN take_id SET NOT NULL;
-- The gate as it was in 0008.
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
  IF p_subject_type = 'final_asset' THEN
    SELECT a.* INTO latest FROM approvals a
      WHERE a.master_content_id = p_content AND a.subject_type = 'final_asset'
        AND NOT EXISTS (SELECT 1 FROM approval_revocations r WHERE r.approval_id = a.id)
      ORDER BY a.decided_at DESC, a.id DESC LIMIT 1;
    RETURN FOUND AND latest.decision = 'approved'
      AND EXISTS (SELECT 1 FROM app_users u WHERE u.id = latest.approver_id AND u.role = 'owner')
      AND EXISTS (SELECT 1 FROM creative_assets ca WHERE ca.id = latest.subject_id AND ca.sha256 = latest.subject_hash)
      AND (NOT EXISTS (SELECT 1 FROM studio_renders sr WHERE sr.asset_id = latest.subject_id)
           OR EXISTS (SELECT 1 FROM studio_approval_confirmations c WHERE c.approval_id = latest.id AND c.event = 'approved'));
  END IF;
  SELECT a.* INTO latest FROM approvals a
    WHERE a.master_content_id = p_content AND a.subject_type = p_subject_type
    ORDER BY a.decided_at DESC, a.id DESC LIMIT 1;
  RETURN FOUND AND latest.decision = 'approved'
    AND EXISTS (SELECT 1 FROM app_users u WHERE u.id = latest.approver_id AND u.role = 'owner');
END $$;
DELETE FROM schema_migrations WHERE version = '0018_publishing';
