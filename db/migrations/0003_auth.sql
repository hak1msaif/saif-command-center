-- Dashboard sign-in: password hashes (scrypt), server-side sessions (only a SHA-256 of the cookie token is stored),
-- and failed-attempt tracking for lockout.
ALTER TABLE app_users ADD COLUMN password_hash text;
ALTER TABLE app_users ADD COLUMN password_changed_at timestamptz;

CREATE TABLE app_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    text NOT NULL UNIQUE,
  user_id       uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  ip            inet,
  user_agent    text
);
CREATE INDEX app_sessions_user_idx ON app_sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE login_attempts (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email       citext NOT NULL,
  ip          inet,
  succeeded   boolean NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_attempts_recent_idx ON login_attempts (email, at DESC);

-- At most one owner account.
CREATE UNIQUE INDEX app_users_single_owner ON app_users ((role)) WHERE role = 'owner';
