CREATE TABLE beam_recovery_windows (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES beam_assignments(id),
  team_id TEXT NOT NULL REFERENCES beam_teams(id),
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  timezone TEXT NOT NULL,
  confirmed_by TEXT NOT NULL REFERENCES beam_members(id),
  confirmed_at INTEGER NOT NULL
);
CREATE INDEX beam_recovery_windows_assignment ON beam_recovery_windows(assignment_id);
