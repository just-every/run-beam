// The manager's compliance view (/app/manage): the training report's records counted by status, one status's queue
// with what each record is waiting on, coverage per course, and the agent work that touches them. Every figure is
// counted from the same report rows, so the cards, the queue and the coverage always agree.
import type { Bindings } from '../auth.server'
import { requireRole, type Actor } from './actor'
import { listProposals } from './agent-work'
import { all, insist, newId, now, one, stmt } from './core'
import type { Input } from './input'
import { queues } from './records'
import { trainingReport } from './report'
import { calendarDays } from './time'
import { permits, teamScope } from './scope'

export const QUEUES = ['overdue', 'expiring', 'open', 'completed'] as const
export type Queue = typeof QUEUES[number]
export interface ComplianceFilters { team: string; course: string; status: Queue; q: string; select: string }

export function complianceFilters(url: URL): ComplianceFilters {
  const status = url.searchParams.get('status') as Queue
  return { team: url.searchParams.get('team') ?? '', course: url.searchParams.get('course') ?? '', status: QUEUES.includes(status) ? status : 'overdue', q: (url.searchParams.get('q') ?? '').trim().slice(0, 80), select: url.searchParams.get('select') ?? '' }
}

/** What a record is waiting on, in the queue's status column: `tone` is done, waiting or late. */
export interface Standing { label: string; tone: 'done' | 'waiting' | 'late' }

