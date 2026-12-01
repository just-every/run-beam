-- Each owner review pairs exact course and policy versions for a role audience.
CREATE TABLE beam_privacy_editions (
  id TEXT PRIMARY KEY,
  audience_id TEXT NOT NULL REFERENCES beam_audiences(id),
  number INTEGER NOT NULL,
  course_revision_id TEXT NOT NULL REFERENCES beam_course_revisions(id),
  policy_version_id TEXT NOT NULL REFERENCES beam_source_versions(id),
  due_days INTEGER NOT NULL CHECK (due_days BETWEEN 1 AND 365),
  reviewed_by TEXT NOT NULL REFERENCES beam_members(id),
  reviewed_at INTEGER NOT NULL,
  UNIQUE (audience_id, number)
);

ALTER TABLE beam_assignments ADD COLUMN privacy_edition_id TEXT REFERENCES beam_privacy_editions(id);
DROP INDEX beam_one_open_assignment;
CREATE UNIQUE INDEX beam_one_open_assignment ON beam_assignments(learner_id, course_id)
  WHERE status = 'open' AND privacy_edition_id IS NULL;
CREATE UNIQUE INDEX beam_privacy_assignment ON beam_assignments(privacy_edition_id, learner_id)
  WHERE privacy_edition_id IS NOT NULL AND status IN ('open', 'completed');

-- Standalone requests keep their upload-triggered renewal.
ALTER TABLE beam_acknowledgments ADD COLUMN standalone INTEGER NOT NULL DEFAULT 1 CHECK (standalone IN (0, 1));
