// LEARN-019: reset one learner's open assignment with a reason. Lesson progress
// starts again from the first lesson, an unfinished attempt is closed as reset
// and the attempt allowance starts again; every earlier lesson record, attempt,
// response and decision stays in the assignment's history, marked with the
// reset. A completed assignment is never reset: its completion stays bound to
// its revision and the manager creates a new assignment instead.
import type { Bindings } from '../auth.server'
import { requireRole, type Actor } from './actor'
import { all, commit, insist, newId, now, one, stmt } from './core'
import type { Input } from './input'
import { inScope } from './scope'
import { ATTEMPT_HISTORY, attemptAssignments, laterReset, laterSession } from './moves'

/** The owner acts for anyone; a manager only for members of the teams they manage (ORG-004). */
export async function withinTeam(_env: Bindings, actor: Actor, learner: string) {
  return inScope(actor, learner)
}

export async function resetAssignment(env: Bindings, actor: Actor, input: Input) {
  requireRole(actor, 'manager')
  const assignment = await one(env, 'SELECT id, learner_id, course_id, status, extra_attempts, refresher_json FROM beam_assignments WHERE id = ?', input.text('assignment'))
  insist(assignment, 'assignment_not_found', 404)
  insist(await withinTeam(env, actor, assignment.learner_id), 'learner_outside_your_team', 403)
  insist(assignment.status !== 'completed', 'completed_assignment_not_reset', 409, { createAssignment: { course: assignment.course_id, learners: [assignment.learner_id] } })
  insist(assignment.status === 'open', 'assignment_closed', 409)
  const reason = input.text('reason', { max: 500 })
  const id = newId(), at = now()
  // A targeted refresher restarts its assigned work and keeps the credit from the earlier completion.
  const assignedWork = "assignment_id = ? AND EXISTS (SELECT 1 FROM beam_assignment_resets WHERE id = ?) AND lesson_revision_id NOT IN (SELECT json_extract(value,'$.id') FROM json_each(?,'$.lessons'))"
  const result = await env.DB.batch([
    stmt(env, "INSERT INTO beam_assignment_resets (id, assignment_id, reset_by, reason, reset_at, extra_attempts) SELECT ?, id, ?, ?, ?, extra_attempts FROM beam_assignments WHERE id = ? AND status = 'open'", id, actor.id, reason, at, assignment.id),
    stmt(env, `INSERT INTO beam_lesson_progress_history (reset_id, assignment_id, lesson_revision_id, completed_at) SELECT ?, assignment_id, lesson_revision_id, completed_at FROM beam_lesson_progress WHERE ${assignedWork}`, id, assignment.id, id, assignment.refresher_json),
    stmt(env, `DELETE FROM beam_lesson_progress WHERE ${assignedWork}`, assignment.id, id, assignment.refresher_json),
    stmt(env, 'DELETE FROM beam_video_checkpoints WHERE assignment_id = ? AND EXISTS (SELECT 1 FROM beam_assignment_resets WHERE id = ?)', assignment.id, id),
    stmt(env, `UPDATE beam_attempts SET reset_id = ?1 WHERE assignment_id IN ${attemptAssignments('?2', '?1')} AND reset_id IS NULL AND EXISTS (SELECT 1 FROM beam_assignment_resets WHERE id = ?1)`, id, assignment.id),
    stmt(env, "UPDATE beam_assignments SET last_lesson_id = NULL, extra_attempts = 0 WHERE id = ? AND status = 'open' AND EXISTS (SELECT 1 FROM beam_assignment_resets WHERE id = ?)", assignment.id, id),
    stmt(env, `UPDATE beam_quiz_sessions SET closed_at = ?1, close_reason = 'reset' WHERE assignment_id IN ${attemptAssignments('?2', '?3')} AND closed_at IS NULL AND EXISTS (SELECT 1 FROM beam_assignment_resets WHERE id = ?3)`, at, assignment.id, id),
    stmt(env, 'INSERT INTO beam_audit (at, actor, action, subject, detail) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM beam_assignment_resets WHERE id = ?)', at, actor.id, 'assignment.reset', assignment.id, JSON.stringify({ reset: id, reason, learner: assignment.learner_id, previousExtraAttempts: assignment.extra_attempts }), id),
  ])
  insist(result[0].meta.changes === 1, 'assignment_closed', 409)
  return { id: assignment.id, reset: id }
}

