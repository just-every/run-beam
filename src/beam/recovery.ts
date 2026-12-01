// Recovery uses current in-product HR, delivery and assessor facts.
import type { Bindings } from '../auth.server'
import type { Actor } from './actor'
import type { Kind } from './agent-work'
import { all, commit, insist, newId, now, one, stmt } from './core'
import { escalationQueue, runEscalations } from './escalations'
import { Input } from './input'
import { grantCoverage } from './managers'
import { attemptChain } from './moves'
import { recoverySeat, recoverySessionQuery, type RecoverySession } from './registrations'
import { validTimezone, zonedInstant } from './time'

async function currentRecovery(env: Bindings, actor: Actor, assignment: string, team: string) {
 const item = (await escalationQueue(env, actor)).find(row => row.assignment === assignment)
 insist(item, 'recovery_not_available', 409)
 insist(await one(env, 'SELECT 1 FROM beam_team_members WHERE team_id=? AND member_id=?', team, item.learner), 'recovery_team_mismatch', 403)
 insist(actor.owner || await one(env, "SELECT 1 FROM beam_team_managers WHERE team_id=? AND member_id=? AND kind='direct' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)", team, actor.id, now()), 'current_direct_manager_required', 403)
 return item
}

export const recoveryKind: Kind = {
 label: 'Overdue recovery', prepare: ['manager'],
 async validate(env, actor, value) {
  insist(value && typeof value === 'object' && !Array.isArray(value), 'invalid_recovery')
  const p = value as Record<string, unknown>
  insist(Object.keys(p).every(key => ['assignment', 'team', 'substitute', 'expiresOn'].includes(key)), 'unsupported_recovery_action')
  const input = Input.of(p), assignment = input.text('assignment'), team = input.text('team'), substitute = input.text('substitute'), expiresOn = input.text('expiresOn', { max: 10 })
  const facts = await currentRecovery(env, actor, assignment, team)
  insist(await one(env, "SELECT 1 FROM beam_members m JOIN oa_operators o ON o.id=m.operator_id WHERE m.id=? AND m.employment='active' AND o.status='active'", substitute), 'substitute_unavailable', 409)
  insist(/^\d{4}-\d{2}-\d{2}$/.test(expiresOn) && Date.parse(expiresOn+'T23:59:59Z')>now(), 'coverage_end_required')
  return { assignment, team, substitute, expiresOn, originalDueAt: facts.dueAt,
   facts: { onLeave: facts.onLeave, noContactRoute: facts.noContactRoute, attemptsExhausted: facts.attemptsExhausted, missingAssessorCapacity: facts.missingAssessorCapacity, failures: facts.failures, currentManagers: facts.reachesNow },
   plan: 'Appoint the selected temporary manager to arrange a paid-work assessor slot after leave. Escalate through current delivery policy; retain the original deadline and assessment evidence. No assessment is passed and no date is backdated.',
   missing: ['Return date and a suitable paid-work slot need human confirmation. No provider calendar is inferred.'] }
 },
 async mayDecide(env, actor, payload) { await currentRecovery(env, actor, payload.assignment, payload.team) },
 async apply(env, actor, { payload }) {
  const facts = await currentRecovery(env, actor, payload.assignment, payload.team)
  insist(facts.dueAt === payload.originalDueAt && JSON.stringify({ onLeave: facts.onLeave, noContactRoute: facts.noContactRoute, attemptsExhausted: facts.attemptsExhausted, missingAssessorCapacity: facts.missingAssessorCapacity, failures: facts.failures, currentManagers: facts.reachesNow }) === JSON.stringify(payload.facts), 'recovery_changed', 409)
  insist(await one(env, "SELECT 1 FROM beam_members m JOIN oa_operators o ON o.id=m.operator_id WHERE m.id=? AND m.employment='active' AND o.status='active'", payload.substitute), 'substitute_unavailable', 409)
  const coverage = await grantCoverage(env, actor, Input.of({ team: payload.team, member: payload.substitute, expiresOn: payload.expiresOn, reason: 'Human-approved overdue recovery; arrange paid work and preserve original evidence.' }))
  const delivery = await runEscalations(env, true, payload.assignment)
  return { coverage, delivery, originalDueAt: payload.originalDueAt, assessmentUnchanged: true }
 },
}

