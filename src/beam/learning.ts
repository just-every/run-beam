import { portalCompletionCandidate, portalQualification, type PortalLearner, type PortalCompletionCandidate } from './portal-completion'
import { revisionSequence } from './microlearning'
import { packageRequirements } from './packages/runtime'
import { alternativeFor, lessonsForScormRoute, scormAlternatives, type ScormRoute } from './packages/alternatives'
import { xapiRequirements } from './packages/xapi-launch'
import { ltiRequirements } from './lti-requirements'
// Flows 6-9: learners resume lessons, take deterministic quizzes and submit
// practical evidence; completion is recorded only when every requirement of the
// exact assigned revision is met, and is bound to that revision.
import { completionNotifications, pendingEvidenceNotifications } from './notification-delivery'
import { ATTEMPT_HISTORY, MOVE_CHAIN, attemptReset, countingAssignment, movesOf, refresherOf, runningSession } from './moves'
import { attendanceRecords, keepsRoster } from './attendance'
import type { Bindings } from '../auth.server'
import { accessView, requireAccess } from './access'
import { isManager, requireRole, type Actor } from './actor'
import { revisionDetail, type Question } from './courses'
import { SCORING_RULE, drawQuestions, presentQuestion, weightOf, type Answer } from './question-types'
import { BeamError, all, auditVia, commit, insist, newId, now, one, sha256Hex, stmt, type Row } from './core'
import { serve, store } from './files'
import { Input } from './input'
import { openSecret, sealSecret } from './integration-secrets'
import { requireBusiness } from './people'
import { resetHistory } from './resets'
import { AWAITING_GRADING, type Accommodation, accommodationFor, closeSession, deadlineFor, extraMinutes, openSession, refuseLate, responseRows, retryDecision, savedAnswers, score, selectionsFrom, sessionQuestions, tally, upsertAnswers } from './timing'
import { addMonths, DAY, localDate, zonedInstant } from './time'
import { inScope, manages } from './scope'
import { sharesFile } from './auditors'
import { dueExceptions } from './assignments'
import { assignmentExceptions } from './exceptions'
import { followOn } from './automation'
import { prerequisiteCompleted } from './due-rules'
import { surveyState } from './survey'
import type { Block } from './media'
import { assertMicrosoftSources } from './microsoft/rights'
import { sourceFile } from './sources'

export async function loadAssignment(env: Bindings, actor: Actor, id: string, { manage = false } = {}) {
  const assignment = await one(env, `SELECT a.*, r.title AS course_title, r.scorm_alternatives_json, p.number AS newer_revision
    FROM beam_assignments a JOIN beam_course_revisions r ON r.id = a.course_revision_id
    JOIN beam_courses c ON c.id = a.course_id
    LEFT JOIN beam_course_revisions p ON p.id = c.published_revision_id AND a.status = 'open' AND p.id != r.id
      AND NOT EXISTS (SELECT 1 FROM beam_course_locales l WHERE l.revision_id = r.id AND l.base_revision_id = p.id)
    WHERE a.id = ?`, id)
  // Another learner's assignment is indistinguishable from a missing one.
  if (!assignment || !(assignment.learner_id === actor.id || (manage && manages(actor, assignment.learner_id, 'enrollment', 'people')))) throw new BeamError('not_found', 404)
  return assignment
}

export async function prerequisiteMet(env: Bindings, assignment: any) {
  if (!assignment.prerequisite_course_id) return true
  return !!await one(env, 'SELECT 1 FROM beam_completions WHERE learner_id = ? AND course_id = ? AND (expires_at IS NULL OR expires_at > ?)', assignment.learner_id, assignment.prerequisite_course_id, now())
}

async function progress(env: Bindings, assignment: any) {
  const content = await revisionDetail(env, assignment.course_revision_id)
  const done = new Set((await all<{ lesson_revision_id: string }>(env, 'SELECT lesson_revision_id FROM beam_lesson_progress WHERE assignment_id = ?', assignment.id)).map(row => row.lesson_revision_id))
  const refresher = refresherOf(assignment)
  const carriedLessons = new Set(refresher?.lessons.map(lesson => lesson.id))
  const route = assignment.scorm_route as ScormRoute | null
  const waitingForRoute = assignment.status === 'open' && content.scormAlternatives.length > 0 && !route
  const requiredLessons = waitingForRoute ? [] : lessonsForScormRoute(content.lessons, content.scormAlternatives, route)
  const lessons = requiredLessons.filter(lesson => !carriedLessons.has(lesson.id) || !done.has(lesson.id))
  // Attempts closed by a reset (LEARN-019) stay as history and no longer count.
  // AUTHOR-010: attempts of earlier assignments moved here with an unchanged assessment count too.
  const recorded = await all(env, `${ATTEMPT_HISTORY}
    SELECT t.id, t.assignment_id AS assignment, t.assessment_revision_id AS assessmentRevision, r.id AS revision, r.number AS revisionNumber, r.title AS courseTitle,
      t.kind, t.number, t.submitted_at AS submittedAt, t.score, t.max_score AS maxScore, t.passed, t.scoring_rule AS scoringRule, t.retry_decision AS retryDecision, t.state, t.evidence_text AS evidenceText, t.attachment_id AS attachment, ${attemptReset('t')} AS reset, t.close_reason AS closeReason
    FROM beam_attempts t JOIN beam_assessment_revisions s ON s.id = t.assessment_revision_id JOIN beam_course_revisions r ON r.id = s.course_revision_id
    WHERE t.assignment_id IN (SELECT id FROM chain) ORDER BY t.submitted_at, t.rowid`, assignment.id)
  const attempts = recorded.filter(attempt => !attempt.reset), earlier = recorded.filter(attempt => attempt.reset)
  const nextNumber = (kind: string) => recorded.filter(attempt => attempt.kind === kind).length + 1
  const assessment = content.assessment
  if (refresher && assessment) {
    const questions = new Set(refresher.questions)
    assessment.questions = assessment.questions.filter(question => questions.has(question.id))
  }
  const quizAttempts = attempts.filter(attempt => attempt.kind === 'quiz')
  const allowed = assessment?.max_attempts ? assessment.max_attempts + assignment.extra_attempts : 0
  return {
    content, done, lessons, requiredLessons, route, refresher, attempts, earlier, nextNumber,
    lessonsComplete: !waitingForRoute && requiredLessons.every(lesson => done.has(lesson.id)),
    quizRequired: !!assessment && assessment.questions.length > 0,
    quizPassed: quizAttempts.some(attempt => attempt.passed === 1),
    // LEARN-001: a quiz attempt with written answers waits for the named assessor before another can start.
    quizGrading: quizAttempts.some(attempt => attempt.state === 'awaiting_review'),
    quizAttemptsLeft: Math.max(0, allowed - quizAttempts.length),
    practicalRequired: !!assessment?.practical_instructions,
    practicalAccepted: attempts.some(attempt => attempt.kind === 'practical' && attempt.state === 'accepted'),
    practicalPending: attempts.some(attempt => attempt.kind === 'practical' && attempt.state === 'awaiting_review'),
    resumeLesson: lessons.find(lesson => lesson.id === assignment.last_lesson_id && !done.has(lesson.id)) ?? lessons.find(lesson => !done.has(lesson.id)) ?? null,
    attendance: await attendanceState(env, assignment.id, content.revision.attendance_percent),
  }
}

/** SCORM sequencing can treat a substituted prerequisite as satisfied after its lessons and quiz pass. */
export async function satisfiedScormAlternatives(env: Bindings, assignment: Row, packageId: string) {
  const state = await progress(env, assignment)
  return new Set(state.quizPassed ? state.content.scormAlternatives
    .filter(alternative => alternative.package === packageId && alternative.lessons.every(lesson => state.done.has(lesson)))
    .map(alternative => alternative.sco) : [])
}

export async function chooseScormRoute(env: Bindings, actor: Actor, input: Input) {
  insist(!actor.agent && !actor.viewAs, 'human_session_required', 403)
  const assignment = await loadAssignment(env, actor, input.text('assignment'))
  const route = input.text('route')
  insist(route === 'scorm' || route === 'native_alternative', 'invalid_scorm_route')
  insist(scormAlternatives(assignment.scorm_alternatives_json).length, 'scorm_alternative_not_available', 409)
  if (assignment.status !== 'open' && assignment.scorm_route === route) return { route }
  insist(assignment.status === 'open', 'assignment_closed', 409)
  requireAccess(assignment)
  insist(await prerequisiteMet(env, assignment), 'prerequisite_incomplete', 409)
  const results = await env.DB.batch([
    stmt(env, "UPDATE beam_assignments SET scorm_route=? WHERE id=? AND status='open' AND scorm_route IS NULL", route, assignment.id),
    stmt(env, "INSERT INTO beam_audit(at,actor,action,subject,detail) SELECT ?,?,'package.route',?,? WHERE changes()=1",
      now(), actor.id, assignment.id, JSON.stringify({ route, revision: assignment.course_revision_id })),
  ])
  insist(results[0].meta.changes === 1 || (await loadAssignment(env, actor, assignment.id)).scorm_route === route, 'scorm_route_already_chosen', 409)
  // A moved assignment may already have qualifying lessons and quiz evidence.
  if (route === 'native_alternative') await tryComplete(env, actor, assignment.id)
  return { route }
}

