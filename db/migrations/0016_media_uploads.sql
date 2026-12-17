-- Footage uploads to the private DigitalOcean Spaces bucket (directive section 12; storage proposal approved 2026-12-17).
-- Phones and laptops send files straight to the bucket in parts, using one short-lived presigned link per part; the key never
-- leaves the server. A finished upload becomes a raw_footage creative_assets row linked to its take. The SHA-256 the browser
-- reports is only a claim until the worker reads the stored file back and gets the same hash; a mismatch unlinks the take.

CREATE TABLE media_uploads (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_content_id  uuid NOT NULL REFERENCES master_contents(id) ON DELETE CASCADE,
  take_id            uuid NOT NULL REFERENCES takes(id) ON DELETE CASCADE,
  object_key         text NOT NULL UNIQUE,              -- full key in the bucket, prefix included
  s3_upload_id       text NOT NULL,
  file_name          text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  file_modified_ms   bigint,                            -- the file's own last-modified time, to resume the same file
  mime_type          text NOT NULL,
  bytes              bigint NOT NULL CHECK (bytes > 0 AND bytes <= 53687091200),  -- 50 GiB
  part_size          bigint NOT NULL CHECK (part_size >= 5242880),
  part_count         integer NOT NULL CHECK (part_count BETWEEN 1 AND 10000),
  status             text NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'completed', 'aborted')),
  sha256_claimed     text CHECK (sha256_claimed IS NULL OR sha256_claimed ~ '^[0-9a-f]{64}$'),
  asset_id           uuid REFERENCES creative_assets(id),
  verify_status      text NOT NULL DEFAULT 'pending' CHECK (verify_status IN ('pending', 'verified', 'mismatch', 'missing')),
  verify_attempts    integer NOT NULL DEFAULT 0,
  verify_error       text,
  verified_at        timestamptz,
  created_by         uuid REFERENCES app_users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz,
  aborted_at         timestamptz,
  CHECK (status <> 'completed' OR (asset_id IS NOT NULL AND completed_at IS NOT NULL AND sha256_claimed IS NOT NULL))
);
CREATE INDEX media_uploads_take_idx ON media_uploads (take_id, created_at DESC);
CREATE INDEX media_uploads_open_idx ON media_uploads (created_at) WHERE status = 'uploading';
CREATE INDEX media_uploads_verify_idx ON media_uploads (completed_at) WHERE status = 'completed' AND verify_status = 'pending';

-- Every presigned link handed out (one row per link): who, which file, which part, which action, until when.
CREATE TABLE storage_link_grants (
  id           bigserial PRIMARY KEY,
  user_id      uuid REFERENCES app_users(id),
  upload_id    uuid REFERENCES media_uploads(id) ON DELETE CASCADE,
  asset_id     uuid REFERENCES creative_assets(id) ON DELETE CASCADE,
  action       text NOT NULL CHECK (action IN ('upload_part', 'download')),
  object_key   text NOT NULL,
  part_number  integer,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX storage_link_grants_upload_idx ON storage_link_grants (upload_id, created_at);
CREATE INDEX storage_link_grants_user_idx ON storage_link_grants (user_id, created_at DESC);