// An active cover takes precedence over direct managers of the confirmed team.
const liveManagers = `SELECT g.team_id, g.member_id, g.kind FROM beam_team_managers g
 JOIN beam_members m ON m.id = g.member_id JOIN oa_operators o ON o.id = m.operator_id
 WHERE m.employment = 'active' AND o.status = 'active' AND m.erasure_pending = 0 AND m.erased_at IS NULL
   AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > p.at)`
const managesRecovery = `EXISTS (SELECT 1 FROM (${liveManagers}) g WHERE g.team_id = t.team_id AND g.member_id = p.actor
 AND (g.kind = 'coverage' OR NOT EXISTS (SELECT 1 FROM (${liveManagers}) c WHERE c.team_id = t.team_id AND c.kind = 'coverage')))`

const teamAssignments = `FROM (SELECT ? AS actor, ? AS at) p CROSS JOIN beam_assignments a
 JOIN beam_team_members t ON t.member_id = a.learner_id`
const recoverable = `SELECT a.id AS assignment, a.learner_id AS learner, a.course_id AS course, a.due_at AS dueAt,
    t.team_id AS team, tname.name AS teamName, learner.name AS learnerName, c.title AS courseTitle, r.assessor_id AS assessor, p.at
 ${teamAssignments}
 JOIN beam_teams tname ON tname.id = t.team_id
 JOIN beam_members learner ON learner.id = a.learner_id
 LEFT JOIN oa_operators learner_access ON learner_access.id = learner.operator_id
 JOIN beam_assessment_revisions r ON r.course_revision_id = a.course_revision_id
 JOIN beam_courses c ON c.id = a.course_id
 JOIN beam_members assessor ON assessor.id = r.assessor_id
 JOIN oa_operators assessor_access ON assessor_access.id = assessor.operator_id
 WHERE ${managesRecovery} AND a.status = 'open' AND a.due_at < p.at AND learner.employment = 'active'
   AND (learner_access.status IS NULL OR learner_access.status = 'active') AND learner.erasure_pending = 0 AND learner.erased_at IS NULL
   AND assessor.employment = 'active' AND assessor_access.status = 'active' AND assessor.erasure_pending = 0 AND assessor.erased_at IS NULL
   AND r.practical_instructions <> ''
   AND NOT EXISTS (${attemptChain('a.id')} SELECT 1 FROM beam_attempts t
     WHERE t.assignment_id IN (SELECT id FROM chain) AND t.reset_id IS NULL AND t.kind = 'practical' AND t.state = 'accepted')
   AND NOT EXISTS (SELECT 1 FROM beam_session_registrations rr
     WHERE rr.course_id = a.course_id AND rr.learner_id = a.learner_id AND rr.state = 'registered')
   AND EXISTS (SELECT 1 FROM beam_member_roles ar WHERE ar.member_id = assessor.id AND ar.role = 'assessor')
   AND EXISTS (SELECT 1 FROM beam_instructor_grants g WHERE g.member_id = assessor.id AND g.revoked_at IS NULL
     AND (g.expires_at IS NULL OR g.expires_at > p.at) AND (g.unit_id IS NULL OR g.unit_id = c.unit_id))
   AND NOT EXISTS (SELECT 1 FROM beam_exceptions e WHERE e.assignment_id = a.id AND e.ends_at > p.at)
   AND (a.prerequisite_course_id IS NULL OR EXISTS (SELECT 1 FROM beam_completions x
     WHERE x.learner_id = a.learner_id AND x.course_id = a.prerequisite_course_id AND (x.expires_at IS NULL OR x.expires_at > p.at)))`

