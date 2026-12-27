import { localizedRevision } from './course-locales'
// AUTHOR-010: carrying a published fix to learners in progress. When the named reviewer publishes a revision and moves the
// course's open assignments to it, each earlier assignment ends as replaced and a new one on the new revision records
// the move. A lesson whose title, text and cited source versions are unchanged keeps the learner's completion of it; a
// changed or added lesson is open again. An assessment whose questions and rules are unchanged carries every attempt
// over (a pass stays a pass, numbering and attempt limits continue, a practical waiting for its assessor stays waiting
// and its decision counts on the new assignment); a changed assessment voids the unfinished attempts (a practical
// waiting for a decision, an open timed quiz) under a move entry in the earlier assignment's reset history, kept with
// their evidence, and earlier attempts do not count. Attendance (LIVE-003) follows the assignment through moves.
// Completion binds the revision actually completed (BEAM-09). Finished learners are untouched; when the reviewer marks
// the change material by also reassigning them, they get a new assignment (assignments.ts).
import type { Bindings } from '../auth.server'
import type { Actor } from './actor'
import { all, commit, insist, newId, now, one, stmt, type Row } from './core'
import { insertAssignments } from './assignments'
import { normaliseQuestion, weightOf, type Question } from './question-types'

// Match BEAM-12's ordering when completions have the same recorded time.
export const COMPLETION_ORDER = "c.completed_at DESC, (SELECT max(id) FROM beam_audit WHERE action='completion.record' AND subject=c.id) DESC, c.id DESC"
export const ACTIVE_GRADUATE = "m.employment='active' AND m.erasure_pending=0 AND m.erased_at IS NULL AND o.status='active'"

/** Attempts retain their original assignment and assessment, even when the same assessment moves. */
const history = (assignment: string, boundary = '') => `WITH RECURSIVE chain(id) AS (
  SELECT ${assignment} UNION SELECT m.from_assignment FROM beam_assignment_moves m JOIN chain c ON m.assignment_id = c.id
  WHERE m.assessment = 'unchanged' ${boundary})`
export const ATTEMPT_HISTORY = history('?1')

/** A reset on the receiving assignment ends the carry. When writing a reset, include its own affected rows. */
export const attemptChain = (assignment: string, writingReset?: string) => history(assignment,
  `AND NOT EXISTS (SELECT 1 FROM beam_assignment_resets cut WHERE cut.assignment_id = c.id AND cut.kind = 'reset'${writingReset ? ` AND cut.id != ${writingReset}` : ''})`)
export const ATTEMPT_CHAIN = attemptChain('?1')
export const attemptAssignments = (id: string, writingReset?: string) => `(${attemptChain(id, writingReset)} SELECT id FROM chain)`

const successors = (assignment: string) => `WITH RECURSIVE successors(id) AS (
  SELECT assignment_id FROM beam_assignment_moves WHERE from_assignment = ${assignment} AND assessment = 'unchanged'
  UNION SELECT m.assignment_id FROM beam_assignment_moves m JOIN successors n ON m.from_assignment = n.id WHERE m.assessment = 'unchanged')`

/** Older releases only marked work on the assignment being reset. A recorded reset on a successor also
 * closes the work that came with it. A subsequent change of assessment only voids unfinished work. */
export const laterReset = (assignment: string, unfinished = '1') => `(${successors(assignment)}
  SELECT cut.id FROM beam_assignment_resets cut JOIN successors n ON n.id = cut.assignment_id
  WHERE cut.kind = 'reset' OR ${unfinished} ORDER BY cut.reset_at, cut.rowid LIMIT 1)`
export const attemptReset = (alias: string) => `COALESCE(${alias}.reset_id, ${laterReset(alias + '.assignment_id', alias + ".state = 'awaiting_review'")})`

/** Older moves could leave a second clock running. The later session on the replacement assignment
 * is the one the learner was using. Keep the abandoned session as evidence without scoring it again. */