/** LIVE-003: a current record for any session on the assignment can meet its attendance requirement: a "complete"
 * decision with at least the revision's share of that session's scheduled minutes. Show the latest record if none qualifies. */
export async function attendanceState(env: Bindings, assignment: string, percent: number | null) {
  if (percent === null) return { required: null, met: true, record: null }
  const evidence = await one(env, `${MOVE_CHAIN}
    SELECT t.id, t.session_id AS session, t.status, t.minutes, t.decision, s.minutes * s.meetings AS scheduled,
      (t.decision = 'complete' AND t.minutes * 100 >= ?2 * s.minutes * s.meetings) AS qualifies
    FROM beam_attendance t JOIN beam_sessions s ON s.id = t.session_id
    WHERE t.assignment_id IN (SELECT id FROM chain) AND t.superseded_at IS NULL
    ORDER BY qualifies DESC, t.recorded_at DESC, t.rowid DESC LIMIT 1`, assignment, percent)
  if (!evidence) return { required: percent, record: null, met: false }
  const { qualifies, ...record } = evidence
  return { required: percent, record, met: !!qualifies }
}

/** LEARN-001: the questions the next quiz attempt asks, drawn from the revision's bank for this assignment and attempt
 * number (question-types.ts drawQuestions), so the same attempt always shows the same questions. */
export function nextQuestions(assignment: Row, assessment: Row & { questions: Question[] }, number: number) {
  return drawQuestions(assessment.questions, { draw: assessment.draw_count ?? null, shuffle: assessment.shuffle === 1 }, `${assignment.id}:${number}`)
}

/** LEARN-018: a timed attempt past its deadline is closed at the deadline and scored from its saved answers. */
export async function closeExpired(env: Bindings, actor: Actor, assignmentId: string) {
  const session = await openSession(env, assignmentId)
  if (!session || now() < session.deadline) return
  // A timeout may be noticed from the original assignment or a report long after the learner moved.
  const current = await countingAssignment(env, session.assignment_id)
  const assignment = (await one(env, 'SELECT * FROM beam_assignments WHERE id = ?', current ?? session.assignment_id))!
  const state = await progress(env, assignment)
  const assessment = state.content.assessment!
  const closed = await closeSession(env, session, assessment.questions, assessment.pass_percent, state.quizAttemptsLeft, 'expired', session.deadline, assignment.learner_id)
  if (closed?.passed && assignment.status === 'open') await tryComplete(env, { ...actor, id: assignment.learner_id }, assignment.id)
  if (closed && !closed.passed && !closed.pending && current) await followOn(env, 'failure', { assignment: assignment.id })
}

/** Closes every expired timed attempt, so reports count them as the attempts they are. */
export async function closeAllExpired(env: Bindings, actor: Actor) {
  for (const row of await all<{ assignment_id: string }>(env, `SELECT q.assignment_id FROM beam_quiz_sessions q WHERE q.deadline <= ? AND ${runningSession('q')}`, now())) await closeExpired(env, actor, row.assignment_id)
}

export async function assignmentView(env: Bindings, actor: Actor, id: string) {
  await loadAssignment(env, actor, id, { manage: true })
  // A read-only view (ORG-012) never scores an expired timed quiz; the learner's or a manager's next request does.
  if (!actor.viewAs) await closeExpired(env, actor, id)
  const assignment = await loadAssignment(env, actor, id, { manage: true })
  const state = await progress(env, assignment)
  const timed = state.quizRequired ? await timedView(env, assignment, state.content.assessment!) : null
  const learner = assignment.learner_id === actor.id
  const assessment = state.content.assessment
  const session = timed?.session ? await openSession(env, assignment.id) : null
  const asked = !state.quizRequired ? [] : session ? sessionQuestions(session, assessment!.questions) : nextQuestions(assignment, assessment!, state.nextNumber('quiz'))
  const completion = await one(env, 'SELECT c.*, k.id AS certificate FROM beam_completions c LEFT JOIN beam_certificates k ON k.completion_id = c.id WHERE c.assignment_id = ?', id)
  const compliance = assignment.compliance_requirement_id ? await one<{ state: string; minutes: number; interactive: number }>(env,
    `SELECT p.state,r.minutes,r.interactive FROM beam_compliance_requirements r JOIN beam_compliance_programs p ON p.id=r.program_id
     WHERE r.id=?`, assignment.compliance_requirement_id) : null
  // Outside the access window (AUTO-009) the lesson text and quiz questions are not served; records stay readable.
  const access = await accessView(env, assignment), launchable = access.state === 'open'
  const history = learner || isManager(actor)
    ? await resetHistory(env, assignment.id, state.earlier.map(attempt => attempt.reset), !!assessment?.time_limit_minutes)
    : []
  return {
    access,
    assignment: { id: assignment.id, course: assignment.course_id, courseTitle: assignment.course_title, revision: assignment.course_revision_id, revisionNumber: state.content.revision.number, status: assignment.status, dueDate: assignment.due_date, dueTime: assignment.due_time, timezone: assignment.timezone, dueAt: assignment.due_at, reason: assignment.reason, learner: assignment.learner_id, assignedBy: assignment.assigned_by, pathRevision: assignment.path_revision_id },
    compliance,
    newerRevision: assignment.newer_revision,
    blocked: !await prerequisiteMet(env, assignment),
    prerequisite: assignment.prerequisite_course_id,
    lessons: state.lessons.map(lesson => launchable ? { ...lesson, completed: state.done.has(lesson.id) } : { id: lesson.id, position: lesson.position, title: lesson.title, completed: state.done.has(lesson.id) }),
    refresher: state.refresher ? { completion: state.refresher.completion, revision: state.refresher.revision } : null,
    resumeLesson: state.resumeLesson?.id ?? null,
    learningStarted: state.done.size > 0 || !!assignment.last_lesson_id,
    lessonsComplete: state.lessonsComplete,
    microlearning: !!await revisionSequence(env, assignment.course_revision_id),
    packages: await packageRequirements(env, assignment),
    scormRoute: state.route,
    scormAlternatives: state.content.scormAlternatives,
    xapiActivities: await xapiRequirements(env, assignment),
    externalTools: await ltiRequirements(env, assignment),
    quiz: state.quizRequired ? { passPercent: assessment!.pass_percent, attemptsLeft: state.quizAttemptsLeft, passed: state.quizPassed, grading: state.quizGrading, bank: assessment!.questions.length, draw: assessment!.draw_count ?? null, shuffle: assessment!.shuffle === 1, feedback: assessment!.feedback ?? 'attempt', points: asked.reduce((sum, question) => sum + weightOf(question), 0), questions: (launchable ? asked : []).map(presentQuestion), ...timed! } : null,
    attendance: state.attendance.required === null ? null : { percent: state.attendance.required, met: state.attendance.met, record: state.attendance.record },
    survey: await surveyState(env, assignment.id, state.content.survey),
    practical: state.practicalRequired ? { instructions: assessment!.practical_instructions, assessor: assessment!.assessor_id, checklist: launchable ? assessment!.checklist : [], accepted: state.practicalAccepted, pending: state.practicalPending } : null,
    attempts: learner || isManager(actor) ? state.attempts : [],
    // LIVE-003: attendance records and their amendments, like attempts, for the learner and their managers.
    attendanceRecords: learner || isManager(actor) ? await attendanceRecords(env, assignment.id) : [],
    // Everything before each reset, marked with who reset it and why.
    resets: history.map(reset => ({
      ...reset, attempts: state.earlier.filter(attempt => attempt.reset === reset.id)
        .map(attempt => ({ ...attempt, closedByReset: attempt.state === 'awaiting_review' }) as Row),
    })),
    // AUTHOR-010: the moves that brought this assignment to its revision.
    moves: await movesOf(env, assignment.id),
    // A bookmark points to its own history. Only an explicit move links it to a successor.
    movedTo: assignment.status === 'replaced' ? await one(env, `WITH RECURSIVE next(id) AS (
      SELECT assignment_id FROM beam_assignment_moves WHERE from_assignment = ? UNION SELECT m.assignment_id FROM beam_assignment_moves m JOIN next n ON n.id = m.from_assignment
    ) SELECT a.id, r.title, r.number AS revisionNumber FROM next n JOIN beam_assignments a ON a.id = n.id JOIN beam_course_revisions r ON r.id = a.course_revision_id WHERE a.status != 'replaced'`, id) : null,
    // ORG-004: every due-date exception, with the earlier due date, who approved it and why.
    dueExceptions: await dueExceptions(env, assignment.id),
    // AUTO-006: blockers the learner reported and every deferral or exemption, kept after they end.
    ...await assignmentExceptions(env, assignment.id),
    completion: completion ? { id: completion.id, method: completion.method, completedAt: completion.completed_at, expiresAt: completion.expires_at, certificate: completion.certificate, revision: completion.course_revision_id, assessmentRevision: completion.assessment_revision_id, scormRoute: JSON.parse(completion.evidence_json).scormRoute ?? null } : null,
  }
}

