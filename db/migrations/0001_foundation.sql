-- SAIF Content Intelligence Command Center
-- Migration 0001: data foundation
--
-- Conventions
--   * All timestamps are timestamptz and stored in UTC. Display tz defaults to America/New_York (see app_settings).
--   * Every creative concept has one master_contents row (canonical master_code, e.g. SAIF-000123).
--   * Every platform post / Trial Reel variation is its own publications row linked to the master.
--   * metric_observations is append-only: values are never overwritten. Corrections are new rows that
--     reference the row they supersede.
--   * Text that originates outside the system (captions, imports, competitor posts) is data, never instructions.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------------------
-- Enumerations
-- ---------------------------------------------------------------------------
CREATE TYPE platform AS ENUM ('instagram', 'tiktok', 'youtube');

CREATE TYPE user_role AS ENUM ('owner', 'admin', 'editor', 'analyst', 'viewer');

CREATE TYPE integration_provider AS ENUM (
  'instagram_login',          -- Instagram API with Instagram Login (graph.instagram.com)
  'instagram_facebook_login', -- Instagram API with Facebook Login (graph.facebook.com)
  'tiktok_display',           -- Login Kit + Display API (open.tiktokapis.com /v2/user|video)
  'tiktok_business',          -- TikTok API for Business, Accounts API (organic insights)
  'tiktok_content_posting',   -- Content Posting API
  'youtube_data',             -- YouTube Data API v3
  'youtube_analytics',        -- YouTube Analytics API (targeted queries)
  'vidiq',                    -- vidIQ connector (historical import)
  'manual_import'             -- CSV / screenshot / native export uploads
);

CREATE TYPE integration_status AS ENUM ('not_configured', 'pending_review', 'active', 'degraded', 'expired', 'revoked', 'error');

CREATE TYPE media_kind AS ENUM ('reel', 'story', 'carousel', 'image', 'video', 'short', 'long_form', 'live', 'photo_post', 'other');

CREATE TYPE metric_kind AS ENUM (
  'cumulative',   -- lifetime running total (views so far); growth = delta between observations
  'interval',     -- value measured over an explicit [interval_start, interval_end) window
  'gauge',        -- point-in-time value (follower_count now)
  'ratio',        -- precomputed by the platform (averageViewPercentage, full_video_watched_rate)
  'distribution'  -- breakdown share (demographics, traffic sources, retention curve points)
);

CREATE TYPE data_source AS ENUM (
  'instagram_api', 'tiktok_display_api', 'tiktok_business_api', 'youtube_data_api', 'youtube_analytics_api',
  'vidiq', 'buzzfy', 'muse', 'native_export', 'screenshot_manual', 'manual_entry'
);

CREATE TYPE quality_status AS ENUM ('ok', 'estimated', 'provisional', 'final', 'corrected', 'suspect', 'rejected');

CREATE TYPE task_status AS ENUM (
  'research', 'creative_brief', 'assigned', 'script_development', 'strategic_review', 'revision_required',
  'approved_for_filming', 'filmed', 'editing', 'quality_control', 'pending_publication_approval',
  'approved_for_publication', 'scheduled', 'published', 'performance_monitoring', 'completed', 'blocked'
);

CREATE TYPE priority_level AS ENUM ('p0', 'p1', 'p2', 'p3');

CREATE TYPE approval_decision AS ENUM ('approved', 'rejected', 'changes_requested', 'revoked');

CREATE TYPE asset_kind AS ENUM (
  'raw_footage', 'first_draft', 'revised_edit', 'final_master', 'platform_export',
  'trial_variation', 'thumbnail', 'caption_file', 'screenshot', 'other'
);

CREATE TYPE publish_job_status AS ENUM (
  'draft', 'awaiting_approval', 'approved', 'queued', 'uploading', 'processing',
  'verifying', 'published', 'failed', 'cancelled', 'paused', 'manual_required'
);

CREATE TYPE trial_graduation_strategy AS ENUM ('MANUAL', 'SS_PERFORMANCE');

CREATE TYPE agent_provider AS ENUM ('openai', 'anthropic', 'xai', 'internal');

CREATE TYPE agent_run_status AS ENUM ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'budget_exceeded', 'loop_limited');

CREATE TYPE memory_visibility AS ENUM ('owner_only', 'all_agents', 'restricted_roles');

CREATE TYPE alert_severity AS ENUM ('info', 'notice', 'warning', 'critical');

CREATE TYPE import_status AS ENUM ('uploaded', 'parsing', 'needs_review', 'committed', 'failed', 'rejected');

-- ---------------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TABLE app_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app_settings (key, value) VALUES
  ('display_timezone', '"America/New_York"'),
  ('publishing_paused', 'false'),
  ('max_ai_revision_rounds', '3');