// A timed session has no attempt until it is submitted or expires. A reset writes the same
// instant to both records. Only link a unique match, or the reset on a receiving assignment.
// Keep the count of saved responses in the history without disclosing unfinished answers.
export const unscoredSessions = () => `SELECT x.id, a.id AS assignment, r.id AS courseRevision, r.title, r.number AS revision,
    s.id AS assessmentRevision, x.started_at AS at, x.deadline, COALESCE(x.closed_at, cut.reset_at) AS closedAt, cut.id AS reset,
    CASE WHEN x.closed_at IS NULL AND cut.id IS NULL THEN ${laterSession('x.assignment_id')} END AS supersededBy,
    (SELECT COUNT(*) FROM beam_quiz_session_answers v WHERE v.session_id = x.id AND EXISTS
      (SELECT 1 FROM json_each(v.answer_json) WHERE value NOT IN (-1, ''))) AS saved
  FROM beam_quiz_sessions x JOIN beam_assignments a ON a.id = x.assignment_id
  JOIN beam_assessment_revisions s ON s.id = x.assessment_revision_id JOIN beam_course_revisions r ON r.id = s.course_revision_id
  LEFT JOIN beam_assignment_resets cut ON cut.id = COALESCE((
    SELECT MIN(z.id) FROM beam_assignment_resets z WHERE x.close_reason = 'reset'
      AND z.assignment_id = x.assignment_id AND z.reset_at = x.closed_at HAVING COUNT(*) = 1
  ), ${laterReset('x.assignment_id')}) WHERE x.attempt_id IS NULL`

