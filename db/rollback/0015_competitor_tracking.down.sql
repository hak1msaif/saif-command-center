-- Rollback for 0015_competitor_tracking.sql (removes competitor tracking data).
DROP TABLE IF EXISTS competitor_post_observations;
DROP TABLE IF EXISTS competitor_posts;
DROP TABLE IF EXISTS competitor_snapshots;
DROP TABLE IF EXISTS competitor_profiles;
DROP FUNCTION IF EXISTS competitor_observations_guard();
