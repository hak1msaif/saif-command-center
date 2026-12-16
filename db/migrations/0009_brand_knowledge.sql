-- 0009: Brand Knowledge base (directive section 17) on the existing brand_memory_entries table.
-- Rules:
--   * Every entry is a numbered, immutable version; an edit writes a new version and retires the old one from "current".
--   * Nothing reaches an agent unless the owner approved it: status 'approved', current, and visible to that agent.
--   * New entries default to owner_only (private). Private entries never reach agents.
-- Rollback: db/rollback/0009_brand_knowledge.down.sql.

ALTER TABLE brand_memory_entries
  ADD COLUMN title       text,
  ADD COLUMN status      text NOT NULL DEFAULT 'draft',
  ADD COLUMN source_doc  text,                 -- e.g. 'Creative Team Brief (Dec 15, 2026)'
  ADD COLUMN source_ref  text,                 -- e.g. 'p. 3, POSITIONING'
  ADD COLUMN approved_at timestamptz,
  ADD COLUMN retired_at  timestamptz,
  ADD COLUMN content_sha256 text;
ALTER TABLE brand_memory_entries ADD CONSTRAINT brand_memory_status_check CHECK (status IN ('draft', 'approved', 'retired'));
ALTER TABLE brand_memory_entries ADD CONSTRAINT brand_memory_category_check CHECK (category IN (
  'biography', 'life_story', 'business_history', 'accomplishment', 'communication_style', 'faith_philosophy',
  'creative_preference', 'positioning', 'audience', 'content_pillar', 'business_objective', 'approved_claim',
  'story_restriction', 'forbidden_topic', 'brand_decision', 'strategy', 'operating_model', 'other',
  -- values the 0001 comment named; kept valid for any older rows
  'fact', 'creative_rule', 'decision', 'messaging', 'performance_insight'));
ALTER TABLE brand_memory_entries ADD CONSTRAINT brand_memory_approved_check
  CHECK (status <> 'approved' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL));
ALTER TABLE brand_memory_entries ALTER COLUMN visibility SET DEFAULT 'owner_only';
UPDATE brand_memory_entries SET content_sha256 = encode(sha256(convert_to(coalesce(title, '') || E'\n' || category || E'\n' || body, 'UTF8')), 'hex');
ALTER TABLE brand_memory_entries ALTER COLUMN content_sha256 SET NOT NULL;
CREATE INDEX brand_memory_current_idx ON brand_memory_entries (category, entry_key) WHERE is_current;

-- The text of a version never changes. Status, visibility and current-ness may (each change is audited by the app).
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
CREATE TRIGGER brand_memory_guard BEFORE INSERT OR UPDATE OR DELETE ON brand_memory_entries FOR EACH ROW EXECUTE FUNCTION brand_memory_guard();

-- What an agent may read: approved, current, not private, and visible to that agent.
CREATE OR REPLACE FUNCTION agent_brand_knowledge(p_agent_slug text)
RETURNS TABLE (entry_key text, version integer, category text, title text, body text, source_doc text, source_ref text, approved_at timestamptz, content_sha256 text)
LANGUAGE sql STABLE AS $$
  SELECT e.entry_key, e.version, e.category, e.title, e.body, e.source_doc, e.source_ref, e.approved_at, e.content_sha256
  FROM brand_memory_entries e
  WHERE e.is_current AND e.status = 'approved'
    AND (e.visibility = 'all_agents' OR (e.visibility = 'restricted_roles' AND p_agent_slug = ANY (e.allowed_agent_slugs)))
  ORDER BY e.category, e.entry_key;
$$;
