-- 0013: recommended agent access per brand knowledge version (imported from the source document).
-- A recommendation is only a suggestion shown to the owner: it never grants access by itself. Access still comes only
-- from the owner's approval (status, visibility, allowed_agent_slugs), which stays bound to one exact version.
--   recommendation_status: none      = the section named no access (treated as private)
--                          private   = the section said private / owner only
--                          recommended = recommended_agents lists who should read it
--                          ambiguous = the access line couldn't be read with certainty (treated as private; see note)
-- Like the text, a version's recommendation never changes after it is written.
-- Rollback: db/rollback/0013_brand_recommendations.down.sql.

ALTER TABLE brand_memory_entries
  ADD COLUMN recommended_agents    text[] NOT NULL DEFAULT '{}',
  ADD COLUMN recommendation_status text   NOT NULL DEFAULT 'none',
  ADD COLUMN recommendation_note   text;
ALTER TABLE brand_memory_entries ADD CONSTRAINT brand_memory_recommendation_check CHECK (
  recommendation_status IN ('none', 'private', 'recommended', 'ambiguous')
  AND (recommendation_status = 'recommended') = (cardinality(recommended_agents) > 0));

-- Existing versions: sections the source marked private recommend private; the rest named no access.
UPDATE brand_memory_entries SET recommendation_status = 'private', recommendation_note = 'Marked private in the source'
  WHERE source_ref LIKE '%(marked private in the source)';
UPDATE brand_memory_entries SET recommendation_note = 'No access named in the source; private by default'
  WHERE recommendation_status = 'none' AND source_doc IS NOT NULL AND source_doc NOT LIKE 'Written in the Command Center%';

CREATE OR REPLACE FUNCTION brand_memory_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'brand knowledge versions are permanent; retire instead' USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.content_sha256 := encode(sha256(convert_to(coalesce(NEW.title, '') || E'\n' || NEW.category || E'\n' || NEW.body, 'UTF8')), 'hex');
  IF TG_OP = 'UPDATE' AND (NEW.body IS DISTINCT FROM OLD.body OR NEW.title IS DISTINCT FROM OLD.title
      OR NEW.category IS DISTINCT FROM OLD.category OR NEW.entry_key IS DISTINCT FROM OLD.entry_key OR NEW.version IS DISTINCT FROM OLD.version
      OR NEW.recommended_agents IS DISTINCT FROM OLD.recommended_agents OR NEW.recommendation_status IS DISTINCT FROM OLD.recommendation_status
      OR NEW.recommendation_note IS DISTINCT FROM OLD.recommendation_note) THEN
    RAISE EXCEPTION 'brand knowledge text is immutable; write a new version' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = 'approved' AND NOT EXISTS (SELECT 1 FROM app_users u WHERE u.id = NEW.approved_by AND u.role = 'owner') THEN
    RAISE EXCEPTION 'only the owner can approve brand knowledge' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
