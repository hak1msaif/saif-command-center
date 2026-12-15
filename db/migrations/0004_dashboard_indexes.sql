-- Migration 0004: indexes for dashboard reads.
--  * "Latest non-superseded value" checks (NOT EXISTS ... WHERE c.supersedes_id = o.id) need an index on
--    supersedes_id; corrections are rare, so a partial index stays tiny.
--  * Worker log lookups by job (latest run, "sync requested" rows from the dashboard).
CREATE INDEX IF NOT EXISTS metric_observations_supersedes_idx
  ON metric_observations (supersedes_id) WHERE supersedes_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS system_logs_job_idx
  ON system_logs ((context->>'job'), created_at DESC) WHERE context ? 'job';