/** The time limit, the open attempt's clock and saved answers, and the accommodation that would apply to a new attempt. */
interface TimedView { timeLimitMinutes: number | null; extraMinutes: number; accommodation: Accommodation | null; session: { id: string; startedAt: number; deadline: number; timeLimitMinutes: number; extraMinutes: number; accommodation: Accommodation | null; answers: Record<string, Answer> } | null }

async function timedView(env: Bindings, assignment: Row, assessment: Row): Promise<TimedView> {
  const limit = assessment.time_limit_minutes as number | null
  if (!limit) return { timeLimitMinutes: null, extraMinutes: 0, session: null, accommodation: null }
  const [session, accommodation] = await Promise.all([openSession(env, assignment.id), accommodationFor(env, assignment.learner_id, assignment.course_id)])
  return {
    timeLimitMinutes: limit, accommodation, extraMinutes: extraMinutes(limit, accommodation),
    session: session ? { id: session.id, startedAt: session.started_at, deadline: session.deadline, timeLimitMinutes: session.time_limit_minutes, extraMinutes: session.extra_minutes, accommodation: session.accommodation_json ? JSON.parse(session.accommodation_json) : null, answers: Object.fromEntries(await savedAnswers(env, session.id)) } : null,
  }
}

async function learnerAssignment(env: Bindings, actor: Actor, input: Input) {
  await closeExpired(env, actor, (await loadAssignment(env, actor, input.text('assignment'))).id)
  const assignment = await loadAssignment(env, actor, input.text('assignment'))
  insist(assignment.status === 'open', 'assignment_closed', 409)
  requireAccess(assignment)
  insist(await prerequisiteMet(env, assignment), 'prerequisite_incomplete', 409)
  insist(assignment.scorm_route || !scormAlternatives(assignment.scorm_alternatives_json).length, 'scorm_route_required', 409)
  return assignment
}

export async function lessonVideoCheckpoints(env: Bindings, assignment: string, lesson: string) {
  const rows = await all<{ block_position: number; position_ms: number }>(env,
    'SELECT block_position, position_ms FROM beam_video_checkpoints WHERE assignment_id=? AND lesson_revision_id=?', assignment, lesson)
  return new Map(rows.map(row => [row.block_position, row.position_ms]))
}

async function assignedVideo(env: Bindings, actor: Actor, assignmentId: string, lesson: string, block: number) {
  insist(!actor.viewAs && !actor.agent && !actor.app, 'human_session_required', 403)
  const assignment = await loadAssignment(env, actor, assignmentId)
  insist(assignment.status === 'open' || assignment.status === 'completed', 'assignment_closed', 403)
  requireAccess(assignment)
  insist(await prerequisiteMet(env, assignment), 'prerequisite_incomplete', 403)
  const alternatives = scormAlternatives(assignment.scorm_alternatives_json)
  const route = assignment.scorm_route as ScormRoute | null
  insist(assignment.status === 'completed' || route || !alternatives.length, 'scorm_route_required', 409)
  insist(lessonsForScormRoute([{ id: lesson }], alternatives, route).length, 'not_found', 404)
  const row = await one<{ blocks_json: string }>(env,
    'SELECT blocks_json FROM beam_lesson_revisions WHERE id=? AND course_revision_id=?', lesson, assignment.course_revision_id)
  const video = row && (JSON.parse(row.blocks_json) as Block[])[block]
  insist(video && video.kind === 'video' && video.source, 'not_found', 404)
  return { assignment, source: video.source }
}

export async function lessonVideoFile(env: Bindings, actor: Actor, assignment: string, lesson: string, block: number, request: Request) {
  const { source } = await assignedVideo(env, actor, assignment, lesson, block)
  const response = await sourceFile(env, actor, source, false, request.method === 'GET' ? request.headers.get('range') : null)
  return request.method === 'HEAD' ? new Response(null, response) : response
}

/** LEARN-006: a private playhead for one immutable video block. It carries no completion evidence. */
export async function saveVideoCheckpoint(env: Bindings, actor: Actor, input: Input) {
  const lesson = input.text('lesson'), block = input.integer('block', { max: 59 })!
  const position = input.integer('positionMs', { max: Number.MAX_SAFE_INTEGER })!
  const resets = input.integer('resets', { max: Number.MAX_SAFE_INTEGER })!
  const writer = input.text('writer', { max: 36 })
  const sequence = input.integer('sequence', { min: 1, max: Number.MAX_SAFE_INTEGER })!
  const { assignment, source } = await assignedVideo(env, actor, input.text('assignment'), lesson, block)
  insist(assignment.status === 'open', 'assignment_closed', 409)
  await assertMicrosoftSources(env, source)
  const at = now()
  const [saved] = await env.DB.batch([
    stmt(env, `INSERT INTO beam_video_checkpoints (assignment_id, lesson_revision_id, block_position, position_ms, sample_writer, sample_sequence)
      SELECT a.id, ?, ?, ?, ?, ? FROM beam_assignments a
      JOIN beam_members m ON m.id=a.learner_id JOIN oa_operators o ON o.id=m.operator_id
      WHERE a.id=? AND a.learner_id=? AND a.status='open' AND a.course_revision_id=?
        AND (a.access_opens_at IS NULL OR a.access_opens_at<=?) AND (a.access_closes_at IS NULL OR a.access_closes_at>?)
        AND (a.prerequisite_course_id IS NULL OR EXISTS (
          SELECT 1 FROM beam_completions c WHERE c.learner_id=a.learner_id AND c.course_id=a.prerequisite_course_id
          AND (c.expires_at IS NULL OR c.expires_at>?)))
        AND m.erasure_pending=0 AND m.erased_at IS NULL AND o.status='active'
        AND (SELECT COUNT(*) FROM beam_assignment_resets r WHERE r.assignment_id=a.id)=?
      ON CONFLICT (assignment_id, lesson_revision_id, block_position) DO UPDATE
        SET position_ms=excluded.position_ms, sample_writer=excluded.sample_writer, sample_sequence=excluded.sample_sequence
        WHERE beam_video_checkpoints.sample_writer IS NOT excluded.sample_writer
          OR beam_video_checkpoints.sample_sequence<=excluded.sample_sequence`,
    lesson, block, position, writer, sequence, assignment.id, actor.id, assignment.course_revision_id, at, at, at, resets),
    stmt(env, `UPDATE beam_assignments SET last_lesson_id=? WHERE id=? AND changes()=1
      AND NOT EXISTS (SELECT 1 FROM beam_lesson_progress WHERE assignment_id=? AND lesson_revision_id=?)`,
    lesson, assignment.id, assignment.id, lesson),
  ])
  insist(saved.meta.changes === 1, 'assignment_changed', 409)
  return { positionMs: position }
}

