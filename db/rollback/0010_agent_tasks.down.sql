-- Rollback for 0010_agent_tasks. Run manually (psql -v ON_ERROR_STOP=1 -1 -f ...) after a backup. Drops the task queue.
DROP INDEX IF EXISTS agent_runs_spend_idx;
ALTER TABLE agent_runs DROP COLUMN IF EXISTS agent_task_id;
DROP TABLE IF EXISTS agent_task_events, agent_task_dependencies, agent_tasks;
DROP FUNCTION IF EXISTS agent_task_events_log(), agent_task_events_after(), agent_append_only();
DROP SEQUENCE IF EXISTS agent_task_seq;
DROP TYPE IF EXISTS agent_task_state;
DELETE FROM ai_agents a WHERE a.slug IN ('creative_director', 'editorial_director', 'intelligence_director', 'publishing_agent')
  AND NOT EXISTS (SELECT 1 FROM ai_agent_versions v WHERE v.agent_id = a.id);
DELETE FROM schema_migrations WHERE version = '0010_agent_tasks';
