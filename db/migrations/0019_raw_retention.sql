-- Raw footage is deleted from the bucket 90 days after its video is first published (owner's choice, Dec 17 2026).
-- The asset row stays as the record of what existed: only the file goes, and purged_at says when.
ALTER TABLE creative_assets
  ADD COLUMN purged_at    timestamptz,
  ADD COLUMN purge_reason text;
CREATE INDEX creative_assets_raw_live_idx ON creative_assets (master_content_id) WHERE kind = 'raw_footage' AND purged_at IS NULL;