-- ---------------------------------------------------------------------------
-- People, roles and accounts
-- ---------------------------------------------------------------------------
CREATE TABLE app_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  display_name  text NOT NULL,
  role          user_role NOT NULL DEFAULT 'viewer',
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER app_users_touch BEFORE UPDATE ON app_users FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE team_members (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid REFERENCES app_users(id),
  name         text NOT NULL,
  title        text NOT NULL,           -- e.g. 'Video Editor'
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE social_accounts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform             platform NOT NULL,
  platform_account_id  text NOT NULL,
  handle               text NOT NULL,
  display_name         text,
  account_type         text,          -- 'business', 'creator', 'personal', 'brand_channel'
  profile_url          text,
  is_owned             boolean NOT NULL DEFAULT true,   -- false = competitor / tracked account
  is_active            boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, platform_account_id)
);
CREATE TRIGGER social_accounts_touch BEFORE UPDATE ON social_accounts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE platform_integrations (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  social_account_id      uuid REFERENCES social_accounts(id) ON DELETE CASCADE,
  provider               integration_provider NOT NULL,
  status                 integration_status NOT NULL DEFAULT 'not_configured',
  api_version            text,
  -- Secrets are encrypted in the application (AES-256-GCM, key from env / KMS) before they reach the DB.
  access_token_enc       bytea,
  refresh_token_enc      bytea,
  token_key_id           text,
  access_expires_at      timestamptz,
  refresh_expires_at     timestamptz,
  last_refreshed_at      timestamptz,
  last_sync_at           timestamptz,
  last_error             text,
  consecutive_failures   integer NOT NULL DEFAULT 0,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (social_account_id, provider)
);
CREATE TRIGGER platform_integrations_touch BEFORE UPDATE ON platform_integrations FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX platform_integrations_expiry_idx ON platform_integrations (access_expires_at) WHERE status = 'active';

CREATE TABLE integration_permissions (
  integration_id  uuid NOT NULL REFERENCES platform_integrations(id) ON DELETE CASCADE,
  scope           text NOT NULL,                  -- e.g. 'instagram_business_manage_insights', 'video.list'
  granted         boolean NOT NULL,
  app_review      text,                           -- 'approved', 'pending', 'not_submitted', 'not_required'
  verified_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (integration_id, scope)
);

-- ---------------------------------------------------------------------------
-- Creative catalogue
-- ---------------------------------------------------------------------------
CREATE TABLE content_pillars (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE,
  description text,
  is_active   boolean NOT NULL DEFAULT true
);

CREATE TABLE editing_styles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE,
  description text
);

CREATE SEQUENCE master_code_seq START 1;

CREATE TABLE master_contents (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_code       text NOT NULL UNIQUE DEFAULT ('SAIF-' || lpad(nextval('master_code_seq')::text, 6, '0')),
  working_title     text NOT NULL,
  pillar_id         uuid REFERENCES content_pillars(id),
  editing_style_id  uuid REFERENCES editing_styles(id),
  status            task_status NOT NULL DEFAULT 'research',
  concept_summary   text,
  target_duration_s integer CHECK (target_duration_s IS NULL OR target_duration_s > 0),
  created_by        uuid REFERENCES app_users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER master_contents_touch BEFORE UPDATE ON master_contents FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX master_contents_pillar_idx ON master_contents (pillar_id);
CREATE INDEX master_contents_status_idx ON master_contents (status);

CREATE TABLE scripts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id  uuid NOT NULL REFERENCES master_contents(id) ON DELETE CASCADE,
  version            integer NOT NULL CHECK (version > 0),
  body               text NOT NULL,
  author_user_id     uuid REFERENCES app_users(id),
  author_agent_id    uuid,                         -- FK added after ai_agents
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (master_content_id, version)
);

CREATE TABLE hooks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id  uuid NOT NULL REFERENCES master_contents(id) ON DELETE CASCADE,
  variant_label      text NOT NULL,                -- 'A', 'B', 'C'
  spoken_text        text,
  on_screen_text     text,
  first_frame_desc   text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (master_content_id, variant_label)
);

