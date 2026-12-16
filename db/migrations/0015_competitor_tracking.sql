-- Competitor tracking (directive section 16). Public numbers for accounts Hakim chooses to track, read through official
-- APIs only: Instagram Business Discovery (other professional accounts) and the YouTube Data API (public channels).
-- Kept apart from Hakim's own publications and metric_observations, so no owner dashboard can ever count a competitor's
-- post. Captions and titles are third-party text: data, never instructions.

CREATE TABLE competitor_profiles (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  competitor_id   uuid NOT NULL REFERENCES competitors(id) ON DELETE CASCADE,
  platform        platform NOT NULL CHECK (platform IN ('instagram', 'youtube')),
  handle          text NOT NULL CHECK (handle ~ '^[A-Za-z0-9._-]{1,100}$'),
  platform_account_id text,
  display_name    text,
  is_active       boolean NOT NULL DEFAULT true,
  added_by        uuid REFERENCES app_users(id),
  last_sync_at    timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX competitor_profiles_handle_idx ON competitor_profiles (platform, lower(handle));

CREATE TABLE competitor_snapshots (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  profile_id    uuid NOT NULL REFERENCES competitor_profiles(id) ON DELETE CASCADE,
  observed_at   timestamptz NOT NULL,
  followers     bigint CHECK (followers >= 0),
  media_count   bigint CHECK (media_count >= 0),
  source        data_source NOT NULL,
  UNIQUE (profile_id, observed_at)
);

CREATE TABLE competitor_posts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id        uuid NOT NULL REFERENCES competitor_profiles(id) ON DELETE CASCADE,
  platform_media_id text NOT NULL,
  media_kind        text,
  caption           text,
  permalink         text,
  published_at      timestamptz,
  duration_ms       integer,
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (profile_id, platform_media_id)
);
CREATE INDEX competitor_posts_published_idx ON competitor_posts (profile_id, published_at DESC);

-- A value the platform didn't return stays NULL (hidden likes, no view count): never 0.
CREATE TABLE competitor_post_observations (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  post_id       uuid NOT NULL REFERENCES competitor_posts(id) ON DELETE CASCADE,
  observed_at   timestamptz NOT NULL,
  views         bigint CHECK (views >= 0),
  likes         bigint CHECK (likes >= 0),
  comments      bigint CHECK (comments >= 0),
  source        data_source NOT NULL,
  UNIQUE (post_id, observed_at)
);

-- Observations are append-only, like Hakim's own metrics.
CREATE OR REPLACE FUNCTION competitor_observations_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER competitor_snapshots_append_only BEFORE UPDATE ON competitor_snapshots FOR EACH ROW EXECUTE FUNCTION competitor_observations_guard();
CREATE TRIGGER competitor_post_observations_append_only BEFORE UPDATE ON competitor_post_observations FOR EACH ROW EXECUTE FUNCTION competitor_observations_guard();
