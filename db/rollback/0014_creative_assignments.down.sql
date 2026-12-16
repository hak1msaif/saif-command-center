-- Rollback for 0014_creative_assignments. Run manually (psql -v ON_ERROR_STOP=1 -1 -f ...) after a backup.
-- Fails, on purpose, while any creative_assignment proposal exists; reject or keep them before rolling back.
ALTER TABLE mcp_proposals DROP CONSTRAINT IF EXISTS mcp_proposals_kind_check;
ALTER TABLE mcp_proposals ADD CONSTRAINT mcp_proposals_kind_check CHECK (kind IN ('war_room_message', 'script_draft'));