CREATE TABLE creative_assets (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id  uuid NOT NULL REFERENCES master_contents(id) ON DELETE CASCADE,
  kind               asset_kind NOT NULL,
  version            integer NOT NULL DEFAULT 1 CHECK (version > 0),
  storage_uri        text NOT NULL,                -- s3://, r2://, gdrive:// or https link
  sha256             text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  mime_type          text,
  bytes              bigint,
  duration_ms        integer,
  width              integer,
  height             integer,
  uploaded_by        uuid REFERENCES app_users(id),
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX creative_assets_master_idx ON creative_assets (master_content_id, kind, version DESC);

CREATE TABLE publications (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id     uuid REFERENCES master_contents(id),  -- nullable until matched (historical imports)
  social_account_id     uuid NOT NULL REFERENCES social_accounts(id),
  platform              platform NOT NULL,
  platform_media_id     text NOT NULL,
  media_kind            media_kind NOT NULL,
  media_product_type    text,                     -- native value, e.g. IG 'REELS' / 'FEED' / 'STORY'
  is_trial_reel         boolean NOT NULL DEFAULT false,
  caption               text,                     -- untrusted external text
  title                 text,
  permalink             text,
  thumbnail_url         text,
  thumbnail_fetched_at  timestamptz,
  thumbnail_expires_at  timestamptz,              -- TikTok cover URLs expire; refresh via /v2/video/query/
  duration_ms           integer,
  published_at          timestamptz,
  first_seen_at         timestamptz NOT NULL DEFAULT now(),
  match_confidence      numeric(4,3) CHECK (match_confidence IS NULL OR (match_confidence >= 0 AND match_confidence <= 1)),
  match_method          text,                     -- 'publish_job', 'manual', 'caption_similarity', 'asset_hash'
  deleted_on_platform_at timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, platform_media_id)
);
CREATE TRIGGER publications_touch BEFORE UPDATE ON publications FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX publications_master_idx ON publications (master_content_id);
CREATE INDEX publications_account_published_idx ON publications (social_account_id, published_at DESC);
CREATE INDEX publications_unmatched_idx ON publications (published_at DESC) WHERE master_content_id IS NULL;

CREATE TABLE transcripts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  publication_id  uuid REFERENCES publications(id) ON DELETE CASCADE,
  asset_id        uuid REFERENCES creative_assets(id) ON DELETE CASCADE,
  language        text,
  body            text NOT NULL,
  source          text NOT NULL,                 -- 'youtube_captions', 'whisper', 'vidiq', 'manual'
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (publication_id IS NOT NULL OR asset_id IS NOT NULL)
);

-- ---------------------------------------------------------------------------
-- Trial Reels experiments
-- ---------------------------------------------------------------------------
CREATE TABLE trial_experiments (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  experiment_code       text NOT NULL UNIQUE,      -- e.g. 'EXP-2026-0001'
  master_content_id     uuid NOT NULL REFERENCES master_contents(id),
  tested_variable       text NOT NULL,             -- 'hook', 'first_frame', 'caption', 'duration', 'edit'
  hypothesis            text,
  comparison_window_h   integer NOT NULL DEFAULT 24 CHECK (comparison_window_h > 0),
  status                text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','running','analysing','decided','cancelled')),
  director_recommendation text,
  owner_approval_id     uuid,                      -- FK to approvals added below
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trial_experiments_touch BEFORE UPDATE ON trial_experiments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE trial_variations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  experiment_id         uuid NOT NULL REFERENCES trial_experiments(id) ON DELETE CASCADE,
  variation_code        text NOT NULL,             -- 'V1', 'V2', 'V3'
  hook_id               uuid REFERENCES hooks(id),
  first_frame_desc      text,
  caption               text,
  duration_ms           integer,
  edit_version          text,
  asset_id              uuid REFERENCES creative_assets(id),
  publication_id        uuid UNIQUE REFERENCES publications(id),
  graduation_strategy   trial_graduation_strategy NOT NULL DEFAULT 'MANUAL',
  performance_status    text NOT NULL DEFAULT 'pending' CHECK (performance_status IN ('pending','collecting','promising','neutral','underperforming','winner','graduated','retired')),
  graduated_at          timestamptz,
  graduation_approval_id uuid,                     -- Hakim's approval to share to followers
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (experiment_id, variation_code)
);

-- ---------------------------------------------------------------------------
-- Metrics: definitions and append-only observations
-- ---------------------------------------------------------------------------
CREATE TABLE metric_definitions (
  platform        platform NOT NULL,
  metric_name     text NOT NULL,                  -- canonical name used in this system
  native_name     text NOT NULL,                  -- exact field name in the official API
  kind            metric_kind NOT NULL,
  unit            text NOT NULL,                  -- 'count', 'seconds', 'minutes', 'percent', 'ratio'
  scope           text NOT NULL CHECK (scope IN ('media', 'account')),
  applies_to      media_kind[] NOT NULL DEFAULT '{}',
  provider        integration_provider NOT NULL,
  required_scopes text[] NOT NULL DEFAULT '{}',
  is_estimated    boolean NOT NULL DEFAULT false,
  in_development  boolean NOT NULL DEFAULT false,
  latency_note    text,
  definition      text NOT NULL,
  source_doc_url  text NOT NULL,
  verified_on     date NOT NULL,
  PRIMARY KEY (platform, metric_name, provider)
);