export const laterSession = (assignment: string) => `(${successors(assignment)}
  SELECT newer.id FROM beam_quiz_sessions newer JOIN successors n ON n.id = newer.assignment_id
  ORDER BY newer.started_at, newer.rowid LIMIT 1)`
export const runningSession = (alias: string) => `${alias}.closed_at IS NULL
  AND ${laterReset(alias + '.assignment_id')} IS NULL AND ${laterSession(alias + '.assignment_id')} IS NULL`

/** A grant and its manager queue must agree. Written work awaiting a decision isn't a failed attempt. */
export const quizExhausted = (assignment: string) => `EXISTS (
  SELECT 1 FROM beam_assessment_revisions s WHERE s.course_revision_id = ${assignment}.course_revision_id
    AND s.max_attempts IS NOT NULL AND (
      SELECT COUNT(*) >= s.max_attempts + ${assignment}.extra_attempts AND COUNT(*) = SUM(t.state = 'scored' AND t.passed = 0)
      FROM beam_attempts t WHERE t.assignment_id IN ${attemptAssignments(assignment + '.id')} AND t.kind = 'quiz' AND t.reset_id IS NULL
    ))`

/** Earlier assignments through every move, for attendance. */
export const MOVE_CHAIN = `WITH RECURSIVE chain(id) AS (SELECT ?1 UNION SELECT m.from_assignment FROM beam_assignment_moves m JOIN chain c ON m.assignment_id = c.id)`

/** Scoring follows unchanged moves to open work. Feedback also needs the assignment after it completes. */
export async function countingAssignment(env: Bindings, assignment: string, { includeCompleted = false } = {}) {
  const row = await one<{ id: string }>(env, `${successors('?1')}
    SELECT id FROM beam_assignments WHERE (id = ?1 OR id IN (SELECT id FROM successors))
      AND (status = 'open' OR (status = 'completed' AND ?2))`, assignment, includeCompleted ? 1 : 0)
  return row?.id ?? null
}

const lessonKey = (lesson: Row) => JSON.stringify([lesson.title, lesson.body, JSON.parse(lesson.source_version_ids), JSON.parse(lesson.blocks_json)])
const ASSESSMENT = 'SELECT questions_json, pass_percent, max_attempts, time_limit_minutes, practical_instructions, assessor_id, draw_count, shuffle, feedback, practical_checklist_json FROM beam_assessment_revisions WHERE course_revision_id = ?'

/** What moving from one revision to another keeps: lessons matched by identical content, and the assessment's fate. */
async function compare(env: Bindings, from: string, to: string) {
  const [before, after, oldAssessment, newAssessment] = await Promise.all([
    all(env, 'SELECT id, title, body, source_version_ids, blocks_json FROM beam_lesson_revisions WHERE course_revision_id = ? ORDER BY position', from),
    all(env, 'SELECT id, title, body, source_version_ids, blocks_json FROM beam_lesson_revisions WHERE course_revision_id = ? ORDER BY position', to),
    one(env, ASSESSMENT, from), one(env, ASSESSMENT, to),
  ])
  const unused = [...before]
  const lessons = after.map(lesson => {
    const index = unused.findIndex(old => lessonKey(old) === lessonKey(lesson))
    const match = index >= 0 ? unused.splice(index, 1)[0] : null
    return { id: lesson.id, title: lesson.title, from: match?.id ?? null }
  })
  const assessment = !oldAssessment && !newAssessment ? 'none' : JSON.stringify(oldAssessment) === JSON.stringify(newAssessment) ? 'unchanged' : 'changed'
  return { lessons, assessment, oldAssessment, newAssessment }
}

export interface Refresher {
  completion: string
  revision: string
  lessons: { id: string; from: string }[]
  questions: string[]
  questionCredit: Record<string, number>
}

export function refresherOf(assignment: Row): Refresher | null {
  return assignment.refresher_json ? JSON.parse(assignment.refresher_json) : null
}

