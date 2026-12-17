-- Rollback of 0020_reel_classification: puts is_trial_reel back to what it was before the migration for rows that
-- existed then (legacy_is_trial_reel), keeps owner classifications made since as is_trial_reel, then drops the new
-- columns, the event log and the type. Take a backup first: the event log is lost.
DROP TRIGGER IF EXISTS publications_reel_class ON publications;
DROP FUNCTION IF EXISTS publications_reel_class_sync();
UPDATE publications SET is_trial_reel = CASE
  WHEN reel_class_source = 'owner' AND reel_class IS NOT NULL THEN reel_class IN ('trial', 'graduated_trial')
  ELSE coalesce(legacy_is_trial_reel, is_trial_reel) END;
DROP TABLE IF EXISTS publication_class_events;
DROP FUNCTION IF EXISTS publication_class_events_immutable();
DROP INDEX IF EXISTS publications_reel_class_idx;
ALTER TABLE publications
  DROP CONSTRAINT IF EXISTS publications_reel_class_source_chk,
  DROP COLUMN IF EXISTS reel_class, DROP COLUMN IF EXISTS reel_class_source, DROP COLUMN IF EXISTS reel_class_locked,
  DROP COLUMN IF EXISTS reel_class_set_by, DROP COLUMN IF EXISTS reel_class_set_at, DROP COLUMN IF EXISTS reel_class_note,
  DROP COLUMN IF EXISTS shared_to_feed, DROP COLUMN IF EXISTS shared_to_feed_seen_at, DROP COLUMN IF EXISTS shared_to_feed_changed_at,
  DROP COLUMN IF EXISTS legacy_is_trial_reel;
DROP TYPE IF EXISTS reel_class;
DELETE FROM schema_migrations WHERE version = '0020_reel_classification';