export async function complianceView(env: Bindings, actor: Actor, filters: ComplianceFilters) {
  insist(permits(actor, 'reports'), 'forbidden', 403)
  // Agent work belongs to authors, reviewers and managers; a custom role's reports show none of it.
  const preparer = actor.owner || ['author', 'reviewer', 'manager'].some(role => actor.roles.has(role as never))
  const at = now()
  const [report, teams, memberTeams, work, blocked, reminded, proposals, approved, declined] = await Promise.all([
    trainingReport(env, actor, { course: filters.course, team: filters.team, status: 'all' }),
    all<{ id: string; name: string; people: number }>(env, 'SELECT t.id, t.name, COUNT(tm.member_id) AS people FROM beam_teams t LEFT JOIN beam_team_members tm ON tm.team_id = t.id WHERE (? IS NULL OR t.id IN (SELECT value FROM json_each(?))) GROUP BY t.id ORDER BY people DESC, t.name', teamScope(actor, 'reports'), teamScope(actor, 'reports')),
    all<{ member: string; name: string }>(env, 'SELECT tm.member_id AS member, t.name FROM beam_team_members tm JOIN beam_teams t ON t.id = tm.team_id ORDER BY t.name'),
    queues(env, actor),
    all<{ id: string }>(env, `SELECT a.id FROM beam_assignments a WHERE a.status = 'open' AND a.prerequisite_course_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM beam_completions c WHERE c.learner_id = a.learner_id AND c.course_id = a.prerequisite_course_id AND (c.expires_at IS NULL OR c.expires_at > ?))`, at),
    all<{ assignment: string; at: number }>(env, 'SELECT assignment_id AS assignment, MAX(created_at) AS at FROM beam_reminder_messages GROUP BY assignment_id'),
    ...['waiting', 'approved', 'declined'].map(state => preparer ? listProposals(env, actor, state) : Promise.resolve([] as Awaited<ReturnType<typeof listProposals>>)),
  ])
  const waiting = proposals.filter(proposal => proposal.canDecide)
  const rows = report.rows.filter(row => row.status !== 'cancelled')
  const count = (status: Queue) => rows.filter(row => row.status === status).length
  const counts = Object.fromEntries(QUEUES.map(status => [status, count(status)])) as Record<Queue, number>
  const teamOf = new Map<string, string>()
  for (const row of memberTeams) if (!teamOf.has(row.member)) teamOf.set(row.member, row.name)
  const exhausted = new Set(work.attemptsExhausted.map(row => row.id)), prerequisite = new Set(blocked.map(row => row.id))
  const remindedAt = new Map(reminded.map(row => [row.assignment, row.at]))
  // A waiting plan touches a record when it reminds that assignment or assigns that person that course.
  const planFor = (row: any) => waiting.find(proposal => proposal.kind === 'reminders' ? proposal.payload.items.some((item: any) => item.assignment === row.assignment)
    : proposal.kind === 'assignment_plan' && proposal.payload.items.some((item: any) => item.learner === row.learner && item.course === row.course))

  function standing(row: any): Standing {
    if (row.status === 'completed') return { label: 'Completed', tone: 'done' }
    if (row.status === 'expiring') return planFor(row) ? { label: 'Renewal plan waiting', tone: 'waiting' } : { label: 'Renewal not assigned', tone: 'late' }
    if (row.quizGrading || row.practical?.state === 'awaiting_review') return { label: 'Waiting on assessor', tone: 'waiting' }
    if (exhausted.has(row.assignment)) return { label: 'Out of quiz attempts', tone: 'late' }
    if (prerequisite.has(row.assignment)) return { label: 'Prerequisite not done', tone: 'waiting' }
    if (planFor(row)) return { label: 'Reminder drafted', tone: 'waiting' }
    if (remindedAt.has(row.assignment)) return { label: 'Reminder sent', tone: 'waiting' }
    return row.status === 'overdue' ? { label: 'No reminder yet', tone: 'late' } : { label: row.lessonsDone ? 'In progress' : 'Not started', tone: row.lessonsDone ? 'waiting' : 'late' }
  }
  // Whole days between the record's due date and today, on the calendar of the record's own zone.
  const daysFromDue = (row: any) => row.dueAt ? calendarDays(row.dueAt, at, row.timezone) : null
  const shaped: any[] = rows.map((row: any) => ({ ...row, key: row.assignment ?? row.completion ?? `${row.course}:${row.learner}`, team: teamOf.get(row.learner) ?? null, standing: standing(row), days: daysFromDue(row), plan: planFor(row) ?? null }))
  const needle = filters.q.toLowerCase()
  const order: Record<Queue, (a: any, b: any) => number> = {
    overdue: (a, b) => b.days - a.days || a.learnerName.localeCompare(b.learnerName),
    open: (a, b) => a.dueAt - b.dueAt,
    expiring: (a, b) => a.expiresAt - b.expiresAt,
    completed: (a, b) => b.completedAt - a.completedAt,
  }
  const queue = shaped.filter(row => row.status === filters.status && (!needle || `${row.learnerName} ${row.courseTitle} ${row.team ?? ''}`.toLowerCase().includes(needle))).sort(order[filters.status])
  // With nothing chosen, the panel opens on the record that needs a decision first: the first record in this queue that
  // a waiting plan names, in the plan's own order (newest plan first); then the queue's first record.
  const planned = waiting.flatMap(proposal => proposal.payload.items ?? []).map((item: any) => queue.find(row => item.assignment ? row.assignment === item.assignment : row.learner === item.learner && row.course === item.course)).find(Boolean)
  const selected = queue.find(row => row.key === filters.select) ?? planned ?? queue[0] ?? null

  const coverage = [...new Set(rows.map(row => row.course))].map(course => {
    const mine = rows.filter(row => row.course === course), of = (status: Queue) => mine.filter(row => row.status === status).length
    // A course total can span several frozen titles. A person's sort position must not choose its label.
    const revisions = [...new Map(mine.map(row => [row.revisionNumber, row.courseTitle])).entries()].sort(([a], [b]) => b - a)
    return { course, title: revisions[0][1], revisions: revisions.map(([number]) => number), learners: new Set(mine.map(row => row.learner)).size, total: mine.length, completed: of('completed'), expiring: of('expiring'), overdue: of('overdue'), open: of('open') }
  }).sort((a, b) => b.total - a.total || a.title.localeCompare(b.title))

  // The strip's recent activity: each proposal's preparation and decision, newest first.
  const activity = [...proposals, ...approved, ...declined].flatMap(proposal => [
    { at: proposal.createdAt as number, who: proposal.viaAgent || proposal.agent ? `${proposal.preparedByName}'s agent` : proposal.preparedByName as string, verb: 'prepared', title: proposal.title as string },
    ...(proposal.decidedAt ? [{ at: proposal.decidedAt as number, who: proposal.decidedByName as string, verb: proposal.state === 'approved' ? 'approved' : 'declined', title: proposal.title as string }] : []),
  ]).sort((a, b) => b.at - a.at).slice(0, 4)

  let detail = null
  if (selected?.assignment) {
    const [assessment] = await all<{ assessor: string | null; assessorName: string | null; hasPractical: number; maxAttempts: number | null; extra: number; prerequisiteTitle: string | null; email: string }>(env, `SELECT s.assessor_id AS assessor, am.name AS assessorName, s.practical_instructions IS NOT NULL AS hasPractical, s.max_attempts AS maxAttempts, a.extra_attempts AS extra, pc.title AS prerequisiteTitle, m.email
      FROM beam_assignments a JOIN beam_members m ON m.id = a.learner_id LEFT JOIN beam_assessment_revisions s ON s.course_revision_id = a.course_revision_id LEFT JOIN beam_members am ON am.id = s.assessor_id LEFT JOIN beam_courses pc ON pc.id = a.prerequisite_course_id WHERE a.id = ?`, selected.assignment)
    detail = { ...assessment, exhausted: exhausted.has(selected.assignment), blocked: prerequisite.has(selected.assignment), remindedAt: remindedAt.get(selected.assignment) ?? null }
  } else if (selected) {
    const [person] = await all<{ email: string }>(env, 'SELECT email FROM beam_members WHERE id = ?', selected.learner)
    detail = { email: person?.email, assessor: null, assessorName: null, hasPractical: 0, maxAttempts: null, extra: 0, prerequisiteTitle: null, exhausted: false, blocked: false, remindedAt: null }
  }
  // AUTO-006: blockers waiting for a decision and the records a deferral or exemption holds now.
  const excepted = shaped.filter(row => row.status === 'deferred' || row.status === 'exempt')
  return { filters, window: report.window, counts, total: rows.length, teams, queue, selected, detail, coverage, waiting, activity, renewals: work.renewals.length, blockers: work.blockers, excepted, at }
}
export type ComplianceView = Awaited<ReturnType<typeof complianceView>>

