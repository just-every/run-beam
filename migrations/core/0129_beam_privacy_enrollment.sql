-- Restore the one-open-course rule for native writes. During archive restore,
-- the finalizer can reconcile overlaps produced by the earlier branch.
CREATE INDEX beam_open_course_lookup ON beam_assignments(learner_id, course_id) WHERE status = 'open';
CREATE TRIGGER beam_single_open_course_insert BEFORE INSERT ON beam_assignments
WHEN NEW.status = 'open' AND COALESCE((SELECT applying FROM rer_portability_state WHERE id=1),0)=0 AND EXISTS(
  SELECT 1 FROM beam_assignments WHERE learner_id = NEW.learner_id AND course_id = NEW.course_id AND status = 'open'
)
BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER beam_single_open_course_update BEFORE UPDATE OF status,learner_id,course_id ON beam_assignments
WHEN NEW.status = 'open' AND COALESCE((SELECT applying FROM rer_portability_state WHERE id=1),0)=0 AND EXISTS(
  SELECT 1 FROM beam_assignments WHERE learner_id = NEW.learner_id AND course_id = NEW.course_id AND status = 'open' AND id != OLD.id
)
BEGIN SELECT RAISE(ABORT,'course_already_open'); END;

-- Keep ordinary work first and then the oldest open program assignment.
-- Retain closed assignments and all their learning evidence in the archive.
UPDATE beam_assignments SET status = 'cancelled'
WHERE status = 'open' AND privacy_edition_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM beam_assignments other
  WHERE other.status = 'open' AND other.learner_id = beam_assignments.learner_id AND other.course_id = beam_assignments.course_id
    AND (other.privacy_edition_id IS NULL OR (other.assigned_at, other.id) < (beam_assignments.assigned_at, beam_assignments.id))
);

CREATE TRIGGER beam_restore_single_open_course
AFTER UPDATE OF import_job ON rer_portability_state
WHEN OLD.import_job IS NOT NULL AND NEW.import_job IS NULL AND OLD.applying=1
BEGIN
  UPDATE beam_assignments SET status = 'cancelled'
  WHERE status = 'open' AND privacy_edition_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM beam_assignments other
    WHERE other.status = 'open' AND other.learner_id = beam_assignments.learner_id AND other.course_id = beam_assignments.course_id
      AND (other.privacy_edition_id IS NULL OR (other.assigned_at, other.id) < (beam_assignments.assigned_at, beam_assignments.id))
  );
END;

-- Program acknowledgment has an independent intent and decision from a
-- standalone signature, even when both refer to the same policy version.
CREATE TABLE beam_privacy_acknowledgments (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES beam_sources(id),
  source_version_id TEXT NOT NULL REFERENCES beam_source_versions(id),
  learner_id TEXT NOT NULL REFERENCES beam_members(id),
  kind TEXT NOT NULL CHECK (kind = 'acknowledgment'),
  previous_id TEXT,
  requested_by TEXT NOT NULL REFERENCES beam_members(id),
  requested_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'signed', 'declined')),
  viewed_at INTEGER,
  decided_at INTEGER,
  intent TEXT,
  signature TEXT,
  identity_method TEXT,
  decline_reason TEXT,
  standalone INTEGER NOT NULL DEFAULT 0 CHECK (standalone = 0),
  UNIQUE (source_version_id, learner_id)
);
CREATE INDEX beam_privacy_acknowledgments_learner ON beam_privacy_acknowledgments(learner_id);

CREATE VIEW beam_policy_decisions AS
SELECT k.*, 0 AS program_request FROM beam_acknowledgments k
UNION ALL SELECT k.*, 1 AS program_request FROM beam_privacy_acknowledgments k;

CREATE TRIGGER beam_privacy_edition_source_admission
BEFORE INSERT ON beam_privacy_editions
WHEN COALESCE((SELECT applying FROM rer_portability_state WHERE id=1),0)=0 AND EXISTS(
  SELECT 1 FROM beam_unavailable_source_refs WHERE version_id = NEW.policy_version_id
)
BEGIN SELECT RAISE(ABORT,'source_unavailable'); END;

CREATE TRIGGER beam_privacy_acknowledgment_source_admission
BEFORE INSERT ON beam_privacy_acknowledgments
WHEN COALESCE((SELECT applying FROM rer_portability_state WHERE id=1),0)=0 AND EXISTS(
  SELECT 1 FROM beam_unavailable_source_refs WHERE version_id = NEW.source_version_id
)
BEGIN SELECT RAISE(ABORT,'source_unavailable'); END;

-- Policy renewal and role withdrawal can close work just before it completes.
CREATE TRIGGER beam_privacy_completion_open_assignment
BEFORE INSERT ON beam_completions
WHEN COALESCE((SELECT applying FROM rer_portability_state WHERE id=1),0)=0 AND EXISTS(
  SELECT 1 FROM beam_assignments WHERE id = NEW.assignment_id AND privacy_edition_id IS NOT NULL AND status != 'open'
)
BEGIN SELECT RAISE(ABORT,'completion_assignment_mismatch'); END;
