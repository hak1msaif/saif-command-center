-- Rollback for 0013_brand_recommendations. Run manually (psql -v ON_ERROR_STOP=1 -1 -f ...) after a backup.
-- Keeps every entry, approval and audit row; drops only the recommendation columns and restores the 0009 guard.
ALTER TABLE brand_memory_entries DROP CONSTRAINT IF EXISTS brand_memory_recommendation_check;
CREATE OR REPLACE FUNCTION brand_memory_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'brand knowledge versions are permanent; retire instead' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.content_sha256 := encode(sha256(convert_to(coalesce(NEW.title, '') || E'\n' || NEW.category || E'\n' || NEW.body, 'UTF8')), 'hex');
  IF TG_OP = 'UPDATE' AND (NEW.body IS DISTINCT FROM OLD.body OR NEW.title IS DISTINCT FROM OLD.title
      OR NEW.category IS DISTINCT FROM OLD.category OR NEW.entry_key IS DISTINCT FROM OLD.entry_key OR NEW.version IS DISTINCT FROM OLD.version) THEN
    RAISE EXCEPTION 'brand knowledge text is immutable; write a new version' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'approved' AND NOT EXISTS (SELECT 1 FROM app_users u WHERE u.id = NEW.approved_by AND u.role = 'owner') THEN
    RAISE EXCEPTION 'only the owner can approve brand knowledge' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
ALTER TABLE brand_memory_entries DROP COLUMN IF EXISTS recommended_agents, DROP COLUMN IF EXISTS recommendation_status, DROP COLUMN IF EXISTS recommendation_note;
