-- The daily production cycle (directive section 9), authorized by Hakim on 2026-12-17: one row per New York day, recording
-- the settings it ran with, the data check, each agent task it queued and what came out. It never publishes; the tasks it
-- queues go through the normal agent queue (approved versions, budgets, caps, timeouts).

CREATE TABLE daily_cycles (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cycle_date         date NOT NULL,                       -- New York calendar day
  status             text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'partial', 'failed', 'cancelled')),
  trigger            text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  settings           jsonb NOT NULL,
  freshness          jsonb NOT NULL DEFAULT '{}',
  research_task_id   uuid REFERENCES agent_tasks(id),
  plan_task_id       uuid REFERENCES agent_tasks(id),
  brief_task_ids     uuid[] NOT NULL DEFAULT '{}',
  content_codes      text[] NOT NULL DEFAULT '{}',
  script_task_codes  text[] NOT NULL DEFAULT '{}',
  log                jsonb NOT NULL DEFAULT '[]',
  error              text,
  created_by         uuid NOT NULL REFERENCES app_users(id),
  started_at         timestamptz NOT NULL DEFAULT now(),
  step_started_at    timestamptz NOT NULL DEFAULT now(),        -- when the step it waits on was queued (for its time limit)
  finished_at        timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'running') = (finished_at IS NULL))
);
-- One cycle per day; a stopped (cancelled) one can be started again.
CREATE UNIQUE INDEX daily_cycles_day_idx ON daily_cycles (cycle_date) WHERE status <> 'cancelled';
CREATE INDEX daily_cycles_running_idx ON daily_cycles (started_at) WHERE status = 'running';
