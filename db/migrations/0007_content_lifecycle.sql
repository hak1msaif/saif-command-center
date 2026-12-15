-- 0007 Content lifecycle (Production Command Center, Milestone 2 start).
-- Additive only: new types, new nullable/defaulted columns, new tables, triggers.
-- Rollback: db/rollback/0007_content_lifecycle.down.sql (take a backup first).

-- The 32 lifecycle states from the founder's directive, in order. The order matters:
-- forward moves are checked against the approval gates they cross.
CREATE TYPE content_state AS ENUM (
  'idea_submitted', 'research_underway', 'research_complete', 'brief_assigned',
  'script_requested', 'script_in_progress', 'script_ready_for_review', 'script_revisions_requested', 'script_approved',
  'ready_to_record', 'recording_underway', 'raw_footage_uploaded',
  'editing_queued', 'editing_underway', 'initial_edit_complete', 'edit_under_review', 'edit_revisions_requested', 'final_edit_approved',
  'platform_versions_generated', 'trial_variations_generated', 'trials_awaiting_approval', 'trials_scheduled', 'trials_published',
  'trial_performance_collection', 'evaluation_complete', 'distribution_decision_pending',
  'main_publication_approved', 'scheduled', 'published', 'performance_monitored', 'analysis_complete', 'repurpose_or_archived'
);

-- short_form: originals that may get trials; trial_first: trials before the main post;
-- long_form: weekly YouTube (no trial states); repurposed: cut from existing material (no trial states).
CREATE TYPE content_workflow AS ENUM ('short_form', 'trial_first', 'long_form', 'repurposed');

-- ---------------------------------------------------------------- master_contents
-- lifecycle_state is NULL for records made before the production pipeline (e.g. Trial Reel Lab experiments).
ALTER TABLE master_contents
  ADD COLUMN workflow            content_workflow NOT NULL DEFAULT 'short_form',
  ADD COLUMN lifecycle_state     content_state,
  ADD COLUMN priority            priority_level NOT NULL DEFAULT 'p2',
  ADD COLUMN deadline_at         timestamptz,
  ADD COLUMN record_on           date,
  ADD COLUMN objective           text,
  ADD COLUMN target_audience     text,
  ADD COLUMN core_message        text,
  ADD COLUMN emotional_response  text,
  ADD COLUMN evidence            text,
  ADD COLUMN hook_direction      text,
  ADD COLUMN visual_direction    text,
  ADD COLUMN recording_location  text,
  ADD COLUMN camera_direction    text,
  ADD COLUMN delivery_direction  text,
  ADD COLUMN cta                 text,
  ADD COLUMN experiment_design   text,
  ADD COLUMN primary_metric      text,
  ADD COLUMN secondary_metrics   text,
  ADD COLUMN reference_urls      text[] NOT NULL DEFAULT '{}',
  ADD COLUMN assigned_to         text CHECK (assigned_to IS NULL OR assigned_to IN ('hakim', 'chatgpt', 'claude', 'grokbot', 'saif_studio', 'publishing_agent', 'lead_engineer')),
  ADD COLUMN blocked_reason      text,
  ADD COLUMN current_script_id   uuid;

CREATE INDEX master_contents_lifecycle_idx ON master_contents (lifecycle_state, priority, deadline_at) WHERE lifecycle_state IS NOT NULL;

-- ---------------------------------------------------------------- scripts
-- Each row is one immutable version. content_sha256 covers everything that gets approved.
ALTER TABLE scripts
  ADD COLUMN title               text,
  ADD COLUMN hooks               jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(hooks) = 'array'),
  ADD COLUMN visual_hook         text,
  ADD COLUMN delivery_notes      text,
  ADD COLUMN broll               text,
  ADD COLUMN on_screen_text      text,
  ADD COLUMN cta                 text,
  ADD COLUMN captions            jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(captions) = 'object'),
  ADD COLUMN trial_instructions  text,
  ADD COLUMN change_note         text,
  ADD COLUMN estimated_seconds   integer CHECK (estimated_seconds IS NULL OR estimated_seconds > 0),
  ADD COLUMN content_sha256      text;

ALTER TABLE master_contents
  ADD CONSTRAINT master_contents_current_script_fk FOREIGN KEY (current_script_id) REFERENCES scripts(id);

CREATE OR REPLACE FUNCTION scripts_hash() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.content_sha256 := encode(sha256(convert_to(jsonb_build_object(
    'body', NEW.body, 'title', NEW.title, 'hooks', NEW.hooks, 'visual_hook', NEW.visual_hook,
    'delivery_notes', NEW.delivery_notes, 'broll', NEW.broll, 'on_screen_text', NEW.on_screen_text, 'cta', NEW.cta,
    'captions', NEW.captions, 'trial_instructions', NEW.trial_instructions, 'estimated_seconds', NEW.estimated_seconds
  )::text, 'UTF8')), 'hex');
  RETURN NEW;
