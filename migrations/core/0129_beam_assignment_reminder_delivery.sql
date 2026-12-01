-- Provider delivery is explicitly enabled by the installation owner.
CREATE TABLE beam_assignment_reminder_policy (
 id INTEGER PRIMARY KEY CHECK(id=1),
 version INTEGER NOT NULL DEFAULT 0,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 cost_cents INTEGER NOT NULL DEFAULT 0 CHECK(cost_cents>=0),
 updated_by TEXT
);
INSERT INTO beam_assignment_reminder_policy(id) VALUES(1);
ALTER TABLE beam_assignment_reminders ADD COLUMN started_at INTEGER;
ALTER TABLE beam_assignment_reminders ADD COLUMN provider_message_id TEXT;
CREATE INDEX beam_open_assignments_due ON beam_assignments(due_at) WHERE status='open';