CREATE TABLE import_batches (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source           data_source NOT NULL,
  file_uri         text,
  original_name    text,
  sha256           text,
  uploaded_by      uuid REFERENCES app_users(id),
  status           import_status NOT NULL DEFAULT 'uploaded',
  rows_total       integer,
  rows_committed   integer,
  rows_rejected    integer,
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  committed_at     timestamptz
);

CREATE TABLE metric_observations (
  id                 bigint GENERATED ALWAYS AS IDENTITY,
  platform           platform NOT NULL,
  social_account_id  uuid NOT NULL REFERENCES social_accounts(id),
  publication_id     uuid REFERENCES publications(id),    -- NULL = account-level metric
  metric_name        text NOT NULL,
  native_name        text,
  kind               metric_kind NOT NULL,
  value              numeric NOT NULL,
  breakdown          jsonb NOT NULL DEFAULT '{}'::jsonb,  -- e.g. {"age":"25-34"} or {"traffic_source":"SHORTS"}
  observed_at        timestamptz NOT NULL,                -- when we fetched it
  source_timestamp   timestamptz,                         -- 'as of' time reported by the platform, if any
  interval_start     timestamptz,                         -- required for kind = interval
  interval_end       timestamptz,
  source             data_source NOT NULL,
  provider_detail    text,                                -- api version / export template name
  quality            quality_status NOT NULL DEFAULT 'ok',
  supersedes_id      bigint,                              -- correction of an earlier observation
  import_batch_id    uuid REFERENCES import_batches(id),
  dedupe_key         text NOT NULL,
  ingested_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  CHECK (kind <> 'interval' OR (interval_start IS NOT NULL AND interval_end IS NOT NULL AND interval_end > interval_start)),
  CHECK (observed_at <= ingested_at + interval '5 minutes'),
  CHECK (value >= 0 OR kind = 'ratio')
);
ALTER TABLE metric_observations ADD CONSTRAINT metric_observations_supersedes_fk
  FOREIGN KEY (supersedes_id) REFERENCES metric_observations(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX metric_observations_dedupe_idx ON metric_observations (dedupe_key);
CREATE INDEX metric_observations_pub_metric_time_idx
  ON metric_observations (publication_id, metric_name, observed_at) WHERE publication_id IS NOT NULL;
CREATE INDEX metric_observations_account_metric_time_idx
  ON metric_observations (social_account_id, metric_name, observed_at) WHERE publication_id IS NULL;
CREATE INDEX metric_observations_observed_brin ON metric_observations USING brin (observed_at);

-- Append-only enforcement. Values can never be updated. Rows can only be removed through
-- purge_observations() (retention policy or an authorized deletion request), which is audited.
CREATE OR REPLACE FUNCTION metric_observations_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'metric_observations is append-only; insert a correction with supersedes_id instead'
      USING ERRCODE = 'restrict_violation';
  ELSIF TG_OP = 'DELETE' AND coalesce(current_setting('saif.allow_purge', true), 'off') <> 'on' THEN
    RAISE EXCEPTION 'metric_observations rows can only be removed via purge_observations()'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN COALESCE(OLD, NEW);
END $$;
CREATE TRIGGER metric_observations_no_update BEFORE UPDATE OR DELETE ON metric_observations
  FOR EACH ROW EXECUTE FUNCTION metric_observations_guard();

-- Latest non-superseded observation per publication / metric / breakdown.
CREATE VIEW current_metric_values AS
SELECT DISTINCT ON (o.publication_id, o.social_account_id, o.metric_name, o.breakdown)
  o.*,
  now() - o.observed_at AS age
FROM metric_observations o
WHERE o.quality <> 'rejected'
  AND NOT EXISTS (SELECT 1 FROM metric_observations c WHERE c.supersedes_id = o.id)
ORDER BY o.publication_id, o.social_account_id, o.metric_name, o.breakdown, o.observed_at DESC, o.id DESC;

-- ---------------------------------------------------------------------------
-- Approvals (bound to an exact content hash) and revision history
-- ---------------------------------------------------------------------------
CREATE TABLE approvals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type    text NOT NULL CHECK (subject_type IN (
                    'filming_concept','final_asset','publish_job','trial_graduation',
                    'trial_experiment','agent_version','infrastructure_change','report_distribution')),
  subject_id      uuid NOT NULL,
  subject_hash    text NOT NULL,                  -- sha256 of the exact thing approved
  decision        approval_decision NOT NULL,
  approver_id     uuid NOT NULL REFERENCES app_users(id),
  comment         text,
  decided_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_subject_idx ON approvals (subject_type, subject_id, decided_at DESC);

ALTER TABLE trial_experiments ADD CONSTRAINT trial_experiments_approval_fk
  FOREIGN KEY (owner_approval_id) REFERENCES approvals(id);
ALTER TABLE trial_variations ADD CONSTRAINT trial_variations_graduation_approval_fk
  FOREIGN KEY (graduation_approval_id) REFERENCES approvals(id);

CREATE TABLE revision_history (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type  text NOT NULL,
  entity_id    uuid NOT NULL,
  version      integer NOT NULL,
  changed_by_user  uuid REFERENCES app_users(id),
  changed_by_agent uuid,
  snapshot     jsonb NOT NULL,
  change_note  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_type, entity_id, version)
);

