import type { Bindings } from '../auth.server'
import { all, insist, newId, now, one, stmt } from './core'
import type { Input } from './input'
import { requireBusiness } from './people'
import { portalAdmission } from './portal-admission'
import { zonedInstant } from './time'

const sharedRevisions = `SELECT s.portal_id,r.id,r.title,r.number,r.attendance_percent FROM beam_portal_shares s
 JOIN beam_course_revisions r ON r.id=s.revision_id JOIN beam_courses c ON c.id=r.course_id
 JOIN beam_enterprise_portals p ON p.id=s.portal_id
 WHERE s.revoked_at IS NULL AND r.state IN ('published','superseded')
 AND c.retired_at IS NULL AND c.archived_at IS NULL AND p.kind IN ('customer','partner')`
const sessionScope = `FROM beam_portal_sessions s
 JOIN (${sharedRevisions}) v ON v.portal_id=s.portal_id AND v.id=s.revision_id`
const sessionColumns = `s.id,s.revision_id AS revision,v.title AS courseTitle,v.number AS revisionNumber,
 v.attendance_percent AS requiredPercent,s.title,s.location,s.timezone,s.starts_at AS startsAt,s.minutes`
const rosterScope = `FROM beam_portal_session_registrations g
 JOIN beam_portal_sessions s ON s.id=g.session_id
 JOIN (${sharedRevisions}) v ON v.portal_id=s.portal_id AND v.id=s.revision_id
 JOIN beam_portal_enrollments e ON e.id=g.enrollment_id AND e.portal_id=s.portal_id AND e.revision_id=s.revision_id
 JOIN beam_portal_identities i ON i.id=e.identity_id AND i.portal_id=e.portal_id
 JOIN beam_enterprise_portals p ON p.id=e.portal_id
 JOIN oa_operators o ON o.id=i.operator_id AND o.status='active'`
const activeRoster = `WHERE s.portal_id=?1 AND s.id=?2 AND i.revoked_at IS NULL
 AND i.consent_at IS NOT NULL AND i.consent_version=p.notice_version`

// Versions are append-only. Reports and qualification use the latest record for each registration.
const latestAttendance = `LEFT JOIN beam_portal_attendance a ON a.registration_id=g.id
 AND a.version=(SELECT MAX(history.version) FROM beam_portal_attendance history WHERE history.registration_id=g.id)`
const attendanceMeets = `a.minutes*100 >= s.minutes*revision.attendance_percent`
export const portalAttendanceEvidence = `SELECT a.id
 FROM beam_portal_session_registrations g JOIN beam_portal_sessions s ON s.id=g.session_id
 ${latestAttendance}
 WHERE g.enrollment_id=e.id AND s.portal_id=e.portal_id AND s.revision_id=e.revision_id
 AND ${attendanceMeets} ORDER BY s.starts_at,s.id LIMIT 1`
export const portalAttendanceReport = `SELECT json_group_array(json_object(
 'session',s.id,'title',s.title,'startsAt',s.starts_at,'timezone',s.timezone,'minutes',a.minutes,'scheduledMinutes',s.minutes,
 'qualified',${attendanceMeets}) ORDER BY s.starts_at,s.id)
 FROM beam_portal_session_registrations g JOIN beam_portal_sessions s ON s.id=g.session_id
 ${latestAttendance}
 WHERE g.enrollment_id=e.id AND s.portal_id=e.portal_id AND s.revision_id=e.revision_id`

type Session = {
  id: string; revision: string; courseTitle: string; revisionNumber: number; requiredPercent: number | null
  title: string; location: string; timezone: string; startsAt: number; minutes: number
}
type SessionRegistration = { registration: string; attendanceMinutes: number | null; version: number | null }
type SessionAccess = { portal: string; account: string; identity?: string; owner: boolean; admin: boolean }

export async function readPortalSessions(env: Bindings, access: SessionAccess, query: URLSearchParams) {
  const enrollment = query.get('enrollment'), session = query.get('session'), at = now()
  if (enrollment) {
    insist(access.identity, 'portal_identity_not_found', 404)
    const args = [access.portal, enrollment, access.identity, access.account]
    insist(await one(env, portalAdmission, ...args), 'portal_enrollment_not_found', 404)
    const sessions = await all<Session & Omit<SessionRegistration, 'registration'> & { registration: string | null }>(env, `SELECT ${sessionColumns},
      g.id AS registration,a.minutes AS attendanceMinutes,a.version
      ${sessionScope} JOIN (${portalAdmission}) e ON e.portal_id=s.portal_id AND e.revision_id=s.revision_id
      LEFT JOIN beam_portal_session_registrations g ON g.enrollment_id=e.id AND g.session_id=s.id
      ${latestAttendance} WHERE s.starts_at>?5 OR g.id IS NOT NULL ORDER BY s.starts_at,s.id`, ...args, at)
    return { view: 'learner' as const, enrollment, sessions, at }
  }
  insist(access.admin, 'portal_administrator_required', 403)
  if (session) {
    const row = await one<Session>(env, `SELECT ${sessionColumns} ${sessionScope} WHERE s.portal_id=? AND s.id=?`, access.portal, session)
    insist(row, 'portal_session_not_found', 404)
    const roster = await all<SessionRegistration & { enrollment: string; learner: string }>(env, `SELECT
      g.id AS registration,e.id AS enrollment,i.display_name AS learner,a.minutes AS attendanceMinutes,a.version
      ${rosterScope} ${latestAttendance} ${activeRoster}
      ORDER BY i.display_name,g.id`, access.portal, session)
    return { view: 'roster' as const, session: row, roster, owner: access.owner, at }
  }
  const sessions = await all<Session>(env, `SELECT ${sessionColumns} ${sessionScope} WHERE s.portal_id=? ORDER BY s.starts_at,s.id`, access.portal)
  const revisions = access.owner ? await all<{ id: string; title: string; number: number }>(env,
    `SELECT id,title,number FROM (${sharedRevisions}) WHERE portal_id=? ORDER BY title,number`, access.portal) : []
  const timezone = access.owner ? (await requireBusiness(env)).timezone : ''
  return { view: 'schedule' as const, sessions, revisions, timezone, owner: access.owner }
}
export type PortalSessions = Awaited<ReturnType<typeof readPortalSessions>>

