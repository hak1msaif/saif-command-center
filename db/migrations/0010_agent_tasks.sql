-- 0010: Agent task queue (directive section 18). New tables only, plus the four agent rows.
-- An agent runs only when it is enabled AND its active version (instructions + model + budget) was approved by the owner
-- for its exact hash (guard from 0001). Tasks carry versioned input/output, retries, budgets, timeouts and a depth limit
-- so agents can't start unbounded chains. Rollback: db/rollback/0010_agent_tasks.down.sql.

INSERT INTO ai_agents (slug, display_name, role, provider, is_enabled) VALUES
  ('creative_director', 'Chief Creative Director', 'Strategy, creative direction, analytics interpretation, experiments, assignments', 'openai', false),
  ('editorial_director', 'Editorial Director', 'Scripts, storytelling, hooks, captions, titles, creative variations', 'anthropic', false),
  ('intelligence_director', 'Chief Intelligence Officer', 'Authorized market, competitor, trend and audience research', 'xai', false),
  ('publishing_agent', 'Publishing Agent', 'Distributes explicitly approved content through authorized integrations', 'internal', false)
ON CONFLICT (slug) DO NOTHING;

CREATE TYPE agent_task_state AS ENUM ('pending', 'ready', 'running', 'completed', 'failed', 'blocked', 'awaiting_approval', 'cancelled');

CREATE SEQUENCE agent_task_seq START 1;
CREATE TABLE agent_tasks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_code          text NOT NULL UNIQUE DEFAULT ('AT-' || to_char(now() AT TIME ZONE 'UTC', 'YYYY') || '-' || lpad(nextval('agent_task_seq')::text, 6, '0')),
  agent_id           uuid NOT NULL REFERENCES ai_agents(id),
  kind               text NOT NULL CHECK (kind ~ '^[a-z_]{3,40}$'),
  title              text NOT NULL,
  status             agent_task_state NOT NULL DEFAULT 'pending',
  priority           priority_level NOT NULL DEFAULT 'p2',
  master_content_id  uuid REFERENCES master_contents(id),
  input              jsonb NOT NULL,
  input_sha256       text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  output             jsonb,
  output_sha256      text CHECK (output_sha256 IS NULL OR output_sha256 ~ '^[0-9a-f]{64}$'),
  output_version     integer NOT NULL DEFAULT 0,
  requires_approval  boolean NOT NULL DEFAULT true,
  parent_task_id     uuid REFERENCES agent_tasks(id),
  depth              integer NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 2),   -- no chains deeper than 2 hand-offs
  attempts           integer NOT NULL DEFAULT 0,
  max_attempts       integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),
  timeout_seconds    integer NOT NULL DEFAULT 120 CHECK (timeout_seconds BETWEEN 10 AND 600),
  next_attempt_at    timestamptz NOT NULL DEFAULT now(),
  lease_until        timestamptz,
  last_error         text,
  blocked_reason     text,
  status_note        text,                                                      -- why the last status change happened
  deadline_at        timestamptz,
  input_tokens       integer NOT NULL DEFAULT 0,
  output_tokens      integer NOT NULL DEFAULT 0,
  cost_usd           numeric(12,6) NOT NULL DEFAULT 0,
  created_by_user    uuid REFERENCES app_users(id),
  created_by_agent   uuid REFERENCES ai_agents(id),
  decided_by         uuid REFERENCES app_users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  started_at         timestamptz,
  finished_at        timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(created_by_user, created_by_agent) = 1),
  CHECK (status <> 'blocked' OR blocked_reason IS NOT NULL),
  CHECK (created_by_agent IS NULL OR parent_task_id IS NOT NULL)
);
CREATE INDEX agent_tasks_queue_idx ON agent_tasks (status, priority, next_attempt_at) WHERE status IN ('pending', 'ready', 'running');
CREATE INDEX agent_tasks_content_idx ON agent_tasks (master_content_id, created_at DESC) WHERE master_content_id IS NOT NULL;
CREATE TRIGGER agent_tasks_touch BEFORE UPDATE ON agent_tasks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE agent_task_dependencies (
  task_id        uuid NOT NULL REFERENCES agent_tasks(id),
  depends_on_id  uuid NOT NULL REFERENCES agent_tasks(id),
  PRIMARY KEY (task_id, depends_on_id),
  CHECK (task_id <> depends_on_id)
);

-- Every state change, append-only, with who made it.
CREATE TABLE agent_task_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id      uuid NOT NULL REFERENCES agent_tasks(id),
  from_status  agent_task_state,
  to_status    agent_task_state NOT NULL,
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_task_events_task_idx ON agent_task_events (task_id, id);
CREATE OR REPLACE FUNCTION agent_task_events_log() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- An agent-created task inherits depth from its parent; agents can't create tasks deeper than the limit.
  IF TG_OP = 'INSERT' AND NEW.parent_task_id IS NOT NULL THEN
    NEW.depth := (SELECT depth + 1 FROM agent_tasks WHERE id = NEW.parent_task_id);
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.input IS DISTINCT FROM OLD.input THEN
    RAISE EXCEPTION 'a task''s input is fixed; create a new task' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('completed', 'cancelled') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'task % is closed', OLD.task_code USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_tasks_guard BEFORE INSERT OR UPDATE ON agent_tasks FOR EACH ROW EXECUTE FUNCTION agent_task_events_log();
CREATE OR REPLACE FUNCTION agent_task_events_after() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO agent_task_events (task_id, from_status, to_status, note)
    VALUES (NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
            CASE WHEN NEW.status = 'blocked' THEN NEW.blocked_reason WHEN NEW.status = 'failed' THEN NEW.last_error ELSE NEW.status_note END);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER agent_tasks_events AFTER INSERT OR UPDATE ON agent_tasks FOR EACH ROW EXECUTE FUNCTION agent_task_events_after();
CREATE OR REPLACE FUNCTION agent_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER agent_task_events_append_only BEFORE UPDATE OR DELETE ON agent_task_events FOR EACH ROW EXECUTE FUNCTION agent_append_only();

-- Model calls: one row per attempt with tokens and cost (usage reporting and budgets).
ALTER TABLE agent_runs ADD COLUMN agent_task_id uuid REFERENCES agent_tasks(id);
CREATE INDEX agent_runs_spend_idx ON agent_runs (agent_id, created_at);