-- ---------------------------------------------------------------------------
-- AI team registry, memory and messaging
-- ---------------------------------------------------------------------------
CREATE TABLE ai_agents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          text NOT NULL UNIQUE,              -- 'creative_director', 'editorial_director', 'intelligence_director'
  display_name  text NOT NULL,
  role          text NOT NULL,
  provider      agent_provider NOT NULL,
  is_enabled    boolean NOT NULL DEFAULT false,
  active_version_id uuid,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Versions are immutable. Activating a new version requires an owner approval (enforced below).
CREATE TABLE ai_agent_versions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id           uuid NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
  version            integer NOT NULL CHECK (version > 0),
  instructions       text NOT NULL,
  model              text NOT NULL,
  model_params       jsonb NOT NULL DEFAULT '{}'::jsonb,
  permissions        text[] NOT NULL DEFAULT '{}',
  tools              text[] NOT NULL DEFAULT '{}',
  max_tokens_per_run integer NOT NULL DEFAULT 8000,
  daily_budget_usd   numeric(10,2) NOT NULL DEFAULT 5.00,
  content_hash       text NOT NULL,
  created_by         uuid REFERENCES app_users(id),
  approval_id        uuid REFERENCES approvals(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);
ALTER TABLE ai_agents ADD CONSTRAINT ai_agents_active_version_fk
  FOREIGN KEY (active_version_id) REFERENCES ai_agent_versions(id);
ALTER TABLE scripts ADD CONSTRAINT scripts_author_agent_fk FOREIGN KEY (author_agent_id) REFERENCES ai_agents(id);

CREATE OR REPLACE FUNCTION ai_agent_versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.instructions IS DISTINCT FROM OLD.instructions OR NEW.model IS DISTINCT FROM OLD.model
     OR NEW.permissions IS DISTINCT FROM OLD.permissions OR NEW.tools IS DISTINCT FROM OLD.tools
     OR NEW.model_params IS DISTINCT FROM OLD.model_params OR NEW.content_hash IS DISTINCT FROM OLD.content_hash THEN
    RAISE EXCEPTION 'agent versions are immutable; create a new version' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_agent_versions_immutable BEFORE UPDATE ON ai_agent_versions
  FOR EACH ROW EXECUTE FUNCTION ai_agent_versions_immutable();

-- An agent version may only become active if an owner approved that exact content hash.
CREATE OR REPLACE FUNCTION ai_agents_activation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ok boolean;
BEGIN
  IF NEW.active_version_id IS NOT NULL AND NEW.active_version_id IS DISTINCT FROM OLD.active_version_id THEN
    SELECT EXISTS (
      SELECT 1 FROM ai_agent_versions v
      JOIN approvals a ON a.id = v.approval_id
      JOIN app_users u ON u.id = a.approver_id
      WHERE v.id = NEW.active_version_id AND v.agent_id = NEW.id
        AND a.subject_type = 'agent_version' AND a.subject_id = v.id
        AND a.subject_hash = v.content_hash AND a.decision = 'approved' AND u.role = 'owner'
    ) INTO ok;
    IF NOT ok THEN
      RAISE EXCEPTION 'agent version activation requires owner approval of its exact content hash'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_agents_activation_guard BEFORE UPDATE ON ai_agents
  FOR EACH ROW EXECUTE FUNCTION ai_agents_activation_guard();

CREATE TABLE brand_memory_entries (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_key      text NOT NULL,
  version        integer NOT NULL CHECK (version > 0),
  category       text NOT NULL,                  -- 'fact', 'creative_rule', 'decision', 'messaging', 'performance_insight'
  body           text NOT NULL,
  visibility     memory_visibility NOT NULL DEFAULT 'all_agents',
  allowed_agent_slugs text[] NOT NULL DEFAULT '{}',
  is_current     boolean NOT NULL DEFAULT true,
  authored_by    uuid REFERENCES app_users(id),
  approved_by    uuid REFERENCES app_users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entry_key, version)
);
CREATE UNIQUE INDEX brand_memory_one_current_idx ON brand_memory_entries (entry_key) WHERE is_current;