END $$;
CREATE TRIGGER scripts_hash BEFORE INSERT ON scripts FOR EACH ROW EXECUTE FUNCTION scripts_hash();
UPDATE scripts SET content_sha256 = encode(sha256(convert_to(jsonb_build_object(
    'body', body, 'title', title, 'hooks', hooks, 'visual_hook', visual_hook, 'delivery_notes', delivery_notes, 'broll', broll,
    'on_screen_text', on_screen_text, 'cta', cta, 'captions', captions, 'trial_instructions', trial_instructions,
    'estimated_seconds', estimated_seconds)::text, 'UTF8')), 'hex');
ALTER TABLE scripts ALTER COLUMN content_sha256 SET NOT NULL;

-- Script versions never change once written; a revision is a new version.
CREATE OR REPLACE FUNCTION scripts_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'script versions are immutable; write a new version instead' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER scripts_immutable BEFORE UPDATE OR DELETE ON scripts FOR EACH ROW EXECUTE FUNCTION scripts_immutable();

-- ---------------------------------------------------------------- approvals
ALTER TABLE approvals ADD COLUMN master_content_id uuid REFERENCES master_contents(id);
ALTER TABLE approvals DROP CONSTRAINT approvals_subject_type_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_subject_type_check CHECK (subject_type IN (
  'filming_concept', 'final_asset', 'publish_job', 'trial_graduation', 'trial_experiment', 'agent_version',
  'infrastructure_change', 'report_distribution', 'script_version', 'main_distribution'));
CREATE INDEX approvals_content_idx ON approvals (master_content_id, subject_type, decided_at DESC) WHERE master_content_id IS NOT NULL;

-- Approval records are permanent: a change of mind is a new row ('revoked', 'rejected', ...).
CREATE OR REPLACE FUNCTION approvals_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'approvals are permanent; record a new decision instead' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER approvals_immutable BEFORE UPDATE OR DELETE ON approvals FOR EACH ROW EXECUTE FUNCTION approvals_immutable();

-- True when the latest decision on this content's subject of this type is 'approved' by the owner (agents can't approve:
-- approver_id is always a person).
-- For script_version the approval must be for the content's CURRENT version and its exact hash.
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

-- ---------------------------------------------------------------- content_transitions
CREATE TABLE content_transitions (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  master_content_id  uuid NOT NULL REFERENCES master_contents(id) ON DELETE CASCADE,
  from_state         content_state,
  to_state           content_state NOT NULL,
  actor_user_id      uuid REFERENCES app_users(id),
  actor_agent_id     uuid REFERENCES ai_agents(id),
  actor_service      text,
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(actor_user_id, actor_agent_id, actor_service) >= 1)
);
CREATE INDEX content_transitions_content_idx ON content_transitions (master_content_id, created_at);

-- States each workflow may use (trial states only for short_form and trial_first).
CREATE OR REPLACE FUNCTION content_state_allowed(p_workflow content_workflow, p_state content_state) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_workflow IN ('short_form', 'trial_first')
      OR p_state NOT IN ('trial_variations_generated', 'trials_awaiting_approval', 'trials_scheduled', 'trials_published',
                         'trial_performance_collection', 'evaluation_complete', 'distribution_decision_pending');
$$;

-- Backward moves that are part of normal work (anything to repurpose_or_archived is also allowed).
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

-- Gates: reaching or passing the state requires the approval type.
CREATE OR REPLACE FUNCTION content_gate_for(p_state content_state) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_state
    WHEN 'script_approved' THEN 'script_version'
    WHEN 'final_edit_approved' THEN 'final_asset'
    WHEN 'trials_scheduled' THEN 'trial_experiment'
    WHEN 'main_publication_approved' THEN 'main_distribution'
  END;
$$;

CREATE OR REPLACE FUNCTION content_transitions_apply() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  mc master_contents%ROWTYPE;
  s content_state;
  gate text;
