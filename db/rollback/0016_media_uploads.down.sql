-- Rollback for 0016_media_uploads.sql. Files already in the bucket and their creative_assets rows stay; only the upload
-- bookkeeping and the link log go.
DROP TABLE IF EXISTS storage_link_grants;
DROP TABLE IF EXISTS media_uploads;
DELETE FROM schema_migrations WHERE version = '0016_media_uploads';
