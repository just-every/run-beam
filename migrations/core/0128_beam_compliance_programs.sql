ALTER TABLE beam_members ADD COLUMN supervisor_status TEXT CHECK (supervisor_status IN ('supervisor','non_supervisor'));
ALTER TABLE beam_members ADD COLUMN supervisor_since TEXT;
ALTER TABLE beam_members ADD COLUMN compliance_placement INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER beam_compliance_placement_changed
AFTER UPDATE OF location, supervisor_status, employment ON beam_members
WHEN NEW.erased_at IS NULL AND (
  lower(trim(NEW.location)) IS NOT lower(trim(OLD.location))
  OR NEW.supervisor_status IS NOT OLD.supervisor_status
  OR (NEW.employment='terminated') <> (OLD.employment='terminated'))
BEGIN
  UPDATE beam_members SET compliance_placement = OLD.compliance_placement + 1 WHERE id = NEW.id;
END;

CREATE TABLE beam_compliance_programs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('CA','NY','IL')),
  locations_json TEXT NOT NULL,
  review_note TEXT NOT NULL,
  approved_by TEXT NOT NULL REFERENCES beam_members(id),
  approved_at INTEGER NOT NULL
);

CREATE TABLE beam_compliance_active (
  state TEXT PRIMARY KEY,
  program_id TEXT NOT NULL UNIQUE REFERENCES beam_compliance_programs(id)
);

CREATE TABLE beam_compliance_requirements (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES beam_compliance_programs(id),
  audience TEXT NOT NULL CHECK (audience IN ('supervisor','non_supervisor','all')),
  course_id TEXT NOT NULL REFERENCES beam_courses(id),
  revision_id TEXT NOT NULL REFERENCES beam_course_revisions(id),
  minutes INTEGER NOT NULL,
  interactive INTEGER NOT NULL CHECK (interactive IN (0,1)),
  initial_months INTEGER NOT NULL,
  renewal_months INTEGER NOT NULL,
  lead_days INTEGER NOT NULL,
  UNIQUE(program_id, audience),
  UNIQUE(program_id, course_id)
);

ALTER TABLE beam_assignments ADD COLUMN compliance_requirement_id TEXT REFERENCES beam_compliance_requirements(id);
CREATE INDEX beam_compliance_assignments ON beam_assignments(compliance_requirement_id) WHERE compliance_requirement_id IS NOT NULL;

CREATE VIEW beam_compliance_placements AS
SELECT m.id AS member_id, m.compliance_placement AS placement, m.employment, m.hire_date, m.transfer_date, m.supervisor_since,
  r.id AS requirement_id, r.revision_id, p.state, p.approved_by, p.approved_at
FROM beam_compliance_active a JOIN beam_compliance_programs p ON p.id=a.program_id
JOIN beam_compliance_requirements r ON r.program_id=p.id
JOIN beam_members m ON (r.audience='all' OR r.audience=m.supervisor_status)
 AND lower(trim(m.location)) IN (SELECT value FROM json_each(p.locations_json))
WHERE m.employment<>'terminated' AND m.erasure_pending=0 AND m.erased_at IS NULL;

CREATE VIEW beam_compliance_evidence AS
SELECT p.*, r.course_id,
  (SELECT done.id FROM beam_completions done WHERE done.learner_id=p.member_id AND done.course_revision_id=p.revision_id
    ORDER BY done.completed_at DESC,done.id DESC LIMIT 1) AS completion_id,
  (SELECT h.credit_id FROM beam_history_credit_people h JOIN beam_history_credits decision ON decision.id=h.credit_id
    WHERE h.member_id=p.member_id AND decision.course_id=r.course_id AND decision.undone_at IS NULL
    ORDER BY h.expires_at DESC,decision.approved_at DESC,decision.id DESC LIMIT 1) AS credit_id
FROM beam_compliance_placements p JOIN beam_compliance_requirements r ON r.id=p.requirement_id
WHERE NOT EXISTS(SELECT 1 FROM beam_members m JOIN oa_operators o ON o.id=m.operator_id
  WHERE m.id=p.member_id AND o.status='inactive');
