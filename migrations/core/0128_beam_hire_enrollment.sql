-- AUTO-002: a dedicated, team-scopable application audience for hire events.
DROP TRIGGER beam_restore_disables_grants;
CREATE TABLE beam_app_credentials_next (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('roster.read', 'catalog.read', 'enrollments.write', 'reports.read', 'results.write', 'mcp', 'hires.write')),
  teams_json TEXT NOT NULL,
  tools_json TEXT NOT NULL DEFAULT '[]',
  secret_sha256 TEXT NOT NULL,
  issued_by TEXT NOT NULL REFERENCES beam_members(id),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER,
  revoked_by TEXT REFERENCES beam_members(id),
  revoked_at INTEGER,
  restored_at INTEGER
);
INSERT INTO beam_app_credentials_next (id, name, audience, teams_json, tools_json, secret_sha256, issued_by, issued_at, expires_at, rotated_at, revoked_by, revoked_at, restored_at)
  SELECT id, name, audience, teams_json, tools_json, secret_sha256, issued_by, issued_at, expires_at, rotated_at, revoked_by, revoked_at, restored_at FROM beam_app_credentials;
CREATE TABLE beam_app_requests_next (
  credential TEXT NOT NULL REFERENCES beam_app_credentials_next(id),
  idempotency_key TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (credential, idempotency_key)
);
INSERT INTO beam_app_requests_next SELECT * FROM beam_app_requests;
CREATE TABLE beam_app_usage_next (
  credential TEXT NOT NULL REFERENCES beam_app_credentials_next(id),
  minute INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (credential, minute)
);
INSERT INTO beam_app_usage_next SELECT * FROM beam_app_usage;
DROP TABLE beam_app_requests;
DROP TABLE beam_app_usage;
DROP TABLE beam_app_credentials;
ALTER TABLE beam_app_credentials_next RENAME TO beam_app_credentials;
ALTER TABLE beam_app_requests_next RENAME TO beam_app_requests;
ALTER TABLE beam_app_usage_next RENAME TO beam_app_usage;
CREATE TRIGGER beam_restore_disables_grants AFTER UPDATE OF import_job ON rer_portability_state
WHEN OLD.import_job IS NOT NULL AND NEW.import_job IS NULL AND OLD.applying = 1
BEGIN
  UPDATE beam_app_credentials SET restored_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER);
  UPDATE beam_certificate_links SET restored_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER);
  UPDATE beam_dashboard_shares SET restored_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE kind = 'link';
END;

CREATE TABLE beam_hire_mappings (
  job_role TEXT NOT NULL,
  location TEXT NOT NULL,
  path_id TEXT NOT NULL REFERENCES beam_paths(id),
  PRIMARY KEY (job_role, location)
);

-- No raw event or delivery identifier is retained. Erasure removes the receipt.
CREATE TABLE beam_hire_receipts (
  credential_id TEXT NOT NULL REFERENCES beam_app_credentials(id),
  event_digest TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  member_id TEXT NOT NULL UNIQUE REFERENCES beam_members(id),
  path_revision_id TEXT NOT NULL REFERENCES beam_path_revisions(id),
  assignments_json TEXT NOT NULL,
  PRIMARY KEY (credential_id, event_digest)
);
