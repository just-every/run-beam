import { t, localeNumber } from './messages'
// REPORT-003, transcript slice: one person's readable learning transcript. Every assignment with its exact revision,
// every attempt (including those before a reset), assessor decision, completion and certificate (native or offline
// attendance), every live attendance decision and amendment, every amendment (due-date exception, access extension,
// reset, cancellation) and every imported history
// row with its provenance, in time order. Whoever may read the person's record reads it (records.ts).
import type { Bindings } from '../auth.server'
import type { Actor } from './actor'
import { all, now, type Row } from './core'
import { learnerRecord } from './records'
import { STATUS_LABELS } from './report'
import { attemptReset } from './moves'
import { unscoredSessions } from './resets'
import { requireBusiness } from './people'
import { formatDay } from './time'

interface References {
  assignment?: string
  courseRevision: string
  assessmentRevision?: string
  attempt?: string
  timedSession?: string
  supersededBy?: string
  reset?: string
  completion?: string
  certificate?: string
  quizAttempt?: string
  practicalAttempt?: string
  lessonRevisions?: string[]
  previousAssignment?: string
  previousCompletion?: string
}

export interface TranscriptEntry { at: number; kind: string; course: string; revision: number | null; detail: string; lineage?: string; references?: References; by: string; record: string }

const pick = (payload: Row, skip: string[], actor: Actor) => Object.entries(payload).filter(([key, value]) => !skip.includes(key) && value !== null && value !== '').map(([key, value]) => `${t(actor, key)}: ${typeof value === 'object' ? JSON.stringify(value) : value}`).join('; ')

