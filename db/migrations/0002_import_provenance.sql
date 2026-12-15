-- Migration 0002: provenance for historical imports
--  * profile_grid_visible: Instagram's on-profile-grid flag as reported. Trial Reels are hidden from the grid
--    until graduated, but creators can also hide normal Reels, so this alone does NOT mark a post as a trial.
--  * Imported accounts may not have the platform's numeric account id yet (it arrives with OAuth), so
--    social_accounts.id_is_placeholder marks handle-based ids to be reconciled on first sync.

ALTER TABLE publications ADD COLUMN profile_grid_visible boolean;
ALTER TABLE social_accounts ADD COLUMN id_is_placeholder boolean NOT NULL DEFAULT false;

CREATE VIEW publications_hidden_from_grid AS
SELECT p.*
FROM publications p
WHERE p.platform = 'instagram' AND p.profile_grid_visible = false AND NOT p.is_trial_reel;
