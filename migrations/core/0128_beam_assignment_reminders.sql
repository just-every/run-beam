-- NOTICE-001: each assignment deadline has one outbox entry per reminder kind.
CREATE TABLE beam_assignment_reminders (
 id TEXT PRIMARY KEY,
 assignment_id TEXT NOT NULL REFERENCES beam_assignments(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('due_soon','overdue')),
 due_at INTEGER NOT NULL,
 queued_at INTEGER NOT NULL,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','accepted','development','rejected','uncertain','suppressed')),
 UNIQUE(assignment_id, kind, due_at)
);
CREATE INDEX beam_assignment_reminders_pending ON beam_assignment_reminders(queued_at, id) WHERE state='pending';
