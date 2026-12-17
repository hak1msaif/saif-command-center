-- Migration 0022: notification center and phone alerts (final directive M3).
--
-- Events are written once (dedupe_key); rules in src/notify decide immediate, digest or silent and respect quiet hours.
-- Delivery: the in-app Alerts page plus web push to the owner's phone (free; no SMS service). Preferences, the VAPID
-- key pair and the cost settings live in app_settings ('notification_prefs', 'web_push_vapid', 'cost_settings').

CREATE TABLE notifications (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind         text NOT NULL,
  severity     text NOT NULL CHECK (severity IN ('info', 'warn', 'urgent')),
  delivery     text NOT NULL CHECK (delivery IN ('immediate', 'digest', 'silent')),
  title        text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body         text NOT NULL DEFAULT '' CHECK (length(body) <= 2000),
  link         text CHECK (link IS NULL OR (link ~ '^/' AND link !~ '^//')),
  dedupe_key   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  read_at      timestamptz,
  push_due_at  timestamptz,          -- immediate alerts: when they may go out (after quiet hours unless urgent)
  pushed_at    timestamptz,
  push_result  text,
  digested_at  timestamptz
);
CREATE INDEX notifications_recent_idx ON notifications (created_at DESC);
CREATE INDEX notifications_push_due_idx ON notifications (push_due_at) WHERE pushed_at IS NULL AND push_due_at IS NOT NULL;
CREATE INDEX notifications_digest_idx ON notifications (created_at) WHERE delivery = 'digest' AND digested_at IS NULL;

CREATE TABLE push_subscriptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  endpoint    text NOT NULL UNIQUE CHECK (endpoint ~ '^https://'),
  p256dh      text NOT NULL,
  auth        text NOT NULL,
  label       text CHECK (label IS NULL OR length(label) <= 120),
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_ok_at  timestamptz,
  last_error  text,
  failures    int NOT NULL DEFAULT 0
);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id);