export async function completeLesson(env: Bindings, actor: Actor, input: Input) {
  const existing = await loadAssignment(env, actor, input.text('assignment'))
  requireAccess(existing)
  const lesson = input.text('lesson')
  const saved = await one(env, 'SELECT 1 FROM beam_lesson_progress WHERE assignment_id=? AND lesson_revision_id=?', existing.id, lesson)
  if (saved) {
    const { lessons } = await progress(env, existing)
    const index = lessons.findIndex(row => row.id === lesson)
    insist(index >= 0, 'lesson_not_found', 404)
    return { next: lessons[index + 1]?.id ?? null, completion: existing.status === 'open' ? await tryComplete(env, actor, existing.id) : await one(env, 'SELECT * FROM beam_completions WHERE assignment_id=?', existing.id) }
  }
  const assignment = await learnerAssignment(env, actor, input)
  const { lessons } = await progress(env, assignment)
  const index = lessons.findIndex(candidate => candidate.id === lesson)
  insist(index >= 0, 'lesson_not_found', 404)
  const next = lessons[index + 1]?.id ?? null
  await commit(env, [
    stmt(env, 'INSERT OR IGNORE INTO beam_lesson_progress (assignment_id, lesson_revision_id, completed_at) VALUES (?, ?, ?)', assignment.id, lesson, now()),
    stmt(env, 'UPDATE beam_assignments SET last_lesson_id = ? WHERE id = ?', next, assignment.id),
  ], { actor, action: 'lesson.complete', subject: assignment.id, detail: { lesson } })
  const completion = await tryComplete(env, actor, assignment.id)
  return { next, completion }
}

