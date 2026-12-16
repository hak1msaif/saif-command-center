-- Rollback for 0009_brand_knowledge. Run manually (psql -v ON_ERROR_STOP=1 -1 -f ...) after a backup.
-- Keeps every entry's text; drops the review fields. Older-category constraint is removed with the rest.
DROP FUNCTION IF EXISTS agent_brand_knowledge(text);
DROP TRIGGER IF EXISTS brand_memory_guard ON brand_memory_entries;
DROP FUNCTION IF EXISTS brand_memory_guard();
DROP INDEX IF EXISTS brand_memory_current_idx;
ALTER TABLE brand_memory_entries DROP CONSTRAINT IF EXISTS brand_memory_status_check,
  DROP CONSTRAINT IF EXISTS brand_memory_category_check, DROP CONSTRAINT IF EXISTS brand_memory_approved_check;
ALTER TABLE brand_memory_entries ALTER COLUMN visibility SET DEFAULT 'all_agents';
ALTER TABLE brand_memory_entries DROP COLUMN IF EXISTS title, DROP COLUMN IF EXISTS status, DROP COLUMN IF EXISTS source_doc,
  DROP COLUMN IF EXISTS source_ref, DROP COLUMN IF EXISTS approved_at, DROP COLUMN IF EXISTS retired_at, DROP COLUMN IF EXISTS content_sha256;
