-- Rollback for 0011_agent_messages. Run manually (psql -v ON_ERROR_STOP=1 -1 -f ...) after a backup.
-- Removes War Room conversations (thread messages are deleted; agent_messages rows from before 0011 are kept).
DROP TRIGGER IF EXISTS agent_messages_append_only ON agent_messages;
DELETE FROM agent_messages WHERE thread_id IS NOT NULL OR agent_task_id IS NOT NULL;
ALTER TABLE agent_messages DROP CONSTRAINT IF EXISTS agent_messages_audience_check;
ALTER TABLE agent_messages DROP CONSTRAINT IF EXISTS agent_messages_message_type_check;
ALTER TABLE agent_messages ADD CONSTRAINT agent_messages_message_type_check CHECK (message_type IN
  ('report','brief','draft','review','revision_request','approval_request','escalation','note'));
DROP INDEX IF EXISTS agent_messages_thread_idx;
ALTER TABLE agent_messages DROP COLUMN IF EXISTS to_all, DROP COLUMN IF EXISTS agent_task_id, DROP COLUMN IF EXISTS thread_id;
DROP INDEX IF EXISTS agent_tasks_thread_idx;
ALTER TABLE agent_tasks DROP COLUMN IF EXISTS thread_id;
DROP TABLE IF EXISTS agent_threads;
DELETE FROM schema_migrations WHERE version = '0011_agent_messages';
