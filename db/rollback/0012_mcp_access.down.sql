-- Rollback for 0012_mcp_access. Run manually (psql -v ON_ERROR_STOP=1 -1 -f ...) after a backup.
-- Disconnects every AI chat and drops pending chat drafts. Audit log rows are kept.
DROP TABLE IF EXISTS mcp_proposals;
DROP TABLE IF EXISTS mcp_tokens;
DROP TABLE IF EXISTS mcp_auth_codes;
DROP TABLE IF EXISTS mcp_grants;
DROP TABLE IF EXISTS mcp_clients;
DELETE FROM schema_migrations WHERE version = '0012_mcp_access';