/** Both revisions must use a fixed native quiz as their only assessment. */
async function fixedNativeQuiz(env: Bindings, revision: string, assessment: Row | null) {
  if (!assessment || assessment.draw_count !== null || assessment.practical_instructions || !JSON.parse(assessment.questions_json).length) return false
  return !!await one(env, `SELECT 1 FROM beam_course_revisions r WHERE r.id=?1 AND r.attendance_percent IS NULL
    AND NOT EXISTS (SELECT 1 FROM beam_revision_packages WHERE course_revision_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM beam_revision_xapi WHERE course_revision_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM beam_revision_sequences WHERE course_revision_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM beam_lesson_revisions l, json_each(l.blocks_json) b
      WHERE l.course_revision_id=r.id AND json_extract(b.value,'$.kind')='lti')`, revision)
}

type Graduate = {
  learner: string
  learnerName: string
  completion: string
  revision: string
  revisionNumber: number
  method: string
  assignment: string | null
  pathRevision: string | null
  expiresAt: number | null
  completedLessons: string
  questionCredit: string | null
  quizPoints: string
}

/** Compare each graduate's latest completion directly with the revision being reviewed. */
export async function refresherPreview(env: Bindings, course: string, revision: string, previous: string | null) {
  const after = await one(env, ASSESSMENT, revision)
  const supported = !!previous && !!await one(env, 'SELECT 1 FROM beam_courses WHERE id=? AND retired_at IS NULL', course)
    && await fixedNativeQuiz(env, revision, after)
  const eligible: { learner: string; learnerName: string; revisionNumber: number; pathRevision: string | null; plan: Refresher; lessons: string[]; questions: string[] }[] = []
  const skipped: { learner: string; learnerName: string; reason: 'no_changes' | 'full_course' | 'unearned_quiz_credit' }[] = []
  if (!supported || !after) return { supported, eligible, skipped }
  const newQuestions = JSON.parse(after.questions_json) as Question[]
  const graduates = await all<Graduate>(env, `WITH latest AS (
      SELECT c.*, ROW_NUMBER() OVER (PARTITION BY c.learner_id ORDER BY ${COMPLETION_ORDER}) AS rank
      FROM beam_completions c WHERE c.course_id=?
    ) SELECT c.id AS completion, c.learner_id AS learner, m.name AS learnerName, c.course_revision_id AS revision,
      r.number AS revisionNumber, c.method, c.assignment_id AS assignment, c.expires_at AS expiresAt,
      origin.path_revision_id AS pathRevision,
      (SELECT json_group_array(lesson_revision_id) FROM beam_lesson_progress WHERE assignment_id=c.assignment_id) AS completedLessons,
      json_extract(origin.refresher_json,'$.questionCredit') AS questionCredit,
      (SELECT json_group_object(response.question_id,response.points) FROM beam_responses response
        JOIN beam_attempts attempt ON attempt.id=response.attempt_id
        WHERE attempt.id=json_extract(c.evidence_json,'$.quizAttempt') AND attempt.kind='quiz' AND attempt.passed=1 AND attempt.reset_id IS NULL) AS quizPoints
    FROM latest c JOIN beam_members m ON m.id=c.learner_id JOIN beam_course_revisions r ON r.id=c.course_revision_id
    JOIN oa_operators o ON o.id=m.operator_id LEFT JOIN beam_assignments origin ON origin.id=c.assignment_id
    WHERE c.rank=1 AND c.course_revision_id<>? AND ${ACTIVE_GRADUATE}
      AND NOT EXISTS (SELECT 1 FROM beam_assignments a WHERE a.course_id=c.course_id AND a.learner_id=c.learner_id AND a.status='open')
    ORDER BY m.name, m.id`, course, revision)
  const comparisons = new Map<string, { lessons: Awaited<ReturnType<typeof compare>>['lessons']; changed: Question[]; unchanged: Question[] } | null>()
  const at = now()
  for (const graduate of graduates) {
    const { learner, learnerName, revisionNumber, pathRevision } = graduate
    if (graduate.method !== 'assessed' || !graduate.assignment || (graduate.expiresAt !== null && graduate.expiresAt <= at)) {
      skipped.push({ learner, learnerName, reason: 'full_course' })
      continue
    }
    if (!comparisons.has(graduate.revision)) {
      const compared = await compare(env, graduate.revision, revision)
      const before = compared.oldAssessment
      let difference = null
      if (before && before.pass_percent === after.pass_percent && await fixedNativeQuiz(env, graduate.revision, before)) {
        const oldQuestions = new Map((JSON.parse(before.questions_json) as Question[]).map(question => [question.id, JSON.stringify(normaliseQuestion(question))]))
        const changed: Question[] = [], unchanged: Question[] = []
        for (const question of newQuestions) {
          const same = oldQuestions.get(question.id) === JSON.stringify(normaliseQuestion(question))
          ;(same ? unchanged : changed).push(question)
        }
        difference = { lessons: compared.lessons, changed, unchanged }
      }
      comparisons.set(graduate.revision, difference)
    }
    const difference = comparisons.get(graduate.revision)
    if (!difference) {
      skipped.push({ learner, learnerName, reason: 'full_course' })
      continue
    }
    const done = new Set<string>(JSON.parse(graduate.completedLessons))
    const carried = difference.lessons.flatMap(lesson => lesson.from && done.has(lesson.from) ? [{ id: lesson.id, from: lesson.from }] : [])
    const carriedIds = new Set(carried.map(lesson => lesson.id))
    const lessons = difference.lessons.filter(lesson => !carriedIds.has(lesson.id)).map(lesson => lesson.title)
    if (!lessons.length && !difference.changed.length) {
      skipped.push({ learner, learnerName, reason: 'no_changes' })
      continue
    }
    // A quiz pass alone does not prove the unchanged questions met the pass mark.
    // Carry the points actually earned, including credits from an earlier refresher.
    const points = { ...JSON.parse(graduate.questionCredit ?? '{}'), ...JSON.parse(graduate.quizPoints) }
    const credit = difference.unchanged.flatMap(question => {
      const earned = Object.hasOwn(points, question.id) ? points[question.id] : null
      return typeof earned === 'number' ? [[question.id, earned] as const] : []
    })
    const earned = credit.reduce((sum, [, value]) => sum + value, 0)
    const possible = difference.unchanged.reduce((sum, question) => sum + weightOf(question), 0)
    if (credit.length !== difference.unchanged.length || earned * 100 < possible * after.pass_percent) {
      skipped.push({ learner, learnerName, reason: 'unearned_quiz_credit' })
      continue
    }
    eligible.push({ learner, learnerName, revisionNumber, pathRevision, lessons, questions: difference.changed.map(question => question.prompt),
      plan: { completion: graduate.completion, revision: graduate.revision, lessons: carried, questions: difference.changed.map(question => question.id), questionCredit: Object.fromEntries(credit) } })
  }
  return { supported, eligible, skipped }
}

