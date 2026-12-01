ALTER TABLE beam_history_credits ADD COLUMN revision_id TEXT REFERENCES beam_course_revisions(id);

-- A legacy course-level decision maps safely only when it had one published
-- edition at approval. Keep ambiguous decisions for ordinary course credit.
UPDATE beam_history_credits AS decision
SET revision_id = (
  SELECT CASE WHEN count(*)=1 THEN min(v.id) END FROM beam_course_revisions v
  WHERE v.course_id=decision.course_id AND v.state IN ('published','superseded')
    AND v.reviewed_at<=decision.approved_at
);

DROP VIEW beam_compliance_evidence;
CREATE VIEW beam_compliance_evidence AS
SELECT p.*, r.course_id,
  (SELECT done.id FROM beam_completions done
    LEFT JOIN beam_audit recorded ON recorded.action='completion.record' AND recorded.subject=done.id
    WHERE done.learner_id=p.member_id AND done.course_revision_id=p.revision_id
    ORDER BY done.completed_at DESC,recorded.id DESC,done.id DESC LIMIT 1) AS completion_id,
  (SELECT h.credit_id FROM beam_history_credit_people h JOIN beam_history_credits decision ON decision.id=h.credit_id
    WHERE h.member_id=p.member_id AND decision.course_id=r.course_id AND decision.undone_at IS NULL
      AND COALESCE(decision.revision_id, (
        SELECT CASE WHEN count(*)=1 THEN min(v.id) END FROM beam_course_revisions v
        WHERE v.course_id=decision.course_id AND v.state IN ('published','superseded') AND v.reviewed_at<=decision.approved_at
      ))=p.revision_id
    ORDER BY h.expires_at DESC,decision.approved_at DESC,decision.id DESC LIMIT 1) AS credit_id
FROM beam_compliance_placements p JOIN beam_compliance_requirements r ON r.id=p.requirement_id
WHERE NOT EXISTS(SELECT 1 FROM beam_members m JOIN oa_operators o ON o.id=m.operator_id
  WHERE m.id=p.member_id AND o.status='inactive');