// LIB-002: a human reviewer binds each state requirement to a published edition.
const california = { initialMonths: 6, renewalMonths: 24, interactive: true }
export const STATE_PROGRAMS = {
  CA: { label: 'California', requirements: [
    { ...california, audience: 'supervisor', label: 'Supervisors', minutes: 120 },
    { ...california, audience: 'non_supervisor', label: 'Non-supervisors', minutes: 60 },
  ] },
  NY: { label: 'New York', requirements: [
    { audience: 'all', label: 'All employees', minutes: 0, interactive: true, initialMonths: 12, renewalMonths: 12 },
  ] },
  IL: { label: 'Illinois', requirements: [
    { audience: 'all', label: 'All employees', minutes: 0, interactive: false, initialMonths: 12, renewalMonths: 12 },
  ] },
} as const

export function canReviewPrograms(actor: Actor) {
  return !actor.agent && !actor.viewAs && (actor.owner || actor.roles.has('reviewer'))
}

export async function programsView(env: Bindings, actor: Actor) {
  insist(canReviewPrograms(actor), 'forbidden', 403)
  const [approved, editions, requirements, blockers] = await Promise.all([
    all<{ id: string; state: string; locations: string; note: string; approvedAt: number; reviewer: string }>(env,
      `SELECT p.id,p.state,p.locations_json AS locations,p.review_note AS note,p.approved_at AS approvedAt,m.name AS reviewer
       FROM beam_compliance_active a JOIN beam_compliance_programs p ON p.id=a.program_id JOIN beam_members m ON m.id=p.approved_by
       WHERE ?1=1 OR NOT EXISTS(SELECT 1 FROM beam_compliance_requirements r JOIN beam_courses c ON c.id=r.course_id
         WHERE r.program_id=p.id AND c.reviewer_id<>?2)`, Number(actor.owner), actor.id),
    all<{ id: string; course: string; title: string; number: number; durationMinutes: number | null; language: string }>(env,
      `SELECT r.id,r.course_id AS course,r.title,r.number,c.duration_minutes AS durationMinutes,c.language
       FROM beam_course_revisions r JOIN beam_courses c ON c.id=r.course_id
       WHERE c.retired_at IS NULL AND c.archived_at IS NULL AND (?1=1 OR c.reviewer_id=?2)
         AND (c.published_revision_id=r.id OR EXISTS(SELECT 1 FROM beam_compliance_requirements req
           JOIN beam_compliance_active active ON active.program_id=req.program_id WHERE req.revision_id=r.id))
       ORDER BY r.title,r.number`, Number(actor.owner), actor.id),
    all<{ id: string; program: string; audience: string; course: string; revision: string; title: string; number: number; minutes: number; interactive: number; initialMonths: number; renewalMonths: number; leadDays: number }>(env,
      `SELECT r.id,r.program_id AS program,r.audience,r.course_id AS course,r.revision_id AS revision,v.title,v.number,r.minutes,r.interactive,
        r.initial_months AS initialMonths,r.renewal_months AS renewalMonths,r.lead_days AS leadDays
       FROM beam_compliance_requirements r JOIN beam_compliance_active a ON a.program_id=r.program_id
       JOIN beam_course_revisions v ON v.id=r.revision_id`),
    actor.owner ? all<{ state: string; member: string; name: string; assignment: string; title: string }>(env,
      `SELECT p.state,p.member_id AS member,m.name,a.id AS assignment,c.title
       FROM beam_compliance_placements p JOIN beam_compliance_requirements r ON r.id=p.requirement_id
       JOIN beam_members m ON m.id=p.member_id JOIN beam_courses c ON c.id=r.course_id
       JOIN beam_assignments a ON a.learner_id=p.member_id AND a.course_id=r.course_id
       WHERE p.employment='active' AND a.status='open' AND a.course_revision_id<>p.revision_id
         AND a.compliance_requirement_id IS NULL ORDER BY p.state,m.name,a.id`) : [],
  ])
  return { templates: STATE_PROGRAMS, editions, blockers, approved: approved.map(program => ({
    ...program, locations: JSON.parse(program.locations) as string[], requirements: requirements.filter(row => row.program === program.id),
  })) }
}