const windowQuery = `SELECT a.*, w.id AS window, w.starts_at AS startsAt, w.ends_at AS endsAt, w.timezone, w.confirmed_by AS confirmedBy
 FROM (${recoverable}) a JOIN beam_recovery_windows w ON w.assignment_id = a.assignment AND w.team_id = a.team`

export async function recoveryWindowOptions(env: Bindings, actor: Actor) {
 const at = now()
 const [assignments, windows] = await Promise.all([
  all(env, `SELECT a.* FROM (${recoverable}) a ORDER BY a.dueAt, a.learnerName, a.teamName`, actor.id, at),
  all(env, `${windowQuery} WHERE w.ends_at > a.at ORDER BY w.starts_at, w.id`, actor.id, at),
 ])
 return { assignments, windows }
}

export async function confirmRecoveryWindow(env: Bindings, actor: Actor, input: Input) {
 insist(!actor.agent, 'human_paid_window_required', 403)
 const assignment = input.text('assignment'), team = input.text('team')
 await requireCurrentRecoveryManager(env, actor, { assignment, team })
 const timezone = input.text('timezone', { max: 64 })
 insist(validTimezone(timezone), 'invalid_timezone')
 const startsAt = zonedInstant(input.text('startDate', { max: 10 }), input.text('startTime', { max: 5 }), timezone, { requireExistingTime: true })
 const endsAt = zonedInstant(input.text('endDate', { max: 10 }), input.text('endTime', { max: 5 }), timezone, { requireExistingTime: true })
 const at = now(), id = newId()
 insist(endsAt > startsAt && endsAt > at, 'invalid_paid_window')
 const [saved] = await env.DB.batch([
  stmt(env, `INSERT INTO beam_recovery_windows (id, assignment_id, team_id, starts_at, ends_at, timezone, confirmed_by, confirmed_at)
    SELECT ?, a.assignment, a.team, ?, ?, ?, ?, ? FROM (${recoverable}) a WHERE a.assignment = ? AND a.team = ?`,
    id, startsAt, endsAt, timezone, actor.id, at, actor.id, at, assignment, team),
  stmt(env, `INSERT INTO beam_audit (at, actor, action, subject, detail) SELECT ?, ?, 'recovery.window', ?, ? WHERE changes() = 1`,
    at, actor.id, id, JSON.stringify({ assignment, team, startsAt, endsAt, timezone })),
 ])
 insist(saved.meta.changes === 1, 'recovery_not_available', 409)
 return { id, assignment, team, startsAt, endsAt, timezone }
}

interface RecoveryAuthority {
 assignment: string
 team: string
}

interface PaidRecovery extends RecoveryAuthority {
 window: string
 windowStartsAt: number
 windowEndsAt: number
 windowTimezone: string
 confirmedBy: string
 learner: string
 assessor: string
 originalDueAt: number
 session: RecoverySession
}

async function currentRecoveryManager(env: Bindings, actor: Actor, { assignment, team }: RecoveryAuthority) {
 return !!await one(env, `SELECT 1 ${teamAssignments} WHERE a.id = ? AND t.team_id = ? AND ${managesRecovery}`, actor.id, now(), assignment, team)
}

export async function requireCurrentRecoveryManager(env: Bindings, actor: Actor, payload: RecoveryAuthority) {
 insist(await currentRecoveryManager(env, actor, payload), 'current_recovery_manager_required', 403)
}