async function openElsewhere(env: Bindings, course: string, revision: string) {
  return await all(env, "SELECT a.*, m.name AS learner_name, r.number AS revision_number FROM beam_assignments a JOIN beam_members m ON m.id = a.learner_id JOIN beam_course_revisions r ON r.id = a.course_revision_id WHERE a.course_id = ? AND a.status = 'open' AND a.compliance_requirement_id IS NULL AND a.course_revision_id != ? ORDER BY m.name", course, revision)
}

/** One open assignment's move: which lessons it keeps or reopens, and which attempts carry over or are voided. */
async function plan(env: Bindings, assignment: Row, compared: Awaited<ReturnType<typeof compare>>) {
  // A targeted pass cannot satisfy the full quiz on a subsequent ordinary move.
  const assessment = assignment.refresher_json ? 'changed' : compared.assessment
  const done = new Set((await all(env, 'SELECT lesson_revision_id FROM beam_lesson_progress WHERE assignment_id = ?', assignment.id)).map(row => row.lesson_revision_id as string))
  const kept = compared.lessons.filter(lesson => lesson.from && done.has(lesson.from))
  const reopened = compared.lessons.filter(lesson => !(lesson.from && done.has(lesson.from)))
  const attempts = await all(env, `${ATTEMPT_CHAIN}
    SELECT id, state FROM beam_attempts WHERE assignment_id IN (SELECT id FROM chain) AND reset_id IS NULL
    UNION ALL SELECT q.id, 'running' FROM beam_quiz_sessions q WHERE q.assignment_id IN (SELECT id FROM chain) AND ${runningSession('q')}`, assignment.id)
  const voided = assessment === 'changed' ? attempts.filter(attempt => attempt.state === 'awaiting_review' || attempt.state === 'running') : []
  return { kept, reopened, assessment, carried: assessment === 'unchanged' ? attempts : [], voided }
}

