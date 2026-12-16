-- 0011: Conversations in the War Room. Reuses agent_messages from 0001 (unused so far) for structured messages between
-- Hakim and the agents and between agents; adds threads and links messages and tasks to them. Additive only.
-- Rollback: db/rollback/0011_agent_messages.down.sql.

CREATE TABLE agent_threads (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  is_test     boolean NOT NULL DEFAULT false,          -- controlled tests with non-sensitive data
  created_by  uuid REFERENCES app_users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE agent_tasks ADD COLUMN thread_id uuid REFERENCES agent_threads(id);
CREATE INDEX agent_tasks_thread_idx ON agent_tasks (thread_id, created_at) WHERE thread_id IS NOT NULL;

ALTER TABLE agent_messages
  ADD COLUMN thread_id uuid REFERENCES agent_threads(id),
  ADD COLUMN agent_task_id uuid REFERENCES agent_tasks(id),
  ADD COLUMN to_all boolean NOT NULL DEFAULT false;     -- addressed to the whole organization
ALTER TABLE agent_messages DROP CONSTRAINT IF EXISTS agent_messages_message_type_check;
ALTER TABLE agent_messages ADD CONSTRAINT agent_messages_message_type_check CHECK (message_type IN (
  'report','brief','draft','review','revision_request','approval_request','escalation','note','message','assignment','deliverable'));
-- A message has exactly one sender and one audience: an agent, a person, or everyone.
ALTER TABLE agent_messages ADD CONSTRAINT agent_messages_audience_check
  CHECK (num_nonnulls(to_agent_id, to_user_id) + (CASE WHEN to_all THEN 1 ELSE 0 END) = 1) NOT VALID;
CREATE INDEX agent_messages_thread_idx ON agent_messages (thread_id, id) WHERE thread_id IS NOT NULL;
CREATE TRIGGER agent_messages_append_only BEFORE UPDATE OR DELETE ON agent_messages FOR EACH ROW EXECUTE FUNCTION agent_append_only();
