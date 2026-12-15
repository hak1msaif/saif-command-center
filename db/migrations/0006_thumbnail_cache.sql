-- Stored copies of publication thumbnails. Platform CDN links expire (Instagram within days, TikTok covers in 6 h),
-- so the worker keeps one copy per publication in Postgres and the dashboard serves it from here.
-- ~1,500 posts x ~50-150 KB: well under the server's disk; no paid storage.
CREATE TABLE thumbnail_cache (
  publication_id  uuid PRIMARY KEY REFERENCES publications(id) ON DELETE CASCADE,
  source_url      text,                 -- the CDN URL it was fetched from (untrusted, informational)
  content_type    text,                 -- image/jpeg, image/webp, ...
  bytes           bytea,                -- NULL when the last fetch failed
  byte_size       integer,
  sha256          text,
  fetched_at      timestamptz,
  attempts        integer NOT NULL DEFAULT 0,
  last_error      text,
  last_attempt_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX thumbnail_cache_missing_idx ON thumbnail_cache (last_attempt_at) WHERE bytes IS NULL;