/** Include the reset that closed a carried attempt, even when it took place on another revision. */
export async function resetHistory(env: Bindings, assignmentId: string, attemptResets: string[], timed: boolean) {
  const sessions = timed ? await all(env, `${ATTEMPT_HISTORY} ${unscoredSessions()}
    AND x.assignment_id IN (SELECT id FROM chain) AND cut.id IS NOT NULL ORDER BY x.started_at, x.rowid`, assignmentId) : []
  const linked = [...new Set([...attemptResets, ...sessions.map(s => s.reset)])]
  // Use the immediate move's recorded lesson plan, even if the replacement has since moved or been reset.
  const resets = await all<{
    id: string; assignment: string; revisionNumber: number; resetBy: string; resetByName: string; reason: string; resetAt: number; extraAttempts: number; kind: string
    replacement: string | null; toRevision: number | null; kept: number | null; keptTitles: string; reopened: number | null; nextTitle: string | null
  }>(env, `
    SELECT r.id, r.assignment_id AS assignment, v.number AS revisionNumber, r.reset_by AS resetBy, m.name AS resetByName,
      r.reason, r.reset_at AS resetAt, r.extra_attempts AS extraAttempts, r.kind,
      b.id AS replacement, target.number AS toRevision, json_array_length(x.carried_lessons) AS kept,
      json_array_length(x.reopened_lessons) AS reopened, next.title AS nextTitle,
      (SELECT json_group_array(l.title ORDER BY l.position) FROM json_each(x.carried_lessons) k
        JOIN beam_lesson_revisions l ON l.id = k.value AND l.course_revision_id = target.id) AS keptTitles
    FROM beam_assignment_resets r JOIN beam_members m ON m.id = r.reset_by
    JOIN beam_assignments a ON a.id = r.assignment_id JOIN beam_course_revisions v ON v.id = a.course_revision_id
    LEFT JOIN beam_assignment_moves x ON r.kind = 'move' AND a.status = 'replaced' AND x.from_assignment = a.id
      AND x.from_revision = v.id AND x.moved_at = r.reset_at AND x.moved_by = r.reset_by AND x.assessment = 'changed'
    LEFT JOIN beam_assignments b ON b.id = x.assignment_id AND b.course_revision_id = x.to_revision
      AND b.course_id = a.course_id AND b.learner_id = a.learner_id
    LEFT JOIN beam_course_revisions target ON target.id = b.course_revision_id
    LEFT JOIN beam_lesson_revisions next ON next.course_revision_id = target.id AND next.id = json_extract(x.reopened_lessons, '$[0]')
    WHERE r.assignment_id = ? OR r.id IN (SELECT value FROM json_each(?)) ORDER BY r.reset_at, r.rowid`, assignmentId, JSON.stringify(linked))
  if (!resets.length) return []
  // A reset archives the work. A move leaves it on the replaced assignment. Only the first
  // reset can include lessons carried into that assignment; later repeats are new work.
  const lessons = await all<{ reset: string; lesson: string; title: string; completedAt: number | null; sequence: number; carried: number }>(env, `
    SELECT r.id AS reset, l.id AS lesson, l.title,
      (l.id IN (SELECT value FROM json_each(incoming.carried_lessons))
        OR l.id IN (SELECT json_extract(value, '$.id') FROM json_each(a.refresher_json, '$.lessons'))) AS carried,
      CASE r.kind WHEN 'move' THEN p.completed_at ELSE h.completed_at END AS completedAt,
      CASE r.kind WHEN 'move' THEN p.rowid ELSE h.rowid END AS sequence
    FROM beam_assignment_resets r JOIN beam_assignments a ON a.id = r.assignment_id
    JOIN beam_lesson_revisions l ON l.course_revision_id = a.course_revision_id
    LEFT JOIN beam_lesson_progress_history h ON r.kind = 'reset' AND h.reset_id = r.id
      AND h.assignment_id = a.id AND h.lesson_revision_id = l.id
    LEFT JOIN beam_lesson_progress p ON r.kind = 'move' AND p.assignment_id = a.id AND p.lesson_revision_id = l.id
    LEFT JOIN beam_assignment_moves incoming ON incoming.assignment_id = a.id AND incoming.to_revision = a.course_revision_id
      AND incoming.moved_at <= r.reset_at
      AND NOT EXISTS (SELECT 1 FROM beam_assignment_resets prior WHERE prior.assignment_id = a.id AND prior.kind = 'reset'
        AND (prior.reset_at, prior.rowid) < (r.reset_at, r.rowid))
    WHERE r.id IN (SELECT value FROM json_each(?))
      AND (r.kind = 'move' OR l.id NOT IN (SELECT json_extract(value, '$.id') FROM json_each(a.refresher_json, '$.lessons')))
    ORDER BY l.position`, JSON.stringify(resets.map(r => r.id)))
  return resets.map(({ replacement, toRevision, kept, keptTitles, reopened, nextTitle, ...reset }) => {
    const assigned = lessons.filter(row => row.reset === reset.id)
    const done = assigned.filter((row): row is typeof row & { completedAt: number } => row.completedAt !== null && row.completedAt <= reset.resetAt)
    const titles = JSON.parse(keptTitles) as string[]
    // Missing or inconsistent evidence must not read as a learner having done nothing.
    const move = replacement && toRevision !== null && kept === titles.length && kept <= done.length
      && reopened !== null && (!reopened || nextTitle) ? { assignment: replacement, revision: toRevision, kept: titles, reopened } : null
    const available = assigned.length > 0 && (reset.kind === 'reset' || move !== null)
      && !assigned.some(row => row.carried && (row.completedAt === null || row.completedAt > reset.resetAt))
    return {
      ...reset, sessions: sessions.filter(row => row.reset === reset.id),
      lessonProgress: available ? {
        total: assigned.length,
        completedHere: done.filter(row => !row.carried).map(row => row.title),
        carriedIn: done.filter(row => row.carried).map(row => row.title),
        move, nextLesson: move ? nextTitle : assigned[0].title,
      } : null,
      lessons: done.sort((a, b) => a.completedAt - b.completedAt || a.sequence - b.sequence)
        .map(({ lesson, completedAt }) => ({ lesson, completedAt })),
    }
  })
}