export async function transcript(env: Bindings, actor: Actor, memberId: string) {
  const record = await learnerRecord(env, actor, memberId)
  const zone = (await requireBusiness(env)).timezone, asOf = now()
  const of = 'JOIN beam_assignments a ON a.id = x.assignment_id JOIN beam_course_revisions r ON r.id = a.course_revision_id'
  // An unchanged assessment can count on a later assignment, but a response always belongs to the bank it used.
  const assessed = 'JOIN beam_assignments a ON a.id = x.assignment_id JOIN beam_assessment_revisions s ON s.id = x.assessment_revision_id JOIN beam_course_revisions r ON r.id = s.course_revision_id'
  const course = 'a.id AS assignment, r.id AS courseRevision, r.title, r.number AS revision'
  const name = (column: string) => `(SELECT name FROM beam_members WHERE id = ${column})`
  const [assigned, attempts, sessions, decisions, completions, attendance, dues, extensions, resets, cancels, external] = await Promise.all([
    all(env, `SELECT ${course}, a.assigned_at AS at, a.status, a.reason, ${name('a.assigned_by')} AS by, m.from_assignment AS previousAssignment,
      COALESCE((SELECT d.previous_due_at FROM beam_due_exceptions d WHERE d.assignment_id = a.id ORDER BY d.approved_at, d.rowid LIMIT 1), a.due_at) AS dueAt,
      (SELECT json_group_array(p.lesson_revision_id) FROM beam_lesson_progress p WHERE p.assignment_id = a.id) AS done
      FROM beam_assignments a JOIN beam_course_revisions r ON r.id = a.course_revision_id LEFT JOIN beam_assignment_moves m ON m.assignment_id = a.id WHERE a.learner_id = ?`, memberId),
    all(env, `SELECT ${course}, x.id, x.submitted_at AS at, x.kind, x.number, x.score, x.max_score AS maxScore, x.passed, x.state, ${attemptReset('x')} AS reset, x.close_reason AS closeReason,
      s.id AS assessmentRevision, q.id AS timedSession FROM beam_attempts x ${assessed} LEFT JOIN beam_quiz_sessions q ON q.attempt_id = x.id WHERE a.learner_id = ?`, memberId),
    // Closed scored sessions have an attempt above. Keep running and voided sessions without duplicating the scored ones.
    all(env, `${unscoredSessions()} AND a.learner_id = ?`, memberId),
    all(env, `SELECT ${course}, d.*, x.number, s.id AS assessmentRevision, ${name('d.assessor_id')} AS by FROM (
        SELECT id, attempt_id AS attempt, assessor_id, decided_at AS at, decision, note FROM beam_review_decisions
        UNION ALL SELECT attempt_id, attempt_id, assessor_id, graded_at, 'graded', note FROM beam_quiz_gradings
      ) d JOIN beam_attempts x ON x.id = d.attempt ${assessed} WHERE a.learner_id = ?`, memberId),
    all(env, `SELECT x.id, x.completed_at AS at, x.assignment_id AS assignment, x.method, x.evidence_json AS evidence, x.expires_at AS expiresAt,
      k.number AS certificate, k.id AS certificateId, r.id AS courseRevision, x.assessment_revision_id AS assessmentRevision, r.title, r.number AS revision
      FROM beam_completions x JOIN beam_course_revisions r ON r.id = x.course_revision_id LEFT JOIN beam_certificates k ON k.completion_id = x.id WHERE x.learner_id = ?`, memberId),
    // Read attendance itself, including records which never produced a completion and all superseded decisions.
    // The assignment keeps the revision originally attested even if the learner subsequently moves revisions.
    all(env, `SELECT x.id, x.recorded_at AS at, x.session_id AS session, s.title AS sessionTitle, x.registration_id AS registration, x.assignment_id AS assignment,
      a.course_revision_id AS courseRevision, r.title, r.number AS revision, x.status, x.minutes, x.decision, x.note, x.attachment_id AS attachment,
      x.recorded_by AS recordedBy, ${name('x.recorded_by')} AS by, x.amends_id AS amends, x.amend_reason AS reason, x.superseded_at AS supersededAt,
      (SELECT next.id FROM beam_attendance next WHERE next.amends_id = x.id) AS supersededBy
      FROM beam_attendance x JOIN beam_sessions s ON s.id = x.session_id JOIN beam_assignments a ON a.id = x.assignment_id
      JOIN beam_course_revisions r ON r.id = a.course_revision_id WHERE x.learner_id = ? ORDER BY x.recorded_at, x.rowid`, memberId),
    all(env, `SELECT ${course}, x.id, x.approved_at AS at, x.previous_due_at AS previous, x.due_at AS dueAt, x.reason, ${name('x.approved_by')} AS by FROM beam_due_exceptions x ${of} WHERE a.learner_id = ?`, memberId),
    all(env, `SELECT ${course}, x.id, x.extended_at AS at, x.days, x.reason, ${name('x.extended_by')} AS by FROM beam_access_extensions x ${of} WHERE a.learner_id = ?`, memberId),
    // A reset archives the finished lessons. A move leaves them on the assignment it replaced.
    all(env, `SELECT ${course}, x.id, x.reset_at AS at, x.reason, x.kind, ${name('x.reset_by')} AS by,
      CASE x.kind WHEN 'move' THEN (SELECT json_group_array(p.lesson_revision_id ORDER BY p.completed_at, p.rowid) FROM beam_lesson_progress p
          JOIN beam_lesson_revisions l ON l.id = p.lesson_revision_id WHERE p.assignment_id = a.id AND l.course_revision_id = r.id AND p.completed_at <= x.reset_at)
        ELSE (SELECT json_group_array(h.lesson_revision_id) FROM beam_lesson_progress_history h WHERE h.reset_id = x.id) END AS done
      FROM beam_assignment_resets x ${of} WHERE a.learner_id = ?`, memberId),
    all(env, `SELECT ${course}, x.subject AS id, x.at, x.detail, ${name('x.actor')} AS by FROM beam_audit x JOIN beam_assignments a ON a.id = x.subject JOIN beam_course_revisions r ON r.id = a.course_revision_id WHERE x.action IN ('assignment.cancel', 'assignment.withdraw') AND a.learner_id = ?`, memberId),
    all(env, `SELECT c.*, q.name AS requirementName, ${name('c.uploaded_by')} AS uploadedBy, ${name('c.decided_by')} AS decidedBy FROM beam_external_certificates c JOIN beam_external_requirements q ON q.id = c.requirement_id WHERE c.learner_id = ? ORDER BY c.uploaded_at, c.rowid`, memberId),
  ])
  const reasonLabel = (value: string) => value.startsWith('rule ') ? tr('automation rule {id}', { id: value.slice(5) }) : value.startsWith('audience ') ? tr('audience {id}', { id: value.slice(9) }) : tr(value)
  const day = (at: number) => actor.locale === 'es-US' ? new Intl.DateTimeFormat(actor.locale, { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' }).format(at) : new Date(at).toISOString()
  const tr = (key: string, values = {}) => t(actor, key, values)
  const externalEntries: TranscriptEntry[] = external.flatMap(row => {
    const label = tr('{issuer} {number}, issued {date}', { issuer: row.issuer, number: row.number, date: formatDay(row.issued_on, actor.locale) })
      + (row.expires_on ? tr(', expires {date}', { date: formatDay(row.expires_on, actor.locale) }) : '') + tr('; external, no Beam certificate')
    const entry = (at: number, kind: string, detail: string, by = '') => ({ at, kind, course: row.requirementName, revision: null, detail, by, record: row.id })
    return [
      entry(row.uploaded_at, 'external certificate uploaded', label, row.uploadedBy ?? ''),
      ...(row.state !== 'pending' ? [entry(row.decided_at, row.state === 'rejected' ? 'external certificate rejected' : 'external certificate approved', label + (row.state === 'rejected' ? tr('; reason: {reason}', { reason: row.reason }) : ''), row.decidedBy ?? '')] : []),
      ...(row.state === 'replaced' ? [entry(row.replaced_at, 'external certificate replaced', label + tr('; replaced by a newer approved certificate'))] : []),
      ...(row.state !== 'rejected' && row.state !== 'pending' && row.expires_at && row.expires_at <= asOf ? [entry(row.expires_at, 'external certificate expired', label)] : []),
    ]
  })
  // Keep links machine-readable, and the same identifiers in the portable CSV and workbook detail.
  const references = (row: Row, extra: Partial<References> = {}) => {
    const ids: References = { assignment: row.assignment ?? undefined, courseRevision: row.courseRevision, assessmentRevision: row.assessmentRevision ?? undefined, ...extra }
    const labels: Record<keyof References, string> = {
      assignment: 'assignment', courseRevision: 'course revision', assessmentRevision: 'assessment revision', attempt: 'Attempt',
      timedSession: 'Timed quiz', supersededBy: 'superseded by', reset: 'Reset', completion: 'completion', certificate: 'Certificate', quizAttempt: 'quiz attempt',
      practicalAttempt: 'practical attempt', lessonRevisions: 'Lesson revisions', previousAssignment: 'Previous assignment', previousCompletion: 'Previous completion',
    }
    const lineage = (Object.keys(ids) as (keyof References)[]).filter(key => ids[key]?.length).map(key => `${tr(labels[key])}: ${ids[key]}`).join('; ')
    return { references: ids, lineage }
  }
  const assignments = new Map(record.assignments.map(row => [row.id, row]))
  // Stable time order keeps a submission before its decision and completion at the same instant.
  const entries: TranscriptEntry[] = [
    ...assigned.map(row => {
      const current = assignments.get(row.assignment)
      const status = STATUS_LABELS[current?.state ?? row.status]
      const progress = current ? tr('{done} of {total} lessons', { done: localeNumber(actor, current.lessonsDone), total: localeNumber(actor, current.lessonsTotal) }) : ''
      return { at: row.at, kind: 'assigned', course: row.title, revision: row.revision, by: row.by ?? '', record: row.assignment,
        detail: `${tr('due {date}', { date: day(row.dueAt) })}${row.reason ? `; ${reasonLabel(row.reason)}` : ''} · ${tr(status)}${progress ? ` · ${progress}` : ''}`,
        ...references(row, { previousAssignment: row.previousAssignment ?? undefined, lessonRevisions: JSON.parse(row.done) }) }
    }),
    ...attempts.map(row => {
      const result = row.state === 'awaiting_review' ? tr(row.reset ? 'closed by the reset before a decision' : 'waiting for the assessor')
        : row.kind === 'quiz' ? tr('{score} of {total}, {result}', { score: localeNumber(actor, row.score), total: localeNumber(actor, row.maxScore), result: tr(row.passed ? 'passed' : 'not passed') })
        : tr(row.state.replace(/_/g, ' '))
      return { at: row.at, kind: `${row.kind} attempt`, course: row.title, revision: row.revision, by: '', record: row.id,
        detail: tr('attempt {n}: {result}', { n: localeNumber(actor, row.number), result }) + (row.closeReason === 'expired' ? tr(', time ran out') : '') + (row.reset ? tr('; before a reset') : ''),
        ...references(row, { attempt: row.id, timedSession: row.timedSession ?? undefined, reset: row.reset ?? undefined }) }
    }),
    ...sessions.map(row => {
      const timing = row.closedAt ? tr('Closed without a score on {date}', { date: day(row.closedAt) })
        : row.supersededBy ? tr('superseded by a later timed quiz, unscored')
        : row.deadline <= asOf ? tr('Time expired, awaiting scoring') : tr('ends {date}', { date: day(row.deadline) })
      return { at: row.at, kind: 'Timed quiz', course: row.title, revision: row.revision, by: '', record: row.id,
        detail: `${tr('Saved answers ({n})', { n: localeNumber(actor, row.saved) })} · ${timing}`, ...references(row, { timedSession: row.id, supersededBy: row.supersededBy ?? undefined, reset: row.reset ?? undefined }) }
    }),
    ...decisions.map(row => ({ at: row.at, kind: 'assessor decision', course: row.title, revision: row.revision, detail: tr('attempt {n} {decision}: {note}', { n: localeNumber(actor, row.number), decision: tr(row.decision), note: row.note }), by: row.by ?? '', record: row.id, ...references(row, { attempt: row.attempt }) })),
    ...completions.map(row => {
      const evidence = JSON.parse(row.evidence)
      return { at: row.at, kind: row.method === 'offline' ? 'offline attendance completion' : 'completion', course: row.title, revision: row.revision, by: '', record: row.id,
        detail: `${row.certificate ? tr('certificate {number}', { number: row.certificate }) : tr('no certificate')}${row.expiresAt ? tr(', expires {date}', { date: day(row.expiresAt) }) : ''}${row.method === 'offline' ? `; ${pick(evidence, ['attachment'], actor)}` : ''}`,
        ...references(row, { completion: row.id, certificate: row.certificateId ?? undefined, lessonRevisions: evidence.lessons,
          quizAttempt: evidence.quizAttempt ?? undefined, practicalAttempt: evidence.practicalAttempt ?? undefined, previousCompletion: evidence.refresher?.completion }) }
    }),
    ...attendance.map(row => ({ at: row.at, kind: 'live attendance', course: row.title, revision: row.revision,
      detail: tr('session {title}; {status}; {minutes} minutes; decision {decision}', { title: row.sessionTitle, status: tr(row.status), minutes: row.minutes, decision: tr(row.decision) }) + (row.note ? tr('; note: {note}', { note: row.note }) : '') + (row.amends ? tr('; amendment: {reason}', { reason: row.reason }) : '') + (row.supersededAt !== null ? tr('; superseded at {date}', { date: day(row.supersededAt) }) : tr('; current attendance record')),
      lineage: `${tr('attendance')}: ${row.id}; ${tr('session')}: ${row.session}; ${tr('registration')}: ${row.registration}; ${tr('assignment')}: ${row.assignment}; ${tr('course revision')}: ${row.courseRevision}; ${tr('recorded by')}: ${row.recordedBy}${row.attachment ? `; ${tr('attachment')}: ${row.attachment}` : ''}${row.amends ? `; ${tr('amends')}: ${row.amends}` : ''}${row.supersededBy ? `; ${tr('superseded by')}: ${row.supersededBy}` : ''}`,
      by: row.by ?? '', record: row.id })),
    ...dues.map(row => ({ at: row.at, kind: 'due date changed', ...references(row), course: row.title, revision: row.revision, detail: tr('from {from} to {to}: {reason}', { from: day(row.previous), to: day(row.dueAt), reason: row.reason }), by: row.by ?? '', record: row.id })),
    ...extensions.map(row => ({ at: row.at, kind: 'access extended', ...references(row), course: row.title, revision: row.revision, detail: tr('{n} days: {reason}', { n: localeNumber(actor, row.days), reason: row.reason }), by: row.by ?? '', record: row.id })),
    ...resets.map(row => ({ at: row.at, kind: row.kind === 'move' ? 'moved to a new revision' : 'progress reset', ...references(row, { reset: row.id, lessonRevisions: JSON.parse(row.done) }), course: row.title, revision: row.revision, detail: row.kind === 'move' && /^Moved to revision (\d+); the assessment changed$/.test(row.reason) ? tr('Moved to revision {n}; the assessment changed', { n: localeNumber(actor, Number(row.reason.match(/revision (\d+)/)[1])) }) : row.reason, by: row.by ?? '', record: row.id })),
    ...cancels.map(row => ({ at: row.at, kind: 'assignment cancelled', ...references(row), course: row.title, revision: row.revision, detail: JSON.parse(row.detail).reason ?? '', by: row.by ?? '', record: row.id })),
    ...record.history.map((row: Row) => ({ at: Date.parse(`${row.completedOn}T00:00:00Z`) || 0, kind: 'imported history', course: row.sourceCourseName ?? '', revision: null, detail: tr('completed {date} in {source}', { date: formatDay(row.completedOn, actor.locale), source: row.source }) + (row.accepted ? tr(', reviewed') : '') + tr('; provenance {provenance}; never counts as a Beam completion', { provenance: pick(row, ['id', 'kind', 'member', 'sourceCourseName', 'completedOn', 'source', 'accepted'], actor) }), by: '', record: row.id })),
    ...externalEntries,
  ].sort((a, b) => a.at - b.at)
  return { member: record.member, zone, asOf, filters: 'every record of this person; nothing left out', count: entries.length, entries }
}

/** Portable detail retains evidence identifiers alongside the readable decision. */
export const transcriptDetail = (entry: TranscriptEntry) => entry.lineage ? `${entry.detail}; ${entry.lineage}` : entry.detail
