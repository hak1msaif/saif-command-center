-- Rollback of 0022_notifications. Drops alerts and device subscriptions (phones would need to turn alerts on again).
DROP TABLE IF EXISTS push_subscriptions;
DROP TABLE IF EXISTS notifications;
DELETE FROM app_settings WHERE key IN ('notification_prefs', 'web_push_vapid', 'cost_settings');
DELETE FROM schema_migrations WHERE version = '0022_notifications';