export async function approveProgram(env: Bindings, actor: Actor, input: Input) {
  insist(!actor.agent && !actor.viewAs, 'human_session_required', 403)
  requireRole(actor, 'reviewer')
  const state = input.text('state')
  insist(Object.hasOwn(STATE_PROGRAMS, state), 'invalid_program_state')
  const template = STATE_PROGRAMS[state as keyof typeof STATE_PROGRAMS]
  const previous = input.text('previous', { optional: true }) || null
  // SQLite folds ASCII in directory comparisons. Apply the same normalization here.
  const locations = [...new Set(input.text('locations', { max: 1600 }).split(/\r?\n/)
    .map(location => location.trim().replace(/[A-Z]/g, letter => letter.toLowerCase())).filter(Boolean))]
  insist(locations.length && locations.length <= 30 && locations.every(location => location.length <= 80), 'invalid_program_locations')
  insist(input.flag('qualified'), 'program_review_required')
  const note = input.text('note', { max: 1200 })
  const requirements = await Promise.all(template.requirements.map(async defaults => {
    const key = defaults.audience
    const revision = input.text(`revision_${key}`)
    const edition = await one<{ course: string; reviewer: string }>(env, `SELECT c.id AS course,c.reviewer_id AS reviewer
      FROM beam_course_revisions v JOIN beam_courses c ON c.id=v.course_id
      WHERE v.id=?1 AND c.retired_at IS NULL AND c.archived_at IS NULL
      AND (c.published_revision_id=v.id OR EXISTS(SELECT 1 FROM beam_compliance_requirements r
        WHERE r.program_id=?2 AND r.revision_id=v.id))`, revision, previous)
    insist(edition, 'program_edition_unavailable', 409)
    insist(actor.owner || edition.reviewer === actor.id, 'named_reviewer_required', 403)
    const renewalMonths = input.integer(`renewalMonths_${key}`, { min: 1, max: defaults.renewalMonths, optional: true }) ?? defaults.renewalMonths
    const maxLead = Math.min(90, 28 * renewalMonths - 1)
    return { id: newId(), audience: key, course: edition.course, revision,
      minutes: input.integer(`minutes_${key}`, { min: defaults.minutes, max: 1440, optional: true }) ?? defaults.minutes,
      interactive: defaults.interactive || input.flag(`interactive_${key}`),
      initialMonths: input.integer(`initialMonths_${key}`, { max: defaults.initialMonths, optional: true }) ?? defaults.initialMonths,
      renewalMonths,
      leadDays: input.integer(`leadDays_${key}`, { max: maxLead, optional: true }) ?? Math.min(30, maxLead) }
  }))
  insist(new Set(requirements.map(row => row.course)).size === requirements.length, 'program_editions_must_differ')
  const id = newId(), at = now(), locationJson = JSON.stringify(locations), rules = JSON.stringify(requirements)
  // Fence concurrent reviews and prevent a location or course from belonging to two states.
  const [saved] = await env.DB.batch([
    stmt(env, `INSERT INTO beam_compliance_programs(id,state,locations_json,review_note,approved_by,approved_at)
      SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT program_id FROM beam_compliance_active WHERE state=?2) IS ?7
        AND NOT EXISTS(SELECT 1 FROM beam_compliance_active a JOIN beam_compliance_programs p ON p.id=a.program_id
          JOIN json_each(p.locations_json) l WHERE a.state<>?2 AND l.value IN (SELECT value FROM json_each(?3)))
        AND NOT EXISTS(SELECT 1 FROM beam_compliance_active a JOIN beam_compliance_requirements r ON r.program_id=a.program_id
          WHERE a.state<>?2 AND r.course_id IN (SELECT json_extract(value,'$.course') FROM json_each(?8)))
        AND NOT EXISTS(SELECT 1 FROM json_each(?8) rule JOIN beam_courses c ON c.id=json_extract(rule.value,'$.course')
          WHERE c.retired_at IS NOT NULL OR c.archived_at IS NOT NULL
          OR (?9=0 AND c.reviewer_id<>?5)
          OR (c.published_revision_id IS NOT json_extract(rule.value,'$.revision') AND NOT EXISTS(
            SELECT 1 FROM beam_compliance_requirements r WHERE r.program_id=?7 AND r.revision_id=json_extract(rule.value,'$.revision'))))`,
      id, state, locationJson, note, actor.id, at, previous, rules, Number(actor.owner)),
    ...requirements.map(rule => stmt(env, `INSERT INTO beam_compliance_requirements
      (id,program_id,audience,course_id,revision_id,minutes,interactive,initial_months,renewal_months,lead_days)
      SELECT ?,?,?,?,?,?,?,?,?,? FROM beam_compliance_programs WHERE id=?`,
      rule.id, id, rule.audience, rule.course, rule.revision, rule.minutes, rule.interactive ? 1 : 0, rule.initialMonths, rule.renewalMonths, rule.leadDays, id)),
    stmt(env, `INSERT INTO beam_compliance_active(state,program_id) SELECT state,id FROM beam_compliance_programs WHERE id=?
      ON CONFLICT(state) DO UPDATE SET program_id=excluded.program_id`, id),
    stmt(env, `INSERT INTO beam_audit(at,actor,action,subject,detail) SELECT ?,?,'compliance.approve',?,? WHERE changes()=1`,
      at, actor.id, id, JSON.stringify({ state, locations, requirements, note, previous })),
    stmt(env, `INSERT INTO beam_automation_controls(kind,rule_id,mode)
      SELECT control.kind,replacement.id,control.mode FROM beam_compliance_requirements replacement
      JOIN beam_compliance_requirements old ON old.program_id=?1 AND old.audience=replacement.audience
      JOIN beam_automation_controls control ON control.rule_id=old.id AND control.kind IN ('audience','renewal')
      WHERE replacement.program_id=?2
      UNION ALL
      SELECT 'audience',p.id,control.mode FROM beam_compliance_programs p
      JOIN beam_automation_controls control ON control.kind='audience' AND control.rule_id=?1 WHERE p.id=?2`, previous, id),
  ])
  insist(saved.meta.changes === 1, 'program_approval_conflict', 409)
  return { id, state, requirements }
}