/** Starts a timed quiz attempt on the server, or returns the one already running: leaving the page never stops its clock. */
export async function startQuiz(env: Bindings, actor: Actor, input: Input) {
  const assignment = await learnerAssignment(env, actor, input)
  const state = await quizState(env, assignment)
  const assessment = state.content.assessment!
  insist(assessment.time_limit_minutes, 'quiz_not_timed', 409)
  const running = await openSession(env, assignment.id)
  if (running) return { id: running.id, startedAt: running.started_at, deadline: running.deadline, resumed: true }
  const accommodation = await accommodationFor(env, assignment.learner_id, assignment.course_id)
  const extra = extraMinutes(assessment.time_limit_minutes, accommodation)
  const id = newId(), at = now(), deadline = deadlineFor(at, assessment.time_limit_minutes, extra)
  const asked = nextQuestions(assignment, assessment, state.nextNumber('quiz')).map(question => question.id)
  await commit(env, [stmt(env, 'INSERT INTO beam_quiz_sessions (id, assignment_id, assessment_revision_id, started_at, deadline, time_limit_minutes, extra_minutes, accommodation_json, question_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, assignment.id, assessment.id, at, deadline, assessment.time_limit_minutes, extra, accommodation ? JSON.stringify(accommodation) : null, JSON.stringify(asked))],
    { actor, action: 'quiz.start', subject: id, detail: { assignment: assignment.id, timeLimitMinutes: assessment.time_limit_minutes, extraMinutes: extra, accommodation: accommodation?.id ?? null, deadline } })
  return { id, startedAt: at, deadline, resumed: false }
}

/** Saves answers into the running timed attempt; after its deadline they are refused. */
export async function saveQuizAnswers(env: Bindings, actor: Actor, input: Input) {
  const assignment = await learnerAssignment(env, actor, input)
  const state = await quizState(env, assignment)
  const session = await openSession(env, assignment.id) ?? await refuseLate(env, assignment.id)
  const selections = selectionsFrom(sessionQuestions(session, state.content.assessment!.questions), input, { onlyPresent: true })
  const at = now()
  insist(at < session.deadline, 'time_expired', 409, { closedAt: session.deadline })
  if (selections.size) await env.DB.batch(upsertAnswers(env, session.id, selections, at))
  return { id: session.id, saved: selections.size, deadline: session.deadline }
}

async function quizState(env: Bindings, assignment: Row) {
  const state = await progress(env, assignment)
  insist(state.quizRequired, 'no_quiz', 409)
  insist(state.lessonsComplete, 'lessons_incomplete', 409)
  insist(!state.quizPassed, 'quiz_already_passed', 409)
  insist(!state.quizGrading, 'attempt_awaiting_grading', 409)
  insist(state.quizAttemptsLeft > 0, 'no_attempts_remaining', 409)
  return state
}

export async function submitQuiz(env: Bindings, actor: Actor, input: Input) {
  const assignment = await learnerAssignment(env, actor, input)
  const state = await quizState(env, assignment)
  const assessment = state.content.assessment!
  if (assessment.time_limit_minutes) {
    // A timed attempt scores what was saved into it, with these last answers saved first while time remains.
    const session = await openSession(env, assignment.id) ?? await refuseLate(env, assignment.id)
    const selections = selectionsFrom(sessionQuestions(session, assessment.questions), input, { onlyPresent: true })
    const at = now()
    insist(at < session.deadline, 'time_expired', 409, { closedAt: session.deadline })
    if (selections.size) await env.DB.batch(upsertAnswers(env, session.id, selections, at))
    const closed = await closeSession(env, session, assessment.questions, assessment.pass_percent, state.quizAttemptsLeft, 'submitted', at, actor.id)
    insist(closed, 'time_expired', 409)
    if (!closed.passed && !closed.pending) await followOn(env, 'failure', { assignment: assignment.id })
    return { ...closed, completion: await tryComplete(env, actor, assignment.id) }
  }
  const number = state.nextNumber('quiz')
  const asked = nextQuestions(assignment, assessment, number)
  const attempt = untimedAttempt(env, assignment, assessment, number, state.quizAttemptsLeft, asked, selectionsFrom(asked, input))
  await commit(env, attempt.writes, { actor, action: 'quiz.attempt', subject: attempt.result.id, detail: attempt.audit })
  const completion = await tryComplete(env, actor, assignment.id)
  // AUTO-005: an attempt that leaves no attempts runs the course's failure rules; it never becomes a pass.
  if (!attempt.result.passed && !attempt.result.pending) await followOn(env, 'failure', { assignment: assignment.id })
  return { ...attempt.result, completion }
}

function untimedAttempt(env: Bindings, assignment: Row, assessment: Row, number: number, attemptsLeft: number, asked: Question[], selections: Map<string, Answer>) {
  const responses = score(asked, selections)
  const { points, max, percent, passed, pending } = tally(responses, assessment.pass_percent)
  const decision = pending ? AWAITING_GRADING : retryDecision(passed, attemptsLeft - 1)
  const id = newId()
  return {
    writes: [
      stmt(env, "INSERT INTO beam_attempts (id, assignment_id, assessment_revision_id, kind, number, submitted_at, score, max_score, passed, scoring_rule, retry_decision, state, question_ids_json) VALUES (?, ?, ?, 'quiz', ?, ?, ?, ?, ?, ?, ?, ?, ?)", id, assignment.id, assessment.id, number, now(), points, max, pending ? null : passed ? 1 : 0, `${SCORING_RULE}; pass at ${assessment.pass_percent}%`, decision, pending ? 'awaiting_review' : 'scored', JSON.stringify(asked.map(question => question.id))),
      ...responseRows(env, id, responses),
    ],
    audit: { assignment: assignment.id, points, of: max, passed, pending },
    result: { id, number, score: points, maxScore: max, percent, passed, pending, retryDecision: decision },
  }
}

interface OfflineTicket {
  id: string
  assignment: string
  learner: string
  revision: string
  resetCount: number
  expiresAt: number
  quiz: { assessment: string; number: number } | null
}
interface OfflineReceipt { payload_hash: string; attempt_id: string | null }
const offlinePurpose = (env: Bindings) => `beam-offline-v1:${env.AUTH_ORIGIN}`
const resetCount = async (env: Bindings, id: string) =>
  (await one<{ total: number }>(env, 'SELECT count(*) AS total FROM beam_assignment_resets WHERE assignment_id = ?', id))!.total
// Use the same transaction-time admission for evidence and the completion it can trigger.
const OFFLINE_ADMISSION = `FROM beam_assignments a JOIN beam_members m ON m.id=a.learner_id JOIN oa_operators o ON o.id=m.operator_id
  WHERE a.id=? AND a.learner_id=? AND a.course_revision_id=? AND a.status='open'
  AND o.status='active' AND m.erasure_pending=0 AND m.erased_at IS NULL AND ?>?
  AND (a.access_opens_at IS NULL OR a.access_opens_at<=?) AND (a.access_closes_at IS NULL OR a.access_closes_at>?)
  AND (SELECT count(*) FROM beam_assignment_resets WHERE assignment_id=a.id)=?
  AND (a.prerequisite_course_id IS NULL OR EXISTS (SELECT 1 FROM beam_completions c WHERE c.learner_id=a.learner_id
    AND c.course_id=a.prerequisite_course_id AND (c.expires_at IS NULL OR c.expires_at>?)))`
const offlineAdmission = (ticket: OfflineTicket, at: number) =>
  [ticket.assignment, ticket.learner, ticket.revision, ticket.expiresAt, at, at, at, ticket.resetCount, at]
const textLesson = (lesson: { blocks: { kind: string }[] }) => lesson.blocks.every(block => block.kind === 'text')
const choiceQuiz = (assessment: (Row & { questions: Question[] }) | null) =>
  !!assessment && !assessment.time_limit_minutes && assessment.questions.every(question => !question.kind || question.kind === 'choice')

/** The signed scope is held by the learner; the download never carries an answer key. */
export async function downloadLearning(env: Bindings, actor: Actor, input: Input) {
  insist(!actor.agent && !actor.viewAs, 'human_session_required', 403)
  insist(!actor.tabletSessionId, 'offline_personal_device_required', 403)
  const assignment = await learnerAssignment(env, actor, input)
  const resets = await resetCount(env, assignment.id)
  const state = await progress(env, assignment)
  const { assessment, packages, xapiActivities, sequence } = state.content
  const { lessons } = state
  const number = state.nextNumber('quiz')
  const available = state.quizRequired && !state.quizPassed && !state.quizGrading && state.quizAttemptsLeft > 0
  const onlineLessons = lessons.filter(lesson => !textLesson(lesson))
  const quiz = available && choiceQuiz(assessment) && onlineLessons.every(lesson => state.done.has(lesson.id)) ? {
    passPercent: assessment!.pass_percent,
    questions: nextQuestions(assignment, assessment!, number).map(presentQuestion),
  } : null
  const copy = lessons.filter(textLesson).map(lesson => ({
    id: lesson.id, title: lesson.title, text: [lesson.body, ...lesson.blocks.map(block => block.text)].filter(Boolean),
    completed: state.done.has(lesson.id),
  }))
  insist(copy.length || quiz, 'offline_nothing_to_download', 409)
  const serverTime = now()
  const expiresAt = Math.min(serverTime + 30 * DAY, assignment.access_closes_at ?? Infinity)
  insist(expiresAt > serverTime, 'offline_download_expired', 409)
  const ticket: OfflineTicket = {
    id: newId(), assignment: assignment.id, learner: actor.id, revision: assignment.course_revision_id,
    resetCount: resets, expiresAt, quiz: quiz ? { assessment: assessment!.id, number } : null,
  }
  return {
    ticket: await sealSecret(env, JSON.stringify(ticket), offlinePurpose(env)),
    assignment: assignment.id, learner: actor.id, title: assignment.course_title, revision: state.content.revision.number,
    locale: actor.locale, serverTime, expiresAt, lessons: copy, quiz,
    onlineLessons: onlineLessons.map(lesson => lesson.title),
    quizOnline: available && !quiz, timedQuiz: available && !!assessment?.time_limit_minutes,
    otherOnline: !!(state.practicalRequired || !state.attendance.met || packages.length || xapiActivities.length || sequence || (await ltiRequirements(env, assignment)).length),
  }
}

async function offlineAssignment(env: Bindings, actor: Actor, ticket: OfflineTicket) {
  const assignment = await loadAssignment(env, actor, ticket.assignment)
  insist(assignment.course_revision_id === ticket.revision && assignment.status !== 'replaced', 'offline_revision_changed', 409)
  insist(assignment.status === 'open' || assignment.status === 'completed', 'assignment_closed', 409)
  insist(await resetCount(env, assignment.id) === ticket.resetCount, 'offline_progress_reset', 409)
  insist(ticket.expiresAt > now(), 'offline_download_expired', 409)
  requireAccess(assignment)
  insist(assignment.status === 'completed' || await prerequisiteMet(env, assignment), 'prerequisite_incomplete', 409)
  return assignment
}

async function readOfflineTicket(env: Bindings, actor: Actor, input: Input) {
  insist(!actor.agent && !actor.viewAs, 'human_session_required', 403)
  insist(!actor.tabletSessionId, 'offline_personal_device_required', 403)
  let ticket: OfflineTicket
  try { ticket = JSON.parse(await openSecret(env, input.text('ticket', { max: 2000 }), offlinePurpose(env))) }
  catch { throw new BeamError('offline_download_invalid', 409) }
  insist(ticket.learner === actor.id, 'not_found', 404)
  return ticket
}

export async function checkOfflineLearning(env: Bindings, actor: Actor, input: Input) {
  await offlineAssignment(env, actor, await readOfflineTicket(env, actor, input))
  return { available: true }
}

/** Commit the receipt, lesson marks and optional attempt together. Only native completion checks award a completion. */
export async function syncLearning(env: Bindings, actor: Actor, input: Input) {
  const ticket = await readOfflineTicket(env, actor, input)
  const assignment = await offlineAssignment(env, actor, ticket)
  const state = await progress(env, assignment)
  const lessons = [...new Set(input.list('lessons'))].sort()
  const eligible = new Set(state.lessons.filter(textLesson).map(lesson => lesson.id))
  insist(lessons.every(lesson => eligible.has(lesson)), 'offline_lesson_unavailable', 409)

  const { assessment } = state.content
  const answers = input.json('answers')
  let asked: Question[] = []
  const selections = new Map<string, Answer>()
  if (answers != null) {
    insist(ticket.quiz && assessment && assessment.id === ticket.quiz.assessment && choiceQuiz(assessment), 'offline_quiz_unavailable', 409)
    asked = nextQuestions(assignment, assessment, ticket.quiz.number)
    insist(typeof answers === 'object' && !Array.isArray(answers) && Object.keys(answers).every(id => asked.some(question => question.id === id)), 'invalid_answer')
    for (const [id, values] of selectionsFrom(asked, Input.of(Object.fromEntries(Object.entries(answers).map(([key, value]) => [`q_${key}`, value]))))) selections.set(id, values)
  }
  insist(lessons.length || asked.length, 'offline_nothing_to_sync', 409)
  const hash = await sha256Hex(new TextEncoder().encode(JSON.stringify([lessons, [...selections]])))
  const prior = () => one<OfflineReceipt>(env, 'SELECT payload_hash, attempt_id FROM beam_offline_sync_receipts WHERE id = ? AND assignment_id = ?', ticket.id, assignment.id)
  const finish = async (receipt: OfflineReceipt, replayed: boolean) => {
    insist(receipt.payload_hash === hash, 'offline_submission_conflict', 409)
    await offlineAssignment(env, actor, ticket)
    const readCompletion = () => one<{ id: string }>(env, 'SELECT id FROM beam_completions WHERE assignment_id = ?', assignment.id)
    let completion = await readCompletion()
    if (!completion) {
      try { completion = await tryComplete(env, actor, assignment.id, ticket) ?? await readCompletion() }
      catch (error) {
        completion = await readCompletion()
        if (!completion) {
          await offlineAssignment(env, actor, ticket)
          throw error
        }
      }
    }
    const attempt = receipt.attempt_id ? await one(env, 'SELECT id, score, max_score AS maxScore, passed FROM beam_attempts WHERE id = ?', receipt.attempt_id) : null
    if (attempt?.passed === 0) await followOn(env, 'failure', { assignment: assignment.id })
    return { replayed, completion: completion?.id ?? null, attempt: attempt ? { ...attempt, passed: attempt.passed === 1 } : null }
  }

  const existing = await prior()
  if (existing) return finish(existing, true)
  insist(assignment.status === 'open', 'assignment_closed', 409)
  let attempt: ReturnType<typeof untimedAttempt> | null = null
  if (asked.length) {
    insist(state.nextNumber('quiz') === ticket.quiz!.number && state.quizAttemptsLeft > 0 && !state.quizPassed && !state.quizGrading, 'offline_quiz_changed', 409)
    insist(state.requiredLessons.every(lesson => state.done.has(lesson.id) || lessons.includes(lesson.id)), 'lessons_incomplete', 409)
    attempt = untimedAttempt(env, assignment, assessment!, ticket.quiz!.number, state.quizAttemptsLeft, asked, selections)
  }
  const at = now()
  insist(ticket.expiresAt > at, 'offline_download_expired', 409)
  const receipt = { payload_hash: hash, attempt_id: attempt?.result.id ?? null }
  try {
    // The receipt's NOT NULL assignment makes a stale assignment, access window or reset roll back the entire batch.
    await commit(env, [
      stmt(env, `INSERT INTO beam_offline_sync_receipts (id, assignment_id, payload_hash, attempt_id, synced_at)
        VALUES (?, (SELECT a.id ${OFFLINE_ADMISSION}), ?, ?, ?)`, ticket.id, ...offlineAdmission(ticket, at), hash, receipt.attempt_id, at),
      stmt(env, 'INSERT OR IGNORE INTO beam_lesson_progress (assignment_id, lesson_revision_id, completed_at) SELECT ?, value, ? FROM json_each(?)', assignment.id, at, JSON.stringify(lessons)),
      ...(attempt?.writes ?? []),
    ], { actor, action: 'offline.sync', subject: assignment.id, detail: { revision: ticket.revision, lessons, attempt: receipt.attempt_id } })
  } catch (error) {
    const saved = await prior()
    if (saved) return finish(saved, true)
    const current = await offlineAssignment(env, actor, ticket)
    insist(current.status === 'open', 'assignment_closed', 409)
    if (attempt) insist((await progress(env, current)).nextNumber('quiz') === ticket.quiz!.number, 'offline_quiz_changed', 409)
    throw error
  }
  return finish(receipt, false)
}

/** LEARN-001: the named assessor of the attempt's revision grades its written answers, awarding each from 0 to its
 * weight with a note; the attempt is then scored like any other and may complete the course. */
export async function gradeQuiz(env: Bindings, actor: Actor, input: Input) {
  requireRole(actor, 'assessor')
  const attempt = await loadAttempt(env, input.text('attempt'))
  insist(attempt && attempt.kind === 'quiz', 'not_found', 404)
  insist(attempt.assessor_id === actor.id, 'named_assessor_required', 403)
  insist(attempt.learner_id !== actor.id, 'self_assessment_refused', 403)
  insist(!attempt.reset, 'attempt_closed_by_reset', 409)
  insist(attempt.state === 'awaiting_review', 'attempt_decided', 409)
  const responses = await all<{ question_id: string; weight: number; points: number | null }>(env, 'SELECT question_id, weight, points FROM beam_responses WHERE attempt_id = ?', attempt.id)
  const graded = responses.map(response => response.points !== null ? response : { ...response, points: input.integer(`points_${response.question_id}`, { min: 0, max: response.weight })!, awarded: true })
  const note = input.text('note', { max: 2000 })
  const assignment = (await one(env, 'SELECT * FROM beam_assignments WHERE id = ?', attempt.assignment_id))!
  const counting = await countingAssignment(env, attempt.assignment_id)
  const assessment = (await one<{ pass_percent: number }>(env, 'SELECT pass_percent FROM beam_assessment_revisions WHERE id = ?', attempt.assessment_revision_id))!
  const { points, max, passed } = tally(graded, assessment.pass_percent)
  const state = await progress(env, counting ? (await one(env, 'SELECT * FROM beam_assignments WHERE id = ?', counting))! : assignment)
  const decision = retryDecision(passed, state.quizAttemptsLeft)
  await commit(env, [
    ...graded.filter(response => 'awarded' in response).map(response => stmt(env, 'UPDATE beam_responses SET points = ?, correct = ? WHERE attempt_id = ? AND question_id = ?', response.points, response.points === response.weight ? 1 : 0, attempt.id, response.question_id)),
    stmt(env, 'INSERT INTO beam_quiz_gradings (attempt_id, assessor_id, note, graded_at) VALUES (?, ?, ?, ?)', attempt.id, actor.id, note, now()),
    stmt(env, "UPDATE beam_attempts SET state = 'scored', score = ?, max_score = ?, passed = ?, retry_decision = ? WHERE id = ? AND state = 'awaiting_review'", points, max, passed ? 1 : 0, decision, attempt.id),
  ], { actor, action: 'quiz.grade', subject: attempt.id, detail: { points, of: max, passed, note } })
  const completion = counting ? await tryComplete(env, actor, counting) : null
  if (!passed) await followOn(env, 'failure', { assignment: attempt.assignment_id })
  return { id: attempt.id, score: points, maxScore: max, passed, retryDecision: decision, completion }
}

export async function submitPractical(env: Bindings, actor: Actor, input: Input) {
  const submission = input.text('submission', { optional: true, max: 100 })
  insist(!submission || /^[a-f0-9-]{36}$/i.test(submission), 'invalid_submission')
  const bound = await loadAssignment(env, actor, input.text('assignment'))
  requireAccess(bound)
  const requestId = submission ? await sha256Hex(new TextEncoder().encode(JSON.stringify([actor.id, bound.id, 'practical', submission]))) : newId()
  const evidence = input.text('evidence', { max: 10_000 })
  const file = await input.file('file', { optional: true })
  const fileHash = file ? await sha256Hex(file.bytes) : null
  const readPrior = () => one(env, "SELECT t.id,t.number,t.state,t.evidence_text,a.sha256 FROM beam_attempts t LEFT JOIN beam_attachments a ON a.id=t.attachment_id WHERE t.id=? AND t.assignment_id=? AND t.kind='practical'", requestId, bound.id)
  const replay = (prior: Row) => {
    insist(prior.evidence_text === evidence && (prior.sha256 ?? null) === fileHash, 'submission_conflict', 409)
    return { id: prior.id, number: prior.number, state: prior.state }
  }
  const prior = await readPrior()
  if (prior) return replay(prior)
  const assignment = await learnerAssignment(env, actor, input)
  const state = await progress(env, assignment)
  insist(state.practicalRequired, 'no_practical', 409)
  insist(state.lessonsComplete, 'lessons_incomplete', 409)
  insist(!state.practicalAccepted && !state.practicalPending, 'practical_not_open', 409)
  const attachment = file ? { id: newId(), ...await store(env, file) } : null
  const assessment = state.content.assessment!
  const scoringRule = assessment.checklist.length ? 'all checklist items met by named assessor decision' : 'named assessor decision'
  const id = requestId
  const number = state.nextNumber('practical')
  try { await commit(env, [
    ...(attachment ? [stmt(env, 'INSERT INTO beam_attachments (id, filename, media_type, size, sha256, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?)', attachment.id, attachment.filename, attachment.mediaType, attachment.size, attachment.sha256, actor.id, now())] : []),
    stmt(env, "INSERT INTO beam_attempts (id, assignment_id, assessment_revision_id, kind, number, submitted_at, scoring_rule, retry_decision, state, evidence_text, attachment_id) VALUES (?, ?, ?, 'practical', ?, ?, ?, 'awaiting the named assessor', 'awaiting_review', ?, ?)", id, assignment.id, assessment.id, number, now(), scoringRule, evidence, attachment?.id ?? null),
  ], { actor, action: 'practical.submit', subject: id, detail: { assignment: assignment.id, attachment: attachment?.sha256 ?? null } }) } catch (error) {
    const stored = submission ? await readPrior() : null
    if (stored) return replay(stored)
    throw error
  }
  await pendingEvidenceNotifications(env, id)
  return { id, number, state: 'awaiting_review' }
}

async function loadAttempt(env: Bindings, id: string) {
  return await one(env, `SELECT t.*, ${attemptReset('t')} AS reset, a.learner_id, a.status AS assignment_status, s.course_revision_id, s.assessor_id, s.practical_instructions, s.practical_checklist_json FROM beam_attempts t JOIN beam_assignments a ON a.id = t.assignment_id JOIN beam_assessment_revisions s ON s.id = t.assessment_revision_id WHERE t.id = ?`, id)
}

type ChecklistScore = 'met' | 'not_met'

export async function decidePractical(env: Bindings, actor: Actor, input: Input) {
  requireRole(actor, 'assessor')
  const attempt = await loadAttempt(env, input.text('attempt'))
  insist(attempt && attempt.kind === 'practical', 'not_found', 404)
  insist(attempt.assessor_id === actor.id, 'named_assessor_required', 403)
  // Nobody signs off their own evidence: the owner or a reassigned assessor decides it.
  insist(attempt.learner_id !== actor.id, 'self_assessment_refused', 403)
  insist(!attempt.reset, 'attempt_closed_by_reset', 409)
  insist(attempt.state === 'awaiting_review', 'attempt_decided', 409)
  const checklist: string[] = JSON.parse(attempt.practical_checklist_json)
  const scores = checklist.length ? input.list('scores', { keepEmpty: true }) : []
  insist(scores.length === checklist.length && scores.every(score => score === 'met' || score === 'not_met'), 'invalid_checklist_scores')
  const met = scores.filter(score => score === 'met').length
  const decision = checklist.length ? (met === checklist.length ? 'accepted' : 'rejected') : input.text('decision')
  insist(decision === 'accepted' || decision === 'rejected', 'invalid_decision')
  const note = input.text('note', { max: 2000 })
  const decisionId = newId(), at = now()
  const [saved] = await env.DB.batch([
    stmt(env, `INSERT INTO beam_review_decisions (id, attempt_id, assessor_id, decision, note, decided_at, checklist_scores_json)
      SELECT ?, id, ?, ?, ?, ?, ? FROM beam_attempts WHERE id=? AND state='awaiting_review' AND reset_id IS NULL
      ON CONFLICT(attempt_id) DO NOTHING`, decisionId, actor.id, decision, note, at, checklist.length ? JSON.stringify(scores) : null, attempt.id),
    stmt(env, `UPDATE beam_attempts SET state=?, passed=?, retry_decision=?, score=?, max_score=?
      WHERE id=(SELECT attempt_id FROM beam_review_decisions WHERE id=?)`, decision, decision === 'accepted' ? 1 : 0,
      decision === 'accepted' ? 'accepted by the named assessor' : 'resubmission allowed', checklist.length ? met : null, checklist.length || null, decisionId),
    stmt(env, 'INSERT INTO beam_audit (at, actor, action, subject, detail, via) SELECT ?,?,?,?,?,? WHERE changes()=1',
      at, actor.id, `practical.${decision}`, attempt.id, JSON.stringify({ note }), auditVia(actor)),
  ])
  if (!saved.meta.changes) {
    insist(!(await loadAttempt(env, attempt.id))?.reset, 'attempt_closed_by_reset', 409)
    throw new BeamError('attempt_decided', 409)
  }
  // AUTHOR-010: a practical carried over by a move counts on the assignment it was moved to.
  const counting = await countingAssignment(env, attempt.assignment_id)
  const completion = counting ? await tryComplete(env, actor, counting) : null
  return { id: attempt.id, decision, completion }
}

/** Decode only the learner's selections against the bank they saw. Never include a key or grading guidance. */
function submittedLabels(question: Question | undefined, answer: Answer) {
  return answer.map((part, position) => {
    if (typeof part === 'string') return part || '—'
    if (!question) return String(part + 1)
    if (question.kind === 'match') return `${question.pairs[position].left} → ${question.pairs[part]?.right ?? '—'}`
    if (question.kind === 'order') return question.items[part] ?? '—'
    return 'choices' in question ? question.choices[part] ?? '—' : '—'
  })
}

/** One attempt: its learner, managers, and the named assessor of a practical attempt or of written answers. Everyone else
 * gets 404. LEARN-001: the learner sees which questions were right as the revision's feedback timing allows (with each
 * attempt; once they passed or have no attempts left; or never, score only); managers and the assessor always do. */
export async function attemptDetail(env: Bindings, actor: Actor, id: string) {
  const attempt = await loadAttempt(env, id)
  const graded = attempt && actor.roles.has('assessor') && attempt.assessor_id === actor.id && (attempt.kind === 'practical' || attempt.state === 'awaiting_review' || !!await one(env, 'SELECT 1 FROM beam_quiz_gradings WHERE attempt_id = ?', id))
  const allowed = attempt && (attempt.learner_id === actor.id || (isManager(actor) && inScope(actor, attempt.learner_id)) || graded)
  if (!allowed) throw new BeamError('not_found', 404)
  const rows = await all(env, 'SELECT question_id AS question, answer_json AS answer, correct, weight, points FROM beam_responses WHERE attempt_id = ?', id)
  const order: string[] = attempt.question_ids_json ? JSON.parse(attempt.question_ids_json) : rows.map(row => row.question)
  const { revision, assessment } = await revisionDetail(env, attempt.course_revision_id)
  const bank = new Map(assessment?.questions.map(question => [question.id, question]))
  const learnerOnly = attempt.learner_id === actor.id && !isManager(actor)
  const feedbackTiming = assessment?.feedback ?? 'attempt'
  const feedback = learnerOnly ? await feedbackShown(env, attempt, feedbackTiming) : true
  const responses = order.flatMap(id => {
    const row = rows.find(row => row.question === id)
    if (!row) return []
    const question = bank.get(id), answer: Answer = JSON.parse(row.answer)
    return [{ question: id, prompt: question?.prompt ?? '', kind: question?.kind ?? 'choice', answer, answerLabels: submittedLabels(question, answer),
      weight: row.weight, ...(feedback ? { correct: row.correct, points: row.points } : {}) }]
  })
  const review = await one(env, 'SELECT assessor_id AS assessor, decision, note, decided_at AS decidedAt, checklist_scores_json FROM beam_review_decisions WHERE attempt_id = ?', id)
  const decision = review ? { assessor: review.assessor, decision: review.decision, note: review.note, decidedAt: review.decidedAt }
    : await one(env, "SELECT assessor_id AS assessor, 'graded' AS decision, note, graded_at AS decidedAt FROM beam_quiz_gradings WHERE attempt_id = ?", id)
  const items: string[] = attempt.kind === 'practical' ? JSON.parse(attempt.practical_checklist_json) : []
  const scores: ChecklistScore[] = review?.checklist_scores_json ? JSON.parse(review.checklist_scores_json) : []
  const checklist = items.map((item, index) => ({ item, score: scores[index] ?? null }))
  return { id, assignment: attempt.assignment_id, courseTitle: revision.title, revision: revision.id, revisionNumber: revision.number, feedbackTiming,
    assessmentRevision: attempt.assessment_revision_id, submittedAt: attempt.submitted_at, learner: attempt.learner_id, kind: attempt.kind, number: attempt.number, score: attempt.score, maxScore: attempt.max_score, passed: attempt.passed, scoringRule: attempt.scoring_rule, retryDecision: attempt.retry_decision, state: attempt.state, evidence: attempt.evidence_text, attachment: attempt.attachment_id, reset: attempt.reset ? await one(env, 'SELECT r.id, r.reason, r.reset_at AS resetAt, r.reset_by AS resetBy FROM beam_assignment_resets r WHERE r.id = ?', attempt.reset) : null, responses, feedback: feedback ? 'shown' : 'withheld', assessor: attempt.assessor_id, decision,
    checklist, practicalInstructions: attempt.kind === 'practical' ? attempt.practical_instructions as string : null,
    timing: attempt.time_limit_minutes ? { timeLimitMinutes: attempt.time_limit_minutes, extraMinutes: attempt.extra_minutes, accommodation: attempt.accommodation_json ? JSON.parse(attempt.accommodation_json) : null, startedAt: attempt.started_at, closedAt: attempt.closed_at, closeReason: attempt.close_reason } : null }
}

/** Whether the learner may see which questions of this attempt were right, under its revision's feedback timing. */
async function feedbackShown(env: Bindings, attempt: Row, timing: string) {
  if (timing === 'attempt') return true
  if (timing === 'score') return false
  const counting = await countingAssignment(env, attempt.assignment_id, { includeCompleted: !attempt.reset }) ?? attempt.assignment_id
  const state = await progress(env, (await one(env, 'SELECT * FROM beam_assignments WHERE id = ?', counting))!)
  return state.quizPassed || (state.quizAttemptsLeft === 0 && !state.quizGrading)
}

export async function attachmentFile(env: Bindings, actor: Actor, id: string) {
  const file = await one(env, 'SELECT filename, media_type AS mediaType, size, sha256 FROM beam_attachments WHERE id = ?', id)
  const attempt = await one(env, 'SELECT id FROM beam_attempts WHERE attachment_id = ?', id)
  // LIVE-003: attendance evidence goes to its learner, their managers for their own teams (as offline-session files do)
  // and whoever keeps that session's roster.
  const attendance = await one(env, 'SELECT session_id, learner_id FROM beam_attendance WHERE attachment_id = ?', id)
  if (file && attendance && (attendance.learner_id === actor.id || (isManager(actor) && inScope(actor, attendance.learner_id)) || await keepsRoster(env, actor, attendance.session_id))) return serve(env, file as never, { download: true })
  // An attempt's file follows the attempt; an offline session's file goes to managers of someone it completed.
  // An auditor's shared evidence is checked file by file (ORG-005).
  const allowed = file && (await sharesFile(env, actor, id) || (attempt ? await attemptDetail(env, actor, attempt.id).then(() => true, () => false)
    : isManager(actor) && (actor.learners === null || (await all<{ learner_id: string }>(env, "SELECT learner_id FROM beam_completions WHERE json_extract(evidence_json, '$.attachment') = ?", id)).some(row => inScope(actor, row.learner_id)))))
  if (!allowed) throw new BeamError('not_found', 404)
  return serve(env, file as never, { download: true })
}

/** Records completion once every requirement of the exact assigned revision is met. */
export async function tryComplete(env: Bindings, actor: Actor | PortalLearner, assignmentId: string, offline?: OfflineTicket) {
  if ('portal' in actor) {
    const existing = await one(env, `SELECT c.id FROM beam_portal_completions c JOIN beam_portal_enrollments e ON e.id=c.enrollment_id
      JOIN beam_portal_identities i ON i.id=e.identity_id WHERE e.id=? AND e.portal_id=? AND i.id=? AND i.operator_id=?`, assignmentId, actor.portal, actor.identity, actor.account)
    if (existing) return { id: existing.id, certificate: existing.id, expiresAt: null }
    const candidate = await portalCompletionCandidate(env, actor, assignmentId)
    return candidate ? await recordCompletion(env, actor, candidate) : null
  }
  const assignment = await one(env, "SELECT * FROM beam_assignments WHERE id = ? AND status = 'open'", assignmentId)
  if (!assignment) return null
  const state = await progress(env, assignment)
  if (!state.lessonsComplete || (state.quizRequired && !state.quizPassed) || (state.practicalRequired && !state.practicalAccepted) || !state.attendance.met) return null
  const externalTools = await ltiRequirements(env, assignment)
  const packages = await packageRequirements(env, assignment)
  const xapiActivities = await xapiRequirements(env, assignment)
  if (xapiActivities.some(activity => !activity.passed)) return null
  if (await one(env, "SELECT 1 FROM beam_package_sessions s JOIN beam_package_runs r ON r.id=s.run_id JOIN beam_cmi5_sessions c ON c.session_id=s.id WHERE r.assignment_id=? AND s.ended_at IS NULL", assignment.id)) return null
  const substitutes = state.route === 'native_alternative' ? state.content.scormAlternatives : []
  if (packages.some(pkg => pkg.scos.some(sco => sco.required && (!sco.completed || sco.failed) && !alternativeFor(substitutes, pkg.id, sco.id)))) return null
  if (externalTools.some(tool => !tool.passed)) return null
  const assessment = state.content.assessment
  const quiz = state.attempts.find(attempt => attempt.kind === 'quiz' && attempt.passed === 1)
  const practical = state.attempts.find(attempt => attempt.kind === 'practical' && attempt.state === 'accepted')
  // Item scores stay subject to the quiz's feedback policy. The record keeps the source and the work it covers.
  const plan = state.refresher
  const refresher = plan ? { completion: plan.completion, revision: plan.revision, lessons: plan.lessons, questions: plan.questions } : null
  const packageEvidence = packages.map(pkg => ({
    package: pkg.id, revision: assignment.course_revision_id,
    scos: pkg.scos.map(sco => {
      const alternative = alternativeFor(substitutes, pkg.id, sco.id)
      return alternative
        ? { sco: sco.id, alternative: { lessons: alternative.lessons, quizAttempt: quiz!.id } }
        : { sco: sco.id, run: sco.run, completed: sco.completed, passed: sco.passed }
    }),
  }))
  const evidence = {
    ...(refresher ? { refresher } : {}),
    ...(state.route ? { scormRoute: state.route } : {}),
    ...(packageEvidence.length ? { packages: packageEvidence } : {}),
    ...(xapiActivities.length ? { xapiActivities: xapiActivities.map(activity => ({ activity: activity.id, launch: activity.launch, registration: activity.registration, revision: assignment.course_revision_id, rule: activity.rule })) } : {}),
    ...(externalTools.length ? { externalTools: externalTools.map(tool => ({ resource: tool.resource, lineitem: tool.lineitem, result: tool.result, revision: assignment.course_revision_id })) } : {}),
    lessons: (refresher ? state.content.lessons : state.lessons).map(lesson => lesson.id), quizAttempt: quiz?.id ?? null, practicalAttempt: practical?.id ?? null,
    ...(state.attendance.record ? { attendance: state.attendance.record.id } : {}),
  }
  return await recordCompletion(env, actor, { assignment: assignment.id, learner: assignment.learner_id, course: assignment.course_id, revision: assignment.course_revision_id, assessmentRevision: assessment?.id ?? null, method: assessment ? 'assessed' : 'lessons', evidence, renewalDays: assignment.renewal_days }, offline)
}

export async function recordCompletion(env: Bindings, actor: Actor | PortalLearner, item: PortalCompletionCandidate | { assignment: string | null; learner: string; course: string; revision: string; assessmentRevision: string | null; method: 'lessons' | 'assessed' | 'offline'; evidence: unknown; renewalDays: number | null; completedAt?: number }, offline?: OfflineTicket) {
  if ('portalEnrollment' in item) {
    insist('portal' in actor, 'portal_actor_required', 403)
    const id = newId(), at = now(), number = `BEAM-${id.toUpperCase()}`
    await env.DB.batch([
      stmt(env, `INSERT INTO beam_portal_completions
        SELECT ?5,e.id,e.revision_id,?6,?7,?8,
          CASE WHEN e.attendance IS NULL THEN ?9 ELSE json_set(?9,'$.attendance',e.attendance) END,?10,?11,p.name,i.display_name,r.title,r.number,json_extract(p.theme_json,'$.accent')
        FROM (${portalQualification}) e JOIN beam_enterprise_portals p ON p.id=e.portal_id
        JOIN beam_portal_identities i ON i.id=e.identity_id JOIN beam_course_revisions r ON r.id=e.revision_id
        WHERE 1 ON CONFLICT(enrollment_id) DO NOTHING`, actor.portal, item.portalEnrollment, actor.identity, actor.account, id,
        item.assessmentRevision, item.attempt, item.method, JSON.stringify(item.evidence), at, number),
      stmt(env, `INSERT INTO beam_audit(at,actor,action,subject,detail) SELECT ?,?,'portal.completion.record',?,? WHERE changes()=1`,
        at, actor.account, actor.portal, JSON.stringify({ identity: actor.identity, enrollment: item.portalEnrollment, revision: item.revision, assessmentRevision: item.assessmentRevision, attempt: item.attempt, outcome: 'earned' })),
    ])
    const earned = await one(env, 'SELECT id FROM beam_portal_completions WHERE enrollment_id=?', item.portalEnrollment)
    return earned ? { id: earned.id, certificate: earned.id, expiresAt: null } : null
  }
  insist(!('portal' in actor), 'employee_actor_required', 403)
  let programCycle: { months: number; timezone: string } | null = null
  // A linked completion must describe exactly the assignment it closes.
  if (item.assignment) {
    const assignment = await one(env, 'SELECT * FROM beam_assignments WHERE id = ?', item.assignment)
    insist(assignment && assignment.status === 'open' && assignment.learner_id === item.learner && assignment.course_id === item.course && assignment.course_revision_id === item.revision, 'completion_assignment_mismatch', 409)
    item.renewalDays = assignment.renewal_days
    if (assignment.compliance_requirement_id) {
      const requirement = await one<{ renewal_months: number }>(env, 'SELECT renewal_months FROM beam_compliance_requirements WHERE id=?', assignment.compliance_requirement_id)
      if (requirement) programCycle = { months: requirement.renewal_months, timezone: assignment.timezone }
    }
  }
  const business = await requireBusiness(env)
  const id = newId(), at = item.completedAt ?? now()
  const expires = programCycle ? zonedInstant(addMonths(localDate(at, programCycle.timezone), programCycle.months), '17:00', programCycle.timezone)
    : item.renewalDays ? at + item.renewalDays * DAY : null
  const certificate = { id: newId(), number: `${new Date(at).getUTCFullYear()}-${id.slice(0, 8).toUpperCase()}` }
  const learner = offline ? `(SELECT a.learner_id ${OFFLINE_ADMISSION})` : '?'
  await commit(env, [
    stmt(env, `INSERT INTO beam_completions (id, assignment_id, learner_id, course_id, course_revision_id, assessment_revision_id, method, evidence_json, completed_at, expires_at, recorded_by) VALUES (?, ?, ${learner}, ?, ?, ?, ?, ?, ?, ?, ?)`, id, item.assignment, ...(offline ? offlineAdmission(offline, at) : [item.learner]), item.course, item.revision, item.assessmentRevision, item.method, JSON.stringify(item.evidence), at, expires, actor.id),
    ...(item.assignment ? [stmt(env, "UPDATE beam_assignments SET status = 'completed' WHERE id = ? AND status = 'open'", item.assignment)] : []),
    stmt(env, 'INSERT INTO beam_notification_events(completion_id,at) VALUES(?,?)', id, now()),
    // LEARN-002: the certificate keeps the template its course names now.
    stmt(env, 'INSERT INTO beam_certificates (id, completion_id, number, issuer, issued_at, expires_at, template_id) VALUES (?, ?, ?, ?, ?, ?, (SELECT certificate_template_id FROM beam_courses WHERE id = ?))', certificate.id, id, certificate.number, business.name, now(), expires, item.course),
  ], { actor, action: 'completion.record', subject: id, detail: { ...item, certificate: certificate.number } })
  await prerequisiteCompleted(env, item.learner, item.course, at, actor.id)
  await followOn(env, 'completion', { completion: id })
  await completionNotifications(env, id)
  return { id, certificate: certificate.id, expiresAt: expires }
}
