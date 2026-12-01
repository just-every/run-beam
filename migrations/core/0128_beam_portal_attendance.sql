CREATE TABLE beam_portal_sessions (
  id TEXT PRIMARY KEY,
  portal_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  title TEXT NOT NULL,
  location TEXT NOT NULL,
  timezone TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  minutes INTEGER NOT NULL CHECK(minutes BETWEEN 15 AND 720),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(portal_id,revision_id) REFERENCES beam_portal_shares(portal_id,revision_id)
);
CREATE INDEX beam_portal_sessions_share ON beam_portal_sessions(portal_id,revision_id,starts_at);

CREATE TABLE beam_portal_session_registrations (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES beam_portal_sessions(id),
  enrollment_id TEXT NOT NULL REFERENCES beam_portal_enrollments(id),
  registered_at INTEGER NOT NULL,
  UNIQUE(session_id,enrollment_id)
);
CREATE INDEX beam_portal_registrations_enrollment ON beam_portal_session_registrations(enrollment_id);
CREATE TRIGGER beam_portal_registration_scope BEFORE INSERT ON beam_portal_session_registrations
WHEN NOT EXISTS(SELECT 1 FROM beam_portal_sessions s JOIN beam_portal_enrollments e
  ON e.portal_id=s.portal_id AND e.revision_id=s.revision_id
  WHERE s.id=NEW.session_id AND e.id=NEW.enrollment_id)
BEGIN SELECT RAISE(ABORT, 'portal_registration_scope'); END;

CREATE TABLE beam_portal_attendance (
  id TEXT PRIMARY KEY,
  registration_id TEXT NOT NULL REFERENCES beam_portal_session_registrations(id),
  version INTEGER NOT NULL CHECK(version > 0),
  minutes INTEGER NOT NULL CHECK(minutes >= 0),
  reason TEXT,
  recorded_by TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  UNIQUE(registration_id,version)
);
