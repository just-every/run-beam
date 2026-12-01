ALTER TABLE beam_assessment_revisions ADD COLUMN practical_checklist_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE beam_review_decisions ADD COLUMN checklist_scores_json TEXT;