BEGIN
  SELECT * INTO mc FROM master_contents WHERE id = NEW.master_content_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'content % not found', NEW.master_content_id; END IF;
  NEW.from_state := mc.lifecycle_state;

  IF NEW.from_state IS NULL THEN
    IF NEW.to_state <> 'idea_submitted' THEN
      RAISE EXCEPTION 'content tracking starts at idea_submitted' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.to_state = NEW.from_state THEN
    RAISE EXCEPTION 'content is already %', NEW.to_state USING ERRCODE = 'check_violation';
  ELSIF NOT content_state_allowed(mc.workflow, NEW.to_state) THEN
    RAISE EXCEPTION 'state % is not part of the % workflow', NEW.to_state, mc.workflow USING ERRCODE = 'check_violation';
  ELSIF NEW.to_state < NEW.from_state THEN
    IF NEW.to_state <> 'repurpose_or_archived' AND NOT content_backward_allowed(NEW.from_state, NEW.to_state) THEN
      RAISE EXCEPTION 'cannot move back from % to %', NEW.from_state, NEW.to_state USING ERRCODE = 'check_violation';
    END IF;
    IF coalesce(btrim(NEW.reason), '') = '' THEN
      RAISE EXCEPTION 'moving back to % needs a reason', NEW.to_state USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.to_state <> 'repurpose_or_archived' THEN
    -- Forward: every gate in (from, to] must be passed.
    FOREACH s IN ARRAY enum_range(NEW.from_state, NEW.to_state) LOOP
      CONTINUE WHEN s = NEW.from_state;
      gate := content_gate_for(s);
      CONTINUE WHEN gate IS NULL OR NOT content_state_allowed(mc.workflow, s);
      IF NOT content_gate_passed(mc.id, gate) THEN
        RAISE EXCEPTION 'approval gate: % needs an approved % first', s, gate USING ERRCODE = 'check_violation';
      END IF;
    END LOOP;
    IF NEW.to_state >= 'script_ready_for_review' AND mc.current_script_id IS NULL THEN
      RAISE EXCEPTION 'there is no script version yet' USING ERRCODE = 'check_violation';
    END IF;
    -- Raw footage uploaded means a file exists: at least one take with an uploaded asset.
    IF NEW.from_state < 'raw_footage_uploaded' AND NEW.to_state >= 'raw_footage_uploaded'
       AND NOT EXISTS (SELECT 1 FROM takes t WHERE t.master_content_id = mc.id AND t.asset_id IS NOT NULL) THEN
      RAISE EXCEPTION 'raw_footage_uploaded needs at least one uploaded take' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.from_state IS DISTINCT FROM NEW.to_state THEN
    UPDATE master_contents SET lifecycle_state = NEW.to_state WHERE id = mc.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER content_transitions_apply BEFORE INSERT ON content_transitions FOR EACH ROW EXECUTE FUNCTION content_transitions_apply();

CREATE OR REPLACE FUNCTION content_transitions_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;  -- cascade from deleting the content
  RAISE EXCEPTION 'content_transitions is append-only' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER content_transitions_append_only BEFORE UPDATE OR DELETE ON content_transitions
  FOR EACH ROW EXECUTE FUNCTION content_transitions_append_only();

-- lifecycle_state changes only through content_transitions (the trigger above runs at depth 1,
-- so its UPDATE arrives here at depth 2). New content is created untracked (NULL); tracking starts with a
-- transition to idea_submitted, so every state, the first included, has a transition row.
CREATE OR REPLACE FUNCTION master_contents_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'lifecycle_state changes only through content_transitions' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.lifecycle_state IS NOT NULL THEN
    RAISE EXCEPTION 'new content starts untracked; insert a content_transitions row to idea_submitted' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.current_script_id IS DISTINCT FROM OLD.current_script_id THEN
    IF NEW.current_script_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM scripts s WHERE s.id = NEW.current_script_id AND s.master_content_id = NEW.id) THEN
      RAISE EXCEPTION 'current script must belong to this content' USING ERRCODE = 'check_violation';
    END IF;
    -- Once a script is approved the version is locked until a revision is requested.
    IF OLD.lifecycle_state IS NOT NULL AND OLD.lifecycle_state > 'script_revisions_requested' THEN
      RAISE EXCEPTION 'the script is locked at %; request a revision first', OLD.lifecycle_state USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER master_contents_lifecycle_guard BEFORE INSERT OR UPDATE ON master_contents
  FOR EACH ROW EXECUTE FUNCTION master_contents_lifecycle_guard();

-- ---------------------------------------------------------------- recording
CREATE TABLE recording_sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id  uuid NOT NULL REFERENCES master_contents(id) ON DELETE CASCADE,
  script_id          uuid REFERENCES scripts(id),       -- the exact version recorded
  started_by         uuid REFERENCES app_users(id),
  started_at         timestamptz NOT NULL DEFAULT now(),
  ended_at           timestamptz,
  location           text,
  notes              text,
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE INDEX recording_sessions_content_idx ON recording_sessions (master_content_id, started_at DESC);

CREATE TABLE takes (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id     uuid NOT NULL REFERENCES master_contents(id) ON DELETE CASCADE,
  recording_session_id  uuid REFERENCES recording_sessions(id) ON DELETE SET NULL,
  name                  text NOT NULL,
  kind                  text NOT NULL DEFAULT 'main' CHECK (kind IN ('main', 'broll', 'supplemental')),
  preferred             boolean NOT NULL DEFAULT false,
  notes                 text,
  asset_id              uuid REFERENCES creative_assets(id),  -- set once the file is uploaded
  created_by            uuid REFERENCES app_users(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (master_content_id, name)
);

-- ---------------------------------------------------------------- review comments
CREATE TABLE review_comments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id  uuid NOT NULL REFERENCES master_contents(id) ON DELETE CASCADE,
  subject_type       text NOT NULL CHECK (subject_type IN ('script_version', 'edit_version')),
  subject_id         uuid NOT NULL,
  anchor             jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {"line": 12} for scripts, {"ms": 15300} for video
  body               text NOT NULL CHECK (btrim(body) <> ''),
  author_user_id     uuid REFERENCES app_users(id),
  author_agent_id    uuid REFERENCES ai_agents(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  resolved_at        timestamptz,
  resolved_by        uuid REFERENCES app_users(id),
  CHECK (num_nonnulls(author_user_id, author_agent_id) = 1)
);
CREATE INDEX review_comments_subject_idx ON review_comments (subject_type, subject_id, created_at);