CREATE TABLE creative_briefs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id  uuid REFERENCES master_contents(id),
  source_report_id   uuid,                         -- FK to intelligence_reports
  author_agent_id    uuid REFERENCES ai_agents(id),
  priority           priority_level NOT NULL DEFAULT 'p2',
  body               jsonb NOT NULL,
  version            integer NOT NULL DEFAULT 1,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE intelligence_reports (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL CHECK (kind IN ('daily','weekly','monthly','trial_reels','experiments','competitors','editor_production','revenue','integration_health','ad_hoc')),
  period_start    timestamptz,
  period_end      timestamptz,
  author_agent_id uuid REFERENCES ai_agents(id),
  body            jsonb NOT NULL,
  limitations     text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE creative_briefs ADD CONSTRAINT creative_briefs_report_fk FOREIGN KEY (source_report_id) REFERENCES intelligence_reports(id);

-- ---------------------------------------------------------------------------
-- Tasks and workflow
-- ---------------------------------------------------------------------------
CREATE SEQUENCE task_code_seq START 1;

CREATE TABLE tasks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_code          text NOT NULL UNIQUE DEFAULT ('TASK-' || lpad(nextval('task_code_seq')::text, 6, '0')),
  title              text NOT NULL,
  instructions       text NOT NULL,
  status             task_status NOT NULL DEFAULT 'research',
  priority           priority_level NOT NULL DEFAULT 'p2',
  master_content_id  uuid REFERENCES master_contents(id),
  brief_id           uuid REFERENCES creative_briefs(id),
  owner_user_id      uuid REFERENCES app_users(id),
  owner_member_id    uuid REFERENCES team_members(id),
  owner_agent_id     uuid REFERENCES ai_agents(id),
  deadline_at        timestamptz,
  revision_round     integer NOT NULL DEFAULT 0 CHECK (revision_round >= 0),
  max_revision_rounds integer NOT NULL DEFAULT 3 CHECK (max_revision_rounds >= 0),
  approval_id        uuid REFERENCES approvals(id),
  blocked_reason     text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz,
  CHECK (num_nonnulls(owner_user_id, owner_member_id, owner_agent_id) <= 1),
  CHECK (status <> 'blocked' OR blocked_reason IS NOT NULL)
);
CREATE TRIGGER tasks_touch BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX tasks_status_priority_idx ON tasks (status, priority, deadline_at);
CREATE INDEX tasks_agent_idx ON tasks (owner_agent_id) WHERE owner_agent_id IS NOT NULL;
CREATE INDEX tasks_member_idx ON tasks (owner_member_id) WHERE owner_member_id IS NOT NULL;

CREATE TABLE task_dependencies (
  task_id        uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_id  uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on_id),
  CHECK (task_id <> depends_on_id)
);

CREATE TABLE task_transitions (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id      uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_status  task_status,
  to_status    task_status NOT NULL,
  actor_user_id  uuid REFERENCES app_users(id),
  actor_agent_id uuid REFERENCES ai_agents(id),
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_transitions_task_idx ON task_transitions (task_id, created_at);

-- Revision-loop limiter: moving a task back to revision_required increments revision_round and
-- refuses once max_revision_rounds is reached (escalate to Hakim instead).
CREATE OR REPLACE FUNCTION tasks_revision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'revision_required' AND OLD.status IS DISTINCT FROM 'revision_required' THEN
    IF OLD.revision_round >= OLD.max_revision_rounds THEN
      RAISE EXCEPTION 'revision limit (%) reached for task %; escalate to owner', OLD.max_revision_rounds, OLD.task_code
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.revision_round := OLD.revision_round + 1;
  END IF;
  IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed' THEN
    NEW.completed_at := now();
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO task_transitions (task_id, from_status, to_status) VALUES (NEW.id, OLD.status, NEW.status);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tasks_revision_guard BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION tasks_revision_guard();

CREATE TABLE agent_messages (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id         uuid REFERENCES tasks(id) ON DELETE CASCADE,
  from_agent_id   uuid REFERENCES ai_agents(id),
  from_user_id    uuid REFERENCES app_users(id),
  to_agent_id     uuid REFERENCES ai_agents(id),
  to_user_id      uuid REFERENCES app_users(id),
  message_type    text NOT NULL CHECK (message_type IN ('report','brief','draft','review','revision_request','approval_request','escalation','note')),
  payload         jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(from_agent_id, from_user_id) = 1)
);
CREATE INDEX agent_messages_task_idx ON agent_messages (task_id, created_at);

