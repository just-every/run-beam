-- AUTO-002: add a dedicated, team-scopable application audience for hire events.
-- Keep a full, rowid-preserving copy so older installation archives can prove
-- this is a CHECK-only rebuild. The existing requests and usage keep their FKs.
PRAGMA defer_foreign_keys = ON;
CREATE TABLE beam_app_credentials_copy AS
  SELECT rowid AS saved_rowid, id, name, audience, teams_json, tools_json, secret_sha256, issued_by, issued_at, expires_at, rotated_at, revoked_by, revoked_at, restored_at FROM beam_app_credentials;
DROP TABLE beam_app_credentials;
CREATE TABLE beam_app_credentials (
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
INSERT INTO beam_app_credentials (rowid, id, name, audience, teams_json, tools_json, secret_sha256, issued_by, issued_at, expires_at, rotated_at, revoked_by, revoked_at, restored_at)
  SELECT saved_rowid, id, name, audience, teams_json, tools_json, secret_sha256, issued_by, issued_at, expires_at, rotated_at, revoked_by, revoked_at, restored_at FROM beam_app_credentials_copy;
DROP TABLE beam_app_credentials_copy;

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
