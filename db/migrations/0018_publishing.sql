-- 0018 Publishing queue (approved by Hakim 2026-12-17: Instagram, TikTok and YouTube, each post approved by the owner).
-- Additive only. Rollback: db/rollback/0018_publishing.down.sql (take a backup first).
--
-- Finished edits are uploaded like footage, but belong to the whole video instead of a take.
ALTER TABLE media_uploads ALTER COLUMN take_id DROP NOT NULL;
ALTER TABLE media_uploads ADD COLUMN purpose text NOT NULL DEFAULT 'take_footage' CHECK (purpose IN ('take_footage', 'final_edit'));
ALTER TABLE media_uploads ADD CONSTRAINT media_uploads_purpose_take CHECK ((purpose = 'take_footage') = (take_id IS NOT NULL));
CREATE INDEX media_uploads_content_idx ON media_uploads (master_content_id, purpose, created_at DESC);

-- publish_jobs (0001) already carries the exact-version approval guard and the emergency pause. The columns below
-- track the platform steps and the receipt.
ALTER TABLE publish_jobs
  ADD COLUMN platform          platform,
  ADD COLUMN hold_reason       text,          -- why an approved job is waiting (e.g. YouTube audit, missing permission)
  ADD COLUMN next_attempt_at   timestamptz,   -- retry back-off
  ADD COLUMN step_started_at   timestamptz,   -- when the current platform step began (stuck-step detection)
  ADD COLUMN platform_media_id text,
  ADD COLUMN permalink         text,
  ADD COLUMN published_at      timestamptz,
  ADD COLUMN created_by        uuid REFERENCES app_users(id),
  ADD COLUMN approved_at       timestamptz;
UPDATE publish_jobs j SET platform = a.platform FROM social_accounts a WHERE a.id = j.social_account_id AND j.platform IS NULL;
CREATE INDEX publish_jobs_status_idx ON publish_jobs (status, scheduled_for);
CREATE INDEX publish_jobs_content_idx ON publish_jobs (master_content_id, created_at DESC);
-- One post per platform media id.
CREATE UNIQUE INDEX publish_jobs_media_uidx ON publish_jobs (platform, platform_media_id) WHERE platform_media_id IS NOT NULL;

-- YouTube uploads stay held until Google's API audit passes (unaudited uploads are locked private).
INSERT INTO app_settings (key, value) VALUES ('youtube_uploads_enabled', 'false'::jsonb) ON CONFLICT (key) DO NOTHING;

-- Publishing moves a short-form item from final_edit_approved to scheduled/published. Without trials, the trial gate
-- on the way has nothing to approve; this version of the gate (otherwise as in 0008) lets it pass in that case only.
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
  -- A short-form original posted straight from its approved edit, skipping trials: there is no trial set to approve,
  -- so that gate doesn't apply. Items that entered the trial steps, trial_first items, and short-form items that do
  -- have an experiment still need the approval.
  IF p_subject_type = 'trial_experiment' AND mc.workflow = 'short_form'
     AND (mc.lifecycle_state IS NULL OR mc.lifecycle_state < 'trial_variations_generated')
     AND NOT EXISTS (SELECT 1 FROM trial_experiments te WHERE te.master_content_id = p_content AND te.status <> 'cancelled') THEN
    RETURN true;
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
