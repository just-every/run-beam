-- NOTICE-005: capture the rule version and recipients alongside each new enrollment.
ALTER TABLE beam_notification_rules RENAME COLUMN event_kind TO prior_event_kind;
ALTER TABLE beam_notification_rules ADD COLUMN event_kind TEXT NOT NULL DEFAULT 'completion'
  CHECK(event_kind IN ('completion','evidence_pending','assignment','renewal'));
UPDATE beam_notification_rules SET event_kind=prior_event_kind;
ALTER TABLE beam_notification_rules DROP COLUMN prior_event_kind;

CREATE TABLE beam_assignment_notification_events (
  assignment_id TEXT NOT NULL REFERENCES beam_assignments(id),
  rule_id TEXT NOT NULL,
  rule_version INTEGER NOT NULL,
  recipient_id TEXT NOT NULL REFERENCES beam_members(id),
  PRIMARY KEY(assignment_id, rule_id, recipient_id),
  FOREIGN KEY(rule_id, rule_version) REFERENCES beam_notification_rule_versions(rule_id, version)
);
CREATE INDEX beam_assignment_notification_replay
  ON beam_assignment_notification_events(rule_id, rule_version, assignment_id);
