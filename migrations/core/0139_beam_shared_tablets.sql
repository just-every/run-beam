-- ORG-011: installation-local devices. Pairing and browser verifiers are never archived.
CREATE TABLE beam_shared_tablets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pair_hash TEXT UNIQUE,
  pair_expires_at INTEGER NOT NULL,
  browser_hash TEXT UNIQUE,
  paired_at INTEGER,
  revoked_at INTEGER,
  session_id TEXT UNIQUE REFERENCES oa_sessions(id) ON DELETE SET NULL,
  switched_at INTEGER
);

-- The old session ends in the same write that gives the tablet a new session.
CREATE TRIGGER beam_shared_tablet_switch AFTER UPDATE OF session_id ON beam_shared_tablets
WHEN OLD.session_id IS NOT NULL AND OLD.session_id IS NOT NEW.session_id
BEGIN
  UPDATE oa_sessions SET revoked_at=COALESCE(revoked_at,NEW.switched_at)
  WHERE id=OLD.session_id;
END;
