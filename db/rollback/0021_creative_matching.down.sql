-- Rollback of 0021_creative_matching. Publications linked to historical masters by owner-confirmed matches are
-- unlinked first, then those masters are deleted; production masters are untouched. Take a backup first.
UPDATE publications SET master_content_id = NULL, match_method = NULL, match_confidence = NULL
WHERE master_content_id IN (SELECT id FROM master_contents WHERE origin = 'historical_match');
DELETE FROM master_contents m WHERE m.origin = 'historical_match'
  AND NOT EXISTS (SELECT 1 FROM trial_experiments e WHERE e.master_content_id = m.id);
DROP TABLE IF EXISTS creative_match_candidates;
ALTER TABLE publications
  DROP COLUMN IF EXISTS variant_of, DROP COLUMN IF EXISTS duration_source, DROP COLUMN IF EXISTS video_url_seen_at,
  DROP COLUMN IF EXISTS video_url, DROP COLUMN IF EXISTS thumb_dhash_at, DROP COLUMN IF EXISTS thumb_dhash;
ALTER TABLE master_contents DROP COLUMN IF EXISTS origin;
DELETE FROM schema_migrations WHERE version = '0021_creative_matching';