export async function preparePaidRecovery(env: Bindings, actor: Actor, value: unknown): Promise<PaidRecovery> {
 insist(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => key === 'window'), 'unsupported_recovery_action')
 const window = Input.of(value as Record<string, unknown>).text('window')
 const params = [actor.id, now(), window]
 const confirmed = await one(env, `${windowQuery} WHERE w.id = ?`, ...params)
 insist(confirmed, 'recovery_window_unavailable', 409)
 const candidate = await one<Omit<RecoverySession, 'schedule'> & { scheduleJson: string }>(env, `SELECT id, title, timezone, sequence, startsAt, endsAt, meetings, format, location, scheduleJson
   FROM (${recoverySessionQuery(`${windowQuery} WHERE w.id = ?`)}) ORDER BY startsAt, id LIMIT 1`, ...params)
 insist(candidate, 'recovery_session_unavailable', 409)
 const { scheduleJson, ...session } = candidate
 return { window, windowStartsAt: confirmed.startsAt, windowEndsAt: confirmed.endsAt, windowTimezone: confirmed.timezone,
  confirmedBy: confirmed.confirmedBy, assignment: confirmed.assignment, team: confirmed.team, learner: confirmed.learner, assessor: confirmed.assessor,
  originalDueAt: confirmed.dueAt, session: { ...session, schedule: JSON.parse(scheduleJson) } }
}

/** Book the seat and record exact-payload approval in the same transaction. */
export async function approvePaidRecovery(env: Bindings, actor: Actor, proposal: { id: string; sha256: string; note: string | null }, payload: PaidRecovery) {
 const at = now()
 const windows = `${windowQuery} WHERE w.id = ? AND a.dueAt = ?`
 const seat = recoverySeat(env, { sql: recoverySessionQuery(windows), params: [actor.id, at, payload.window, payload.originalDueAt] },
  payload.session, payload.learner, proposal.id, at)
 const result = { session: payload.session.id, registration: seat.registration, originalDueAt: payload.originalDueAt }
 const [booked] = await env.DB.batch([
  ...seat.statements,
  stmt(env, `UPDATE beam_agent_proposals SET state = 'approved', decided_by = ?, decided_at = ?, decision_note = ?, result_json = ?
    WHERE id = ? AND ${seat.created}`, actor.id, at, proposal.note, JSON.stringify(result), proposal.id),
  stmt(env, `INSERT INTO beam_audit (at, actor, action, subject, detail)
    SELECT ?, ?, 'agent.approve', ?, ? WHERE ${seat.created}`, at, actor.id, proposal.id,
    JSON.stringify({ kind: 'process_change', sha256: proposal.sha256, note: proposal.note, result })),
 ])
 if (!booked.meta.changes) {
  const current = await one(env, 'SELECT state, withdrawn_at FROM beam_agent_proposals WHERE id = ?', proposal.id)
  insist(!current?.withdrawn_at, 'proposal_withdrawn', 409)
  insist(current?.state === 'waiting', 'proposal_decided', 409)
  await requireCurrentRecoveryManager(env, actor, payload)
  insist(false, 'recovery_session_unavailable', 409)
 }
 return { id: proposal.id, state: 'approved', result }
}

export async function reportRecoveryBounce(env: Bindings, actor: Actor, input: Input) {
 insist(!actor.agent, 'human_delivery_report_required', 403)
 const facts = await currentRecovery(env, actor, input.text('assignment'), input.text('team'))
 const message = input.text('message')
 insist(await one(env, 'SELECT 1 FROM beam_escalation_messages WHERE id=? AND assignment_id=? AND recipient_id=?', message, facts.assignment, facts.learner), 'learner_delivery_not_found', 404)
 await commit(env, [stmt(env, "INSERT OR IGNORE INTO beam_recovery_delivery VALUES(?,'bounced',?,?)", message, actor.id, now())], { actor, action: 'recovery.delivery-reported', subject: facts.assignment, detail: { message, status: 'bounced', source: 'human_report' } })
 return { message, status: 'bounced', source: 'human_report' }
}

export async function recoveryVisible(env: Bindings, actor: Actor, payload: any) {
 if (payload.window) return actor.owner || await currentRecoveryManager(env, actor, payload)
 return actor.owner || actor.managedTeams.includes(payload.team) && !!await one(env, 'SELECT 1 FROM beam_team_members t JOIN beam_assignments a ON a.learner_id=t.member_id WHERE a.id=? AND t.team_id=?', payload.assignment, payload.team)
}
