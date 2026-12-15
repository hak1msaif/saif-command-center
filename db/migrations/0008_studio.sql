-- 0008: SAIF Studio connection (contract v1.0, https://claude.ai/artifact/F3CSJzSRpZwKcxrjLLP4Th).
-- The Command Center sends editing jobs to Studio and receives signed status events back. Studio never publishes:
-- a render becomes publishable only after Hakim approves its exact render_id + sha256 here and Studio confirms it.
-- New tables only, plus a stricter final_asset gate. Rollback: db/rollback/0008_studio.down.sql.

-- One editing job per send. job_id is minted here (JOB-YYYY-NNNNNN) and is Studio's idempotency key.
CREATE SEQUENCE studio_job_seq START 1;
CREATE TABLE studio_jobs (
  job_id             text PRIMARY KEY DEFAULT ('JOB-' || to_char(now() AT TIME ZONE 'UTC', 'YYYY') || '-' || lpad(nextval('studio_job_seq')::text, 6, '0')),
  master_content_id  uuid NOT NULL REFERENCES master_contents(id),
  job_type           text NOT NULL CHECK (job_type IN ('short_form', 'long_form', 'repurpose')),
  format_template    text NOT NULL,
  request            jsonb NOT NULL,                  -- the exact JSON body sent to POST /v1/jobs
  request_sha256     text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  status             text NOT NULL DEFAULT 'queued_to_send' CHECK (status IN (
                       'queued_to_send', 'sent', 'accepted', 'media_validated', 'transcribed', 'editing', 'rendering',
                       'review_required', 'changes_requested', 'approved', 'rejected', 'blocked', 'failed', 'cancelled')),
  last_seq           integer NOT NULL DEFAULT 0,        -- highest event sequence applied; older events are stored but not applied
  latest_version     integer,
  queue_position     integer,
  eta                timestamptz,
  at_risk            boolean NOT NULL DEFAULT false,
  blocked_reason     text,
  status_message     text,
  created_by         uuid NOT NULL REFERENCES app_users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  last_polled_at     timestamptz
);
CREATE INDEX studio_jobs_content_idx ON studio_jobs (master_content_id, created_at DESC);
CREATE INDEX studio_jobs_open_idx ON studio_jobs (status) WHERE status NOT IN ('approved', 'rejected', 'failed', 'cancelled');

-- Every inbound event exactly as received (append-only). delivery_id is X-Saif-Delivery-Id: a repeat is ignored.
CREATE TABLE studio_deliveries (
  delivery_id   text PRIMARY KEY,
  job_id        text REFERENCES studio_jobs(job_id),
  event_type    text NOT NULL,
  seq           integer,
  payload       jsonb NOT NULL,
  applied       boolean NOT NULL,                     -- false = stored only (out of order, unknown job or unknown type)
  note          text,
  source        text NOT NULL DEFAULT 'webhook' CHECK (source IN ('webhook', 'poll')),
  received_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX studio_deliveries_job_idx ON studio_deliveries (job_id, received_at);
CREATE OR REPLACE FUNCTION studio_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER studio_deliveries_append_only BEFORE UPDATE OR DELETE ON studio_deliveries FOR EACH ROW EXECUTE FUNCTION studio_append_only();

-- Renders Studio reported. Immutable: render_id always means the same bytes. Each is also a creative_assets row
-- (storage_uri studio://render/<id>) so the existing final_asset approval and gate apply to it.
CREATE TABLE studio_renders (
  render_id          text PRIMARY KEY,
  job_id             text NOT NULL REFERENCES studio_jobs(job_id),
  master_content_id  uuid NOT NULL REFERENCES master_contents(id),
  version            integer NOT NULL CHECK (version > 0),
  output_id          text,
  kind               text NOT NULL DEFAULT 'master' CHECK (kind IN ('master', 'trial_variant')),
  experiment_id      text,
  sha256             text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes              bigint,
  duration_ms        integer,
  asset_id           uuid NOT NULL UNIQUE REFERENCES creative_assets(id),
  completed_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX studio_renders_content_idx ON studio_renders (master_content_id, version DESC);
CREATE TRIGGER studio_renders_immutable BEFORE UPDATE OR DELETE ON studio_renders FOR EACH ROW EXECUTE FUNCTION studio_append_only();

-- Studio's confirmations (version.approved / version.approval_revoked), linked to the approval recorded here.
CREATE TABLE studio_approval_confirmations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id    uuid NOT NULL REFERENCES approvals(id),
  render_id      text NOT NULL REFERENCES studio_renders(render_id),
  event          text NOT NULL CHECK (event IN ('approved', 'revoked')),
  delivery_id    text REFERENCES studio_deliveries(delivery_id),
  confirmed_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (approval_id, event)
);
CREATE TRIGGER studio_approval_confirmations_append_only BEFORE UPDATE OR DELETE ON studio_approval_confirmations FOR EACH ROW EXECUTE FUNCTION studio_append_only();

-- Signed calls waiting to go to Studio (job create, approval, revoke, revision, cancel). Retried by the worker.
CREATE TABLE studio_outbox (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL CHECK (kind IN ('job', 'approval', 'revoke', 'revision', 'cancel')),
  job_id           text REFERENCES studio_jobs(job_id),
  approval_id      uuid REFERENCES approvals(id),
  method           text NOT NULL DEFAULT 'POST' CHECK (method = 'POST'),
  path             text NOT NULL CHECK (path ~ '^/v1/'),
  body             jsonb NOT NULL,
  idempotency_key  text NOT NULL UNIQUE,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'rejected', 'gave_up')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_http_status integer,
  last_error       text,
  response         jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz
);
CREATE INDEX studio_outbox_due_idx ON studio_outbox (next_attempt_at) WHERE status = 'pending';

-- Revoking an approval is a new row, never a change to the approval itself.
CREATE TABLE approval_revocations (
  approval_id  uuid PRIMARY KEY REFERENCES approvals(id),
  revoked_by   uuid NOT NULL REFERENCES app_users(id),
  reason       text,
  revoked_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER approval_revocations_append_only BEFORE UPDATE OR DELETE ON approval_revocations FOR EACH ROW EXECUTE FUNCTION studio_append_only();

-- final_asset gate, stricter: the latest final_asset decision must be an owner's approval, not revoked, whose hash equals
-- the approved asset's sha256; and for a Studio render, Studio must have confirmed it (version.approved).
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

-- Withdrawing a final-edit approval sends the item back to review.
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
    ('final_edit_approved', 'edit_under_review'),
    ('trials_awaiting_approval', 'trial_variations_generated'),
    ('distribution_decision_pending', 'trial_variations_generated'),
    ('repurpose_or_archived', 'idea_submitted'));
$$;