/** The reviewer's preview before publishing: who moves and what each keeps, and who has finished an earlier revision. */
export async function movePreview(env: Bindings, actor: Actor, revisionId: string) {
  const revision = await one(env, 'SELECT r.id, r.course_id, c.reviewer_id, c.published_revision_id FROM beam_course_revisions r JOIN beam_courses c ON c.id = r.course_id WHERE r.id = ?', revisionId)
  insist(revision, 'revision_not_found', 404)
  insist(actor.owner || revision.reviewer_id === actor.id, 'named_reviewer_required', 403)
  const cache = new Map<string, Awaited<ReturnType<typeof compare>>>()
  const moves = []
  for (const assignment of await openElsewhere(env, revision.course_id, revision.id)) {
    const target = await localizedRevision(env, revision.id, assignment.learner_id), key = `${assignment.course_revision_id}:${target}`
    if (target === assignment.course_revision_id) continue
    if (!cache.has(key)) cache.set(key, await compare(env, assignment.course_revision_id, target))
    const compared = cache.get(key)!, planned = await plan(env, assignment, compared)
    moves.push({ assignment: assignment.id, learner: assignment.learner_id, learnerName: assignment.learner_name, fromRevision: assignment.revision_number, kept: planned.kept.map(lesson => lesson.title), reopened: planned.reopened.map(lesson => lesson.title), assessment: planned.assessment, attemptsCarried: planned.carried.length, attemptsVoided: planned.voided.length })
  }
  const finished = await all(env, `SELECT DISTINCT m.id AS learner, m.name AS learnerName FROM beam_completions c JOIN beam_members m ON m.id = c.learner_id WHERE c.course_id = ? AND c.course_revision_id != ?
    AND c.learner_id NOT IN (SELECT learner_id FROM beam_assignments WHERE course_id = ? AND status = 'open') ORDER BY m.name`, revision.course_id, revision.id, revision.course_id)
  const { supported, eligible, skipped } = await refresherPreview(env, revision.course_id, revision.id, revision.published_revision_id)
  return { moves, finished, refreshers: { supported, eligible: eligible.map(({ learner, learnerName, revisionNumber, lessons, questions }) => ({ learner, learnerName, revisionNumber, lessons, questions })), skipped } }
}