CREATE TABLE agent_runs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id          uuid NOT NULL REFERENCES ai_agents(id),
  agent_version_id  uuid NOT NULL REFERENCES ai_agent_versions(id),
  task_id           uuid REFERENCES tasks(id),
  status            agent_run_status NOT NULL DEFAULT 'queued',
  model             text NOT NULL,
  input_tokens      integer NOT NULL DEFAULT 0,
  output_tokens     integer NOT NULL DEFAULT 0,
  cost_usd          numeric(12,6) NOT NULL DEFAULT 0,
  error             text,
  started_at        timestamptz,
  finished_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_runs_agent_day_idx ON agent_runs (agent_id, created_at);

-- ---------------------------------------------------------------------------
-- Editor workspace deliverables
-- ---------------------------------------------------------------------------
CREATE TABLE editor_submissions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id         uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  member_id       uuid NOT NULL REFERENCES team_members(id),
  asset_id        uuid NOT NULL REFERENCES creative_assets(id),
  submission_type asset_kind NOT NULL,
  feedback        text,
  submitted_at    timestamptz NOT NULL DEFAULT now(),
  reviewed_at     timestamptz
);

-- ---------------------------------------------------------------------------
-- Publishing (separate from AI agents). Every job must carry an owner approval of its exact hash.
-- ---------------------------------------------------------------------------
CREATE TABLE publish_jobs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id    uuid NOT NULL REFERENCES master_contents(id),
  trial_variation_id   uuid REFERENCES trial_variations(id),
  social_account_id    uuid NOT NULL REFERENCES social_accounts(id),
  asset_id             uuid NOT NULL REFERENCES creative_assets(id),
  caption              text NOT NULL,
  thumbnail_asset_id   uuid REFERENCES creative_assets(id),
  platform_options     jsonb NOT NULL DEFAULT '{}'::jsonb,   -- e.g. {"trial_params":{"graduation_strategy":"MANUAL"}}
  scheduled_for        timestamptz NOT NULL,
  job_hash             text NOT NULL,                        -- sha256(asset sha + caption + account + schedule + options)
  idempotency_key      text NOT NULL UNIQUE,
  approval_id          uuid REFERENCES approvals(id),
  status               publish_job_status NOT NULL DEFAULT 'draft',
  attempts             integer NOT NULL DEFAULT 0,
  max_attempts         integer NOT NULL DEFAULT 3,
  platform_container_id text,
  publication_id       uuid REFERENCES publications(id),
  last_error           text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER publish_jobs_touch BEFORE UPDATE ON publish_jobs FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE INDEX publish_jobs_due_idx ON publish_jobs (scheduled_for) WHERE status IN ('approved','queued');

CREATE OR REPLACE FUNCTION publish_jobs_approval_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ok boolean;
BEGIN
  IF NEW.status IN ('approved','queued','uploading','processing','verifying','published')
     AND (TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status OR NEW.job_hash IS DISTINCT FROM OLD.job_hash
          OR NEW.caption IS DISTINCT FROM OLD.caption OR NEW.scheduled_for IS DISTINCT FROM OLD.scheduled_for
          OR NEW.asset_id IS DISTINCT FROM OLD.asset_id OR NEW.social_account_id IS DISTINCT FROM OLD.social_account_id) THEN
    SELECT EXISTS (
      SELECT 1 FROM approvals a JOIN app_users u ON u.id = a.approver_id
      WHERE a.id = NEW.approval_id AND a.subject_type = 'publish_job' AND a.subject_id = NEW.id
        AND a.subject_hash = NEW.job_hash AND a.decision = 'approved' AND u.role = 'owner'
        AND NOT EXISTS (SELECT 1 FROM approvals r WHERE r.subject_type = 'publish_job' AND r.subject_id = NEW.id
                          AND r.decision = 'revoked' AND r.decided_at > a.decided_at)
    ) INTO ok;
    IF NOT ok THEN
      RAISE EXCEPTION 'publish job % lacks owner approval for its exact version/caption/account/schedule', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.status IN ('queued','uploading') AND (SELECT value = 'true'::jsonb FROM app_settings WHERE key = 'publishing_paused') THEN
    RAISE EXCEPTION 'publishing is paused (emergency stop)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER publish_jobs_approval_guard BEFORE INSERT OR UPDATE ON publish_jobs
  FOR EACH ROW EXECUTE FUNCTION publish_jobs_approval_guard();

CREATE TABLE publish_attempts (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  publish_job_id  uuid NOT NULL REFERENCES publish_jobs(id) ON DELETE CASCADE,
  attempt_no      integer NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  outcome         text CHECK (outcome IN ('success','failed','uncertain','already_published')),
  request_summary jsonb,
  response_summary jsonb,
  UNIQUE (publish_job_id, attempt_no)
);

