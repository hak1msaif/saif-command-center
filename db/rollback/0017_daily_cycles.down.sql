-- Rollback for 0017_daily_cycles.sql. Agent tasks and content items the cycles created stay.
DROP TABLE IF EXISTS daily_cycles;
DELETE FROM schema_migrations WHERE version = '0017_daily_cycles';
