-- Structured creative assignments (directive section 8): a connected AI chat may propose a full creative brief.
-- Only widens the allowed proposal kinds; no data changes. Rollback: db/rollback/0014_creative_assignments.down.sql.
ALTER TABLE mcp_proposals DROP CONSTRAINT IF EXISTS mcp_proposals_kind_check;
ALTER TABLE mcp_proposals ADD CONSTRAINT mcp_proposals_kind_check CHECK (kind IN ('war_room_message', 'script_draft', 'creative_assignment'));
