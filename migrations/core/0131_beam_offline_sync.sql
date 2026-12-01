-- The receipt and its learning writes commit together. No answer payload or
-- download capability is stored here.
CREATE TABLE beam_offline_sync_receipts (
  id TEXT PRIMARY KEY NOT NULL,
  assignment_id TEXT NOT NULL REFERENCES beam_assignments(id) ON DELETE CASCADE,
  payload_hash TEXT NOT NULL,
  attempt_id TEXT,
  synced_at INTEGER NOT NULL
);
CREATE INDEX beam_offline_sync_assignment ON beam_offline_sync_receipts(assignment_id);
