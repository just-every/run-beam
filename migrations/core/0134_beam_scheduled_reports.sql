-- REPORT-004: weekly dashboard delivery, with one durable claim per scheduled instant.
CREATE TABLE beam_report_schedules (
 id TEXT PRIMARY KEY, dashboard_id TEXT NOT NULL REFERENCES beam_dashboards(id),
 recipient_id TEXT NOT NULL REFERENCES beam_members(id), created_by TEXT NOT NULL REFERENCES beam_members(id),
 weekday INTEGER NOT NULL CHECK(weekday BETWEEN 0 AND 6), local_time TEXT NOT NULL, timezone TEXT NOT NULL,
 cost_cents INTEGER NOT NULL CHECK(cost_cents>=0), next_at INTEGER NOT NULL, stopped_at INTEGER
);
CREATE INDEX beam_report_schedules_due ON beam_report_schedules(next_at) WHERE stopped_at IS NULL;
CREATE TABLE beam_report_runs (
 id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES beam_report_schedules(id), scheduled_at INTEGER NOT NULL,
 claimed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, released_at INTEGER, withheld TEXT,
 UNIQUE(schedule_id,scheduled_at)
);

-- Preserve existing controls, including rowids, in a rebuild the archive importer can verify.
CREATE TABLE beam_automation_controls_before_reports AS
 SELECT rowid AS rowid,kind,rule_id,mode FROM beam_automation_controls;
DROP TABLE beam_automation_controls;
CREATE TABLE beam_automation_controls (
 kind TEXT NOT NULL CHECK(kind IN ('follow_on','audience','notification','escalation','renewal','webhook','report')),
 rule_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('automatic','approval')),
 PRIMARY KEY(kind,rule_id)
);
INSERT INTO beam_automation_controls(rowid,kind,rule_id,mode)
 SELECT rowid,kind,rule_id,mode FROM beam_automation_controls_before_reports;
DROP TABLE beam_automation_controls_before_reports;

-- Restoring an installation keeps its history but requires a fresh scheduling decision.
CREATE TRIGGER beam_restore_stops_report_schedules AFTER UPDATE OF import_job ON rer_portability_state
WHEN OLD.import_job IS NOT NULL AND NEW.import_job IS NULL AND OLD.applying=1 BEGIN
 UPDATE beam_report_schedules SET stopped_at=COALESCE(stopped_at,unixepoch()*1000);
END;
