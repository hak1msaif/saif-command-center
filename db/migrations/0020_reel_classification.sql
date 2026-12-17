-- Migration 0020: honest Instagram Reel classification (correction directive, Dec 17 2026).
--
-- Instagram's API has no field that says a Reel is (or was) a Trial Reel: a live probe on Dec 17 2026 got
-- "(#100) Tried accessing nonexisting field (trial_params)" on every Reel, and is_shared_to_feed only says whether
-- the Reel also appears in the Feed. The 1,425 labels from Dec 15 came from one blanket rule ("hidden from the
-- profile grid = Trial Reel"), so they are reset to 'unclassified' here. The old value is kept per row.
--
-- reel_class is the only source of truth for Instagram Reels; is_trial_reel is now kept in step by a trigger
-- (true for 'trial' and 'graduated_trial') so older readers keep working. Every change is recorded in
-- publication_class_events (append-only). A locked classification can only change after it is unlocked.

CREATE TYPE reel_class AS ENUM ('original', 'trial', 'graduated_trial', 'unclassified');

ALTER TABLE publications
  ADD COLUMN reel_class            reel_class,          -- NULL for anything that isn't an Instagram Reel
  ADD COLUMN reel_class_source     text,                -- none | owner | publish_job
  ADD COLUMN reel_class_locked     boolean NOT NULL DEFAULT false,
  ADD COLUMN reel_class_set_by     uuid REFERENCES app_users(id),
  ADD COLUMN reel_class_set_at     timestamptz,
  ADD COLUMN reel_class_note       text,
  ADD COLUMN shared_to_feed        boolean,             -- Instagram is_shared_to_feed, as last reported by the API
  ADD COLUMN shared_to_feed_seen_at timestamptz,
  ADD COLUMN shared_to_feed_changed_at timestamptz,     -- set when the API's value flips (e.g. a trial later shared to everyone)
  ADD COLUMN legacy_is_trial_reel  boolean,             -- is_trial_reel before this migration, kept for the reconciliation report
  ADD CONSTRAINT publications_reel_class_source_chk CHECK (reel_class_source IS NULL OR reel_class_source IN ('none', 'owner', 'publish_job'));

CREATE TABLE publication_class_events (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  publication_id  uuid NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
  from_class      reel_class,
  to_class        reel_class,
  from_locked     boolean,
  to_locked       boolean,
  source          text NOT NULL,          -- owner | publish_job | migration_0020
  actor_user_id   uuid REFERENCES app_users(id),
  batch_id        uuid,
  note            text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX publication_class_events_pub_idx ON publication_class_events (publication_id, created_at DESC);
CREATE INDEX publication_class_events_batch_idx ON publication_class_events (batch_id) WHERE batch_id IS NOT NULL;

CREATE FUNCTION publication_class_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'publication_class_events is append-only';
END $$;
CREATE TRIGGER publication_class_events_no_update BEFORE UPDATE OR DELETE ON publication_class_events
  FOR EACH ROW EXECUTE FUNCTION publication_class_events_immutable();

-- Keep reel_class and is_trial_reel consistent, and protect locked classifications.
CREATE FUNCTION publications_reel_class_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.platform = 'instagram' AND NEW.media_kind = 'reel' THEN
    IF TG_OP = 'INSERT' AND NEW.reel_class IS NULL THEN
      NEW.reel_class := 'unclassified';
      NEW.reel_class_source := 'none';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.reel_class_locked AND NEW.reel_class_locked
       AND NEW.reel_class IS DISTINCT FROM OLD.reel_class THEN
      RAISE EXCEPTION 'reel classification is locked; unlock it first';
    END IF;
    IF NEW.reel_class IS NULL THEN NEW.reel_class := 'unclassified'; END IF;
    NEW.reel_class_source := coalesce(NEW.reel_class_source, 'none');
    NEW.is_trial_reel := NEW.reel_class IN ('trial', 'graduated_trial');
  ELSE
    NEW.reel_class := NULL;
    NEW.reel_class_source := NULL;
    NEW.reel_class_locked := false;
    NEW.is_trial_reel := false;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.shared_to_feed IS DISTINCT FROM OLD.shared_to_feed AND OLD.shared_to_feed IS NOT NULL AND NEW.shared_to_feed IS NOT NULL THEN
    NEW.shared_to_feed_changed_at := now();
  END IF;
  RETURN NEW;
END $$;

-- Backfill before the trigger exists, so the reset is explicit and recorded.
UPDATE publications SET legacy_is_trial_reel = is_trial_reel;

-- Posts we published ourselves: we know what was sent.
UPDATE publications SET reel_class = CASE WHEN is_trial_reel THEN 'trial'::reel_class ELSE 'original'::reel_class END,
                        reel_class_source = 'publish_job', reel_class_set_at = now()
WHERE platform = 'instagram' AND media_kind = 'reel' AND match_method = 'publish_job';

-- Reels the owner classified one by one on the Trial Reel page (audit 'reels_classified'); the latest choice wins.
WITH picks AS (
  SELECT DISTINCT ON (x.id) x.id::uuid AS id, a.detail->>'as' AS cls, a.actor_user_id, a.created_at
  FROM audit_log a CROSS JOIN LATERAL jsonb_array_elements_text(a.detail->'ids') AS x(id)
  WHERE a.action = 'reels_classified'
  ORDER BY x.id, a.created_at DESC
)
UPDATE publications p SET reel_class = CASE WHEN k.cls = 'trial' THEN 'trial'::reel_class ELSE 'original'::reel_class END,
                          reel_class_source = 'owner', reel_class_set_by = k.actor_user_id, reel_class_set_at = k.created_at,
                          reel_class_note = 'Classified one by one on the Trial Reel page before Dec 17 2026'
FROM picks k WHERE p.id = k.id AND p.platform = 'instagram' AND p.media_kind = 'reel' AND p.reel_class IS NULL;

-- Everything else: no reliable evidence, so unclassified (including the Dec 15 blanket "hidden from grid" labels).
UPDATE publications SET reel_class = 'unclassified', reel_class_source = 'none'
WHERE platform = 'instagram' AND media_kind = 'reel' AND reel_class IS NULL;

UPDATE publications SET is_trial_reel = (reel_class IN ('trial', 'graduated_trial'))
WHERE platform = 'instagram' AND media_kind = 'reel';

INSERT INTO publication_class_events (publication_id, from_class, to_class, from_locked, to_locked, source, note)
SELECT id, CASE WHEN legacy_is_trial_reel THEN 'trial'::reel_class ELSE NULL END, reel_class, false, false, 'migration_0020',
       CASE reel_class_source
         WHEN 'publish_job' THEN 'Kept: published by the Command Center'
         WHEN 'owner' THEN 'Kept: classified one by one by the owner'
         ELSE CASE WHEN legacy_is_trial_reel
                   THEN 'Reset: the Trial Reel label came only from the Dec 15 rule "hidden from the profile grid = Trial Reel"; Instagram exposes no trial field'
                   ELSE 'No reliable evidence of original or Trial Reel' END
       END
FROM publications WHERE platform = 'instagram' AND media_kind = 'reel';

CREATE TRIGGER publications_reel_class BEFORE INSERT OR UPDATE ON publications
  FOR EACH ROW EXECUTE FUNCTION publications_reel_class_sync();

CREATE INDEX publications_reel_class_idx ON publications (reel_class, published_at DESC) WHERE reel_class IS NOT NULL;
