-- CONNECT-018: installation-local trust, reviewed employee links and expiring sign-in state.
CREATE TABLE beam_saml_connection (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  issuer TEXT NOT NULL,
  sso_url TEXT NOT NULL,
  certificates TEXT NOT NULL,
  employee_attribute TEXT NOT NULL,
  valid_until INTEGER,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL
);
CREATE TABLE beam_saml_links (
  member_id TEXT PRIMARY KEY REFERENCES beam_members(id) ON DELETE CASCADE,
  operator_id TEXT NOT NULL,
  employee_id TEXT NOT NULL UNIQUE
);
CREATE TABLE beam_saml_requests (
  id TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX beam_saml_request_expiry ON beam_saml_requests(expires_at);
CREATE TABLE beam_saml_replays (
  response_hash TEXT PRIMARY KEY,
  assertion_hash TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX beam_saml_replay_expiry ON beam_saml_replays(expires_at);
CREATE TABLE beam_saml_sessions (
  id TEXT PRIMARY KEY REFERENCES oa_sessions(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL
);
CREATE INDEX beam_saml_session_member ON beam_saml_sessions(member_id);

CREATE TRIGGER beam_saml_connection_changed AFTER UPDATE ON beam_saml_connection BEGIN
  DELETE FROM beam_saml_links
    WHERE OLD.issuer<>NEW.issuer OR OLD.employee_attribute<>NEW.employee_attribute;
  UPDATE oa_sessions SET revoked_at=unixepoch()*1000
    WHERE revoked_at IS NULL AND id IN (SELECT id FROM beam_saml_sessions);
END;
CREATE TRIGGER beam_saml_link_removed AFTER DELETE ON beam_saml_links BEGIN
  UPDATE oa_sessions SET revoked_at=unixepoch()*1000 WHERE revoked_at IS NULL
    AND id IN (SELECT id FROM beam_saml_sessions WHERE member_id=OLD.member_id);
END;
CREATE TRIGGER beam_saml_member_changed AFTER UPDATE ON beam_members
WHEN OLD.employee_id IS NOT NEW.employee_id OR OLD.operator_id IS NOT NEW.operator_id
  OR NEW.employment='terminated' OR NEW.erasure_pending=1 OR NEW.erased_at IS NOT NULL
BEGIN
  DELETE FROM beam_saml_links WHERE member_id=NEW.id;
END;
CREATE TRIGGER beam_saml_learner_removed AFTER DELETE ON beam_member_roles WHEN OLD.role='learner' BEGIN
  UPDATE oa_sessions SET revoked_at=unixepoch()*1000 WHERE revoked_at IS NULL
    AND id IN (SELECT id FROM beam_saml_sessions WHERE member_id=OLD.member_id);
END;
