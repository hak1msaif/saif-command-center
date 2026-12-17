-- Rollback of 0019_raw_retention. Files already deleted from the bucket can't come back; this only drops the record columns.
DROP INDEX IF EXISTS creative_assets_raw_live_idx;
ALTER TABLE creative_assets DROP COLUMN IF EXISTS purge_reason, DROP COLUMN IF EXISTS purged_at;
DELETE FROM schema_migrations WHERE version = '0019_raw_retention';