/** Moves every open assignment of the course on another revision to this one. */
export async function moveOpenAssignments(env: Bindings, actor: Actor, course: string, revision: string) {
  const cache = new Map<string, Awaited<ReturnType<typeof compare>>>()
  let moved = 0
  for (const old of await openElsewhere(env, course, revision)) {
    const target = await localizedRevision(env, revision, old.learner_id), key = `${old.course_revision_id}:${target}`
    if (target === old.course_revision_id) continue
    const number = (await one<{ number: number }>(env, 'SELECT number FROM beam_course_revisions WHERE id=?', target))!.number
    if (!cache.has(key)) cache.set(key, await compare(env, old.course_revision_id, target))
    const compared = cache.get(key)!, planned = await plan(env, old, compared)
    await commit(env, [stmt(env, "UPDATE beam_assignments SET status = 'replaced' WHERE id = ? AND status = 'open'", old.id)], { actor, action: 'assignment.replace', subject: course, detail: { revision: target, replaced: [old.id] } })
    await insertAssignments(env, actor, [{ learner: old.learner_id, course, dueDate: old.due_date, dueTime: old.due_time, timezone: old.timezone, reason: 'revision', pathRevision: old.path_revision_id, prerequisite: old.prerequisite_course_id, renewalDays: old.renewal_days, access: { opensAt: old.access_opens_at, closesAt: old.access_closes_at, rule: old.access_rule } }], 'assignment.revision')
    const fresh = await one(env, "SELECT id FROM beam_assignments WHERE learner_id = ? AND course_id = ? AND status = 'open'", old.learner_id, course)
    if (!fresh) continue
    const at = now(), progress = new Map((await all(env, 'SELECT lesson_revision_id, completed_at FROM beam_lesson_progress WHERE assignment_id = ?', old.id)).map(row => [row.lesson_revision_id as string, row.completed_at as number]))
    const reset = planned.assessment === 'changed' ? newId() : null
    await commit(env, [
      stmt(env, 'INSERT INTO beam_assignment_moves (id, assignment_id, from_assignment, from_revision, to_revision, assessment, carried_lessons, reopened_lessons, voided_attempts, moved_by, moved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', newId(), fresh.id, old.id, old.course_revision_id, target, planned.assessment,
        JSON.stringify(planned.kept.map(lesson => lesson.id)), JSON.stringify(planned.reopened.map(lesson => lesson.id)), JSON.stringify(planned.voided.map(attempt => attempt.id)), actor.id, at),
      ...planned.kept.map(lesson => stmt(env, 'INSERT OR IGNORE INTO beam_lesson_progress (assignment_id, lesson_revision_id, completed_at) VALUES (?, ?, ?)', fresh.id, lesson.id, progress.get(lesson.from!))),
      ...(reset ? [
        stmt(env, "INSERT INTO beam_assignment_resets (id, assignment_id, reset_by, reason, reset_at, extra_attempts, kind) VALUES (?, ?, ?, ?, ?, 0, 'move')", reset, old.id, actor.id, `Moved to revision ${number}; the assessment changed`, at),
        stmt(env, `UPDATE beam_attempts SET reset_id = ? WHERE assignment_id IN ${attemptAssignments('?')} AND reset_id IS NULL AND state = 'awaiting_review'`, reset, old.id),
        stmt(env, `UPDATE beam_quiz_sessions SET closed_at = ?, close_reason = 'reset' WHERE assignment_id IN ${attemptAssignments('?')} AND closed_at IS NULL`, at, old.id),
      ] : old.extra_attempts ? [stmt(env, 'UPDATE beam_assignments SET extra_attempts = ? WHERE id = ?', old.extra_attempts, fresh.id)] : []),
    ], { actor, action: 'assignment.move', subject: fresh.id, detail: { from: old.id, fromRevision: old.course_revision_id, toRevision: target, kept: planned.kept.length, reopened: planned.reopened.length, assessment: planned.assessment, carried: planned.carried.length, voided: planned.voided.map(attempt => attempt.id) } })
    moved++
  }
  return moved
}

/** The moves that brought an assignment to its revision, newest last, for its page. */
export async function movesOf(env: Bindings, assignment: string) {
  const rows = await all(env, `${MOVE_CHAIN} SELECT m.assignment_id AS assignment, m.from_assignment AS fromAssignment, f.number AS fromRevision, t.number AS toRevision, m.assessment, m.carried_lessons AS kept, m.reopened_lessons AS reopened, m.voided_attempts AS voided, b.name AS movedByName, m.moved_at AS movedAt
    FROM beam_assignment_moves m JOIN beam_course_revisions f ON f.id = m.from_revision JOIN beam_course_revisions t ON t.id = m.to_revision JOIN beam_members b ON b.id = m.moved_by WHERE m.assignment_id IN (SELECT id FROM chain) ORDER BY m.moved_at`, assignment)
  return rows.map(row => ({ ...row, kept: JSON.parse(row.kept), reopened: JSON.parse(row.reopened), voided: JSON.parse(row.voided) }) as Row)
}