// Guarded writes and their audit events share a batch. Replays/no-ops leave no new audit event.
async function write(env: Bindings, access: SessionAccess, change: D1PreparedStatement, action: string, detail: object, at: number) {
  const [result] = await env.DB.batch([change, stmt(env, `INSERT INTO beam_audit(at,actor,action,subject,detail)
    SELECT ?,?,?,?,? WHERE changes()=1`, at, access.account, action, access.portal, JSON.stringify(detail))])
  return result.meta.changes === 1
}

export async function changePortalSessions(env: Bindings, access: SessionAccess, input: Input) {
  const operation = input.text('operation'), id = newId(), at = now()
  if (operation === 'register') {
    insist(access.identity, 'portal_identity_not_found', 404)
    const enrollment = input.text('enrollment'), session = input.text('session')
    const args = [access.portal, enrollment, access.identity, access.account]
    const eligible = `${sessionScope} JOIN (${portalAdmission}) e ON s.portal_id=e.portal_id AND s.revision_id=e.revision_id
      JOIN oa_operators o ON o.id=?4 AND o.status='active'`
    const target = await one<{ revision: string; startsAt: number }>(env,
      `SELECT e.revision_id AS revision,s.starts_at AS startsAt ${eligible} WHERE s.id=?5`, ...args, session)
    insist(target, 'portal_session_not_found', 404)
    const current = () => one<{ id: string }>(env, `SELECT g.id ${eligible}
      JOIN beam_portal_session_registrations g ON g.session_id=s.id AND g.enrollment_id=e.id WHERE s.id=?5`, ...args, session)
    const existing = await current()
    if (existing) return { registration: existing.id, enrollment, session }
    insist(target.startsAt > at, 'portal_registration_closed', 409)
    await write(env, access, stmt(env, `INSERT INTO beam_portal_session_registrations
      SELECT ?6,s.id,e.id,?7 ${eligible} WHERE s.id=?5 AND s.starts_at>?7 ON CONFLICT(session_id,enrollment_id) DO NOTHING`,
    ...args, session, id, at), 'portal.session.register', { session, enrollment, revision: target.revision, identity: access.identity }, at)
    const registered = await current()
    insist(registered, 'portal_session_not_found', 404)
    return { registration: registered.id, enrollment, session }
  }

  insist(access.owner, 'portal_owner_required', 403)
  const currentOwner = "EXISTS(SELECT 1 FROM oa_operators WHERE id=? AND status='active' AND role='owner')"
  if (operation === 'schedule') {
    const revision = input.text('revision')
    const title = input.text('title', { max: 120 }), location = input.text('location', { max: 160 })
    const timezone = input.text('timezone', { optional: true, max: 64 }) || (await requireBusiness(env)).timezone
    const startsAt = zonedInstant(input.text('date'), input.text('time'), timezone)
    const minutes = input.integer('minutes', { min: 15, max: 720 })!
    insist(startsAt > at, 'session_in_past')
    const scheduled = await write(env, access, stmt(env, `INSERT INTO beam_portal_sessions
      SELECT ?,v.portal_id,v.id,?,?,?,?,?,?,? FROM (${sharedRevisions}) v WHERE v.portal_id=? AND v.id=? AND ${currentOwner}`,
    id, title, location, timezone, startsAt, minutes, access.account, at, access.portal, revision, access.account),
    'portal.session.schedule', { session: id, revision, startsAt, minutes, timezone }, at)
    insist(scheduled, 'portal_revision_not_found', 404)
    return { session: id }
  }

  insist(operation === 'attendance', 'invalid_operation')
  const session = input.text('session'), registration = input.text('registration')
  const version = input.integer('version', { optional: true }) ?? 0
  const reason = version > 0 ? input.text('reason', { max: 200 }) : null
  const target = await one<{ minutes: number; endsAt: number; revision: string; enrollment: string; identity: string }>(env,
    `SELECT s.minutes,s.starts_at+s.minutes*60000 AS endsAt,e.revision_id AS revision,e.id AS enrollment,i.id AS identity
    ${rosterScope} ${activeRoster} AND g.id=?3`, access.portal, session, registration)
  insist(target, 'portal_registration_not_found', 404)
  insist(target.endsAt <= at, 'portal_session_not_ended', 409)
  const minutes = input.integer('minutes', { min: 0, max: target.minutes })!
  const recorded = await write(env, access, stmt(env, `INSERT INTO beam_portal_attendance
    SELECT ?4,g.id,?5+1,?6,?7,?8,?9 ${rosterScope} ${activeRoster} AND g.id=?3
    AND s.starts_at+s.minutes*60000<=?9
    AND COALESCE((SELECT MAX(version) FROM beam_portal_attendance WHERE registration_id=g.id),0)=?5
    AND ${currentOwner}`, access.portal, session, registration, id, version, minutes, reason, access.account, at, access.account),
  'portal.session.attendance', { session, registration, attendance: id, revision: target.revision, enrollment: target.enrollment, identity: target.identity, minutes, version: version + 1 }, at)
  insist(recorded, 'portal_attendance_changed', 409)
  return { attendance: id, session, version: version + 1 }
}