-- ---------------------------------------------------------------------------
-- Competitors, leads, revenue
-- ---------------------------------------------------------------------------
CREATE TABLE competitors (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL,
  social_account_id uuid UNIQUE REFERENCES social_accounts(id),
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE leads (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_channel         text NOT NULL,           -- 'ig_dm', 'link_in_bio', 'yt_description', 'form'
  attributed_publication_id uuid REFERENCES publications(id),
  attributed_master_id   uuid REFERENCES master_contents(id),
  attribution_method     text,                    -- 'utm', 'promo_code', 'self_reported', 'dm_thread'
  contact_ref            text,                    -- pointer to CRM; avoid storing PII here
  status                 text NOT NULL DEFAULT 'new',
  created_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE revenue_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id         uuid REFERENCES leads(id),
  amount_cents    bigint NOT NULL,
  currency        char(3) NOT NULL DEFAULT 'USD',
  occurred_at     timestamptz NOT NULL,
  source          text NOT NULL,
  external_ref    text,
  UNIQUE (source, external_ref)
);

-- ---------------------------------------------------------------------------
-- Ops: alerts, reports, quota ledger, logs, data quality
-- ---------------------------------------------------------------------------
CREATE TABLE alert_rules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL UNIQUE,
  kind          text NOT NULL,
  config        jsonb NOT NULL,
  severity      alert_severity NOT NULL DEFAULT 'notice',
  cooldown      interval NOT NULL DEFAULT '6 hours',
  is_enabled    boolean NOT NULL DEFAULT true
);

CREATE TABLE alerts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id       uuid REFERENCES alert_rules(id),
  severity      alert_severity NOT NULL,
  title         text NOT NULL,
  body          jsonb NOT NULL DEFAULT '{}'::jsonb,
  subject_type  text,
  subject_id    uuid,
  dedupe_key    text NOT NULL,
  fired_at      timestamptz NOT NULL DEFAULT now(),
  acknowledged_by uuid REFERENCES app_users(id),
  acknowledged_at timestamptz
);
CREATE INDEX alerts_dedupe_idx ON alerts (dedupe_key, fired_at DESC);

CREATE TABLE scheduled_reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL,
  cron          text NOT NULL,
  timezone      text NOT NULL DEFAULT 'America/New_York',
  delivery      jsonb NOT NULL DEFAULT '{"dashboard":true}'::jsonb,
  is_enabled    boolean NOT NULL DEFAULT false
);

CREATE TABLE api_quota_ledger (
  provider      integration_provider NOT NULL,
  window_start  timestamptz NOT NULL,
  window_kind   text NOT NULL CHECK (window_kind IN ('minute','hour','day')),
  units_used    integer NOT NULL DEFAULT 0,
  units_limit   integer NOT NULL,
  PRIMARY KEY (provider, window_kind, window_start)
);

CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id  uuid REFERENCES app_users(id),
  actor_agent_id uuid REFERENCES ai_agents(id),
  actor_service  text,
  action       text NOT NULL,
  subject_type text,
  subject_id   text,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- never contains secrets
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_subject_idx ON audit_log (subject_type, subject_id, created_at DESC);

CREATE TABLE system_logs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  service     text NOT NULL,
  level       text NOT NULL CHECK (level IN ('debug','info','warn','error','fatal')),
  message     text NOT NULL,
  context     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX system_logs_time_brin ON system_logs USING brin (created_at);

CREATE TABLE data_quality_issues (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL,       -- 'counter_decreased', 'gap', 'stale', 'unmatched_publication', 'import_conflict'
  severity      alert_severity NOT NULL DEFAULT 'notice',
  publication_id uuid REFERENCES publications(id),
  observation_id bigint REFERENCES metric_observations(id),
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  detected_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  resolution    text
);
CREATE INDEX data_quality_open_idx ON data_quality_issues (detected_at DESC) WHERE resolved_at IS NULL;

-- Authorized purge (retention policy or deletion request). Always audited.
CREATE OR REPLACE FUNCTION purge_observations(p_publication uuid, p_reason text, p_actor uuid)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) = 0 THEN
    RAISE EXCEPTION 'purge requires a reason';
  END IF;
  PERFORM set_config('saif.allow_purge', 'on', true);
  DELETE FROM data_quality_issues WHERE observation_id IN (SELECT id FROM metric_observations WHERE publication_id = p_publication);
  DELETE FROM metric_observations WHERE publication_id = p_publication;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('saif.allow_purge', 'off', true);
  INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail)
  VALUES (p_actor, 'purge_observations', 'publication', p_publication::text, jsonb_build_object('reason', p_reason, 'rows', n));
  RETURN n;
END $$;

CREATE TABLE schema_migrations (
  version     text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);
