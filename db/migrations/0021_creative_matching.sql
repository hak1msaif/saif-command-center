-- Migration 0021: cross-platform creative matching (correction directive, item 2).
--
-- One master creative (master_contents) per real video; every platform publication keeps its own id, timestamp,
-- metrics, classification, URL and thumbnail and points at the master. Historical posts are matched from several
-- signals (thumbnail fingerprint, duration, caption, timing); nothing is linked until the owner confirms a candidate.
-- Matching is independent of the Instagram Reel classification.

ALTER TABLE master_contents
  ADD COLUMN origin text NOT NULL DEFAULT 'production' CHECK (origin IN ('production', 'historical_match', 'experiment'));
-- Trial Lab experiments made before this migration created their own masters.
UPDATE master_contents m SET origin = 'experiment'
 WHERE m.lifecycle_state IS NULL AND EXISTS (SELECT 1 FROM trial_experiments e WHERE e.master_content_id = m.id);

ALTER TABLE publications
  ADD COLUMN thumb_dhash      text CHECK (thumb_dhash IS NULL OR thumb_dhash ~ '^[0-9a-f]{16}$'),  -- 64-bit difference hash of the cached thumbnail
  ADD COLUMN thumb_dhash_at   timestamptz,
  ADD COLUMN video_url        text,          -- latest playable file URL the platform gave us (Instagram media_url; expires). Server-side only.
  ADD COLUMN video_url_seen_at timestamptz,
  ADD COLUMN duration_source  text,          -- platform | probe (read from the file header)
  ADD COLUMN variant_of       uuid REFERENCES publications(id);   -- a Trial Reel variant / re-upload of another publication of the same creative

CREATE TABLE creative_match_candidates (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pub_a           uuid NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
  pub_b           uuid NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
  relation        text NOT NULL CHECK (relation IN ('cross_post', 'variant')),   -- different platforms / same platform
  score           numeric(4,3) NOT NULL CHECK (score >= 0 AND score <= 1),
  confidence      text NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  signals         jsonb NOT NULL,          -- each signal's value and whether it was available
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected', 'superseded')),
  decided_by      uuid REFERENCES app_users(id),
  decided_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (pub_a < pub_b),
  UNIQUE (pub_a, pub_b)
);
CREATE INDEX creative_match_candidates_pending_idx ON creative_match_candidates (score DESC) WHERE status = 'pending';
CREATE TRIGGER creative_match_candidates_touch BEFORE UPDATE ON creative_match_candidates FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
