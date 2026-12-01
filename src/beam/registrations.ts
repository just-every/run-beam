// LIVE-001 and LIVE-002: choosing a session, its seats and its waitlist. A learner with an open assignment of the course
// chooses a session once the assignment's prerequisite is complete and before the session's registration deadline; one
// session per course, and switching keeps the earlier registration as cancelled. A session with a capacity holds that
// many seats: registered learners plus open seat offers. When it is full the learner joins its waitlist instead (keeping
// any other session of the course they hold). When a seat opens, the session's policy either offers it to the next
// waiting learner for a set number of hours or assigns it straight away; next is the earliest to join, or under the
// due-date order the one whose assignment is due soonest. Every seat is taken inside one D1 transaction that counts the
// seats first, so simultaneous bookings, offers and switches never oversell. Expired offers are swept on a schedule
// and when sessions are read or written. Waitlist entries keep their end state and every step is a roster event.
import type { Bindings } from '../auth.server'
import type { Actor } from './actor'
import { all, auditVia, BeamError, commit, insist, newId, now, one, stmt, type Row } from './core'
import type { Input } from './input'
import { currentCompletion, prerequisiteMet } from './learning'
import { zonedInstant } from './time'

export const FIRST = '(SELECT MIN(starts_at) FROM beam_session_meetings m WHERE m.session_id = s.id)'
const REGISTRATION_OPEN = `s.state = 'scheduled' AND ${FIRST} > ?3 AND (s.registration_closes_at IS NULL OR s.registration_closes_at > ?3)`
export const POLICIES = ['offer', 'assign'] as const
export const ORDERS = ['joined', 'due'] as const
/** True while session s has a free seat (no capacity means unlimited). */
const HAS_CAPACITY = `(s.capacity IS NULL OR s.capacity > (SELECT COUNT(*) FROM beam_session_registrations r WHERE r.course_id = s.course_id AND r.session_id = s.id AND r.state = 'registered')
  + (SELECT COUNT(*) FROM beam_session_waitlist w WHERE w.session_id = s.id AND w.state = 'offered'))`
// Installation archives keep the roster but omit operator accounts. An absent account alone does not close a wait.
const eligible = (at: string) => `EXISTS (SELECT 1 FROM beam_assignments a
  JOIN beam_members m ON m.id = a.learner_id LEFT JOIN oa_operators o ON o.id = m.operator_id
  WHERE a.id = w.assignment_id AND a.status = 'open' AND m.employment <> 'terminated'
    AND m.erasure_pending = 0 AND m.erased_at IS NULL AND o.status IS NOT 'inactive'
    AND (a.prerequisite_course_id IS NULL OR EXISTS (${currentCompletion('a.learner_id', 'a.prerequisite_course_id', at)})))`

const event = (env: Bindings, session: string, learner: string, kind: string, detail: unknown = {}, when = '1') =>
  stmt(env, `INSERT INTO beam_session_events (id, session_id, learner_id, at, kind, detail) SELECT ?, ?, ?, ?, ?, ? WHERE ${when}`, newId(), session, learner, now(), kind, JSON.stringify(detail))

const sessionAudit = (env: Bindings, actor: Actor, action: string, session: string, detail: unknown = {}) =>
  stmt(env, 'INSERT INTO beam_audit (at, actor, action, subject, detail, via) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1',
    now(), actor.id, action, session, JSON.stringify(detail), auditVia(actor))

/** Seat settings: capacity (blank for unlimited), an optional registration deadline in the session's zone that is not
 * after its first meeting, what happens when a seat opens, how long an offer lasts and the waitlist order. */
export function readSeats(input: Input, timezone: string, firstStart: number) {
  const capacity = input.integer('capacity', { min: 1, max: 1000, optional: true })
  const closesDate = input.text('closesDate', { optional: true, max: 10 })
  const closesAt = closesDate ? zonedInstant(closesDate, input.text('closesTime', { optional: true, max: 5 }) || '23:59', timezone) : null
  insist(closesAt === null || closesAt <= firstStart, 'deadline_after_start')
  const policy = input.text('policy', { optional: true }) || 'offer'
  insist((POLICIES as readonly string[]).includes(policy), 'invalid_policy')
  const order = input.text('order', { optional: true }) || 'joined'
  insist((ORDERS as readonly string[]).includes(order), 'invalid_order')
  return { capacity, closesAt, policy, order, offerHours: input.integer('offerHours', { min: 1, max: 168, optional: true }) ?? 24 }
}

const loadSession = (env: Bindings, id: string) => one(env, `SELECT s.*, ${FIRST} AS first FROM beam_sessions s WHERE s.id = ?`, id)

/** Ends offers whose time has passed and passes their seats on. */
export async function sweep(env: Bindings, session?: string) {
  const at = now()
  // Include already-free seats so an interrupted run can resume after committing expirations or switches.
  const sessions = await all<{ id: string }>(env, `WITH active_waits AS (
    SELECT session_id, MIN(CASE WHEN state = 'offered' THEN offer_expires_at END) AS first_expiry,
      MAX(state = 'waiting') AS waiting
    FROM beam_session_waitlist WHERE state IN ('waiting', 'offered') ${session ? 'AND session_id = ?2' : ''} GROUP BY session_id
  ) SELECT s.id FROM active_waits w JOIN beam_sessions s ON s.id = w.session_id
    WHERE w.first_expiry <= ?1 OR (w.waiting AND s.state = 'scheduled' AND ${FIRST} > ?1 AND ${HAS_CAPACITY})`,
    at, ...(session ? [session] : []))
  const expired = "session_id = ?1 AND state = 'offered' AND offer_expires_at <= ?2"
  for (const { id } of sessions) {
    // Record exactly the rows this batch expires, even when another sweep selected the same session.
    await env.DB.batch([
      stmt(env, `INSERT INTO beam_session_events (id, session_id, learner_id, at, kind, detail)
        SELECT lower(hex(randomblob(16))), session_id, learner_id, ?2, 'offer_expired', '{}' FROM beam_session_waitlist WHERE ${expired}`, id, at),
      stmt(env, `UPDATE beam_session_waitlist SET state = 'expired', ended_at = ?2 WHERE ${expired}`, id, at),
    ])
    await promote(env, id)
  }
}

/** Fills free seats from the waitlist under the session's policy, until the seats or the waitlist run out. */
export async function promote(env: Bindings, id: string, depth = 0): Promise<void> {
  for (let round = 0; round < 1000; round++) {
    const session = await loadSession(env, id)
    const at = now()
    if (!session || session.state !== 'scheduled' || session.first <= at) return
    const next = await one(env, `SELECT w.*, a.status AS assignmentStatus, ${eligible('?2')} AS eligible
      FROM beam_session_waitlist w JOIN beam_assignments a ON a.id = w.assignment_id
      WHERE w.session_id = ?1 AND w.state = 'waiting' ORDER BY CASE WHEN ?3 = 'due' THEN a.due_at ELSE 0 END, w.joined_at, w.id LIMIT 1`, id, at, session.waitlist_order)
    if (!next || !(await one<{ free: number }>(env, `SELECT ${HAS_CAPACITY} AS free FROM beam_sessions s WHERE s.id = ?`, id))?.free) return
    if (!next.eligible) {
      const reason = next.assignmentStatus === 'open' ? 'learner no longer eligible' : 'assignment no longer open'
      await env.DB.batch([
        stmt(env, `UPDATE beam_session_waitlist AS w SET state = 'closed', ended_at = ?2
          WHERE id = ?1 AND state = 'waiting' AND NOT ${eligible('?2')}`, next.id, at),
        event(env, id, next.learner_id, 'closed', { reason }, 'changes() = 1'),
      ])
      continue
    }
    if (session.waitlist_policy === 'offer') {
      const expires = at + session.offer_hours * 3_600_000
      await env.DB.batch([
        stmt(env, `UPDATE beam_session_waitlist AS w SET state = 'offered', offered_at = ?2, offer_expires_at = ?3
          WHERE w.id = ?4 AND w.state = 'waiting' AND ${eligible('?2')}
          AND EXISTS (SELECT 1 FROM beam_sessions s WHERE s.id = ?1 AND s.state = 'scheduled'
            AND s.waitlist_policy = 'offer' AND ${FIRST} > ?2 AND ${HAS_CAPACITY})`, id, at, expires, next.id),
        event(env, id, next.learner_id, 'offered', { expiresAt: expires }, 'changes() = 1'),
      ])
      continue
    }
    const moved = await take(env, session, next.learner_id, next.assignment_id, { wait: next.id, state: 'assigned', kind: 'assigned' })
    if (!moved.registered) return
    if (moved.switchedFrom && depth < 3) await promote(env, moved.switchedFrom, depth + 1)
  }
}

/** Takes a seat for the learner in one transaction: their registration in another session of the course ends as switched
 * only if the seat is taken. `held` seats (an accepted offer) are already counted, so they skip the seat check. */
async function take(env: Bindings, session: Row, learner: string, assignment: string, { wait = null, state = null, kind = 'registered', held = false }: { wait?: string | null; state?: string | null; kind?: string; held?: boolean } = {}) {
  const current = await one(env, "SELECT id, session_id FROM beam_session_registrations WHERE course_id = ? AND learner_id = ? AND state = 'registered'", session.course_id, learner)
  const id = newId(), at = now()
  const open = wait ? `s.state = 'scheduled' AND ${FIRST} > ?3` : `${REGISTRATION_OPEN}
    AND NOT EXISTS (SELECT 1 FROM beam_session_waitlist w WHERE w.session_id = s.id AND w.learner_id = ?2 AND w.state IN ('waiting', 'offered'))`
  const seat = `EXISTS (SELECT 1 FROM beam_sessions s WHERE s.id = ?1 AND ${open}
    ${held ? '' : `AND ${HAS_CAPACITY}`} ${wait && !held ? "AND s.waitlist_policy = 'assign'" : ''})`
  const claim = wait ? `${seat} AND EXISTS (SELECT 1 FROM beam_session_waitlist w WHERE w.id = ?2 AND w.session_id = ?1
    AND ${held ? "w.state = 'offered' AND w.offer_expires_at > ?3" : "w.state = 'waiting'"} AND ${eligible('?3')})` : seat
  const created = `EXISTS (SELECT 1 FROM beam_session_registrations WHERE id = '${id}')`
  await env.DB.batch([
    ...(current ? [stmt(env, `UPDATE beam_session_registrations SET state = 'cancelled', ended_at = ?3, end_reason = 'switched'
      WHERE id = ?4 AND session_id <> ?1 AND state = 'registered' AND ${claim}`, session.id, wait ?? learner, at, current.id)] : []),
    stmt(env, `INSERT INTO beam_session_registrations (id, session_id, course_id, learner_id, assignment_id, state, registered_at)
      SELECT ?4, ?1, ?5, ?6, ?7, 'registered', ?3 WHERE ${current ? 'changes() = 1' : `${claim}
        AND NOT EXISTS (SELECT 1 FROM beam_session_registrations WHERE course_id = ?5 AND learner_id = ?6 AND state = 'registered')`}`,
      session.id, wait ?? learner, at, id, session.course_id, learner, assignment),
    ...(wait ? [stmt(env, `UPDATE beam_session_waitlist SET state = ?, ended_at = ? WHERE id = ? AND ${created}`, state, at, wait)] : []),
    event(env, session.id, learner, kind, current ? { switchedFrom: current.session_id } : {}, created),
    ...(current ? [event(env, current.session_id, learner, 'switched', { to: session.id }, created)] : []),
  ])
  const registered = !!await one(env, 'SELECT 1 FROM beam_session_registrations WHERE id = ?', id)
  return { registered, registration: registered ? id : null, switchedFrom: registered && current ? current.session_id as string : null }
}

function requireRegistrationOpen(session: Row) {
  const at = now()
  insist(session.state === 'scheduled', 'session_cancelled', 409)
  insist(session.first > at, 'session_started', 409)
  insist(session.registration_closes_at === null || at < session.registration_closes_at, 'registration_closed', 409)
}

/** The learner chooses a session: a seat when one is free, otherwise a place on its waitlist. */
export async function register(env: Bindings, actor: Actor, input: Input) {
  const sessionId = input.text('session')
  await sweep(env, sessionId)
  const session = await loadSession(env, sessionId)
  insist(session, 'session_not_found', 404)
  const assignment = await one(env, "SELECT * FROM beam_assignments WHERE learner_id = ? AND course_id = ? AND status = 'open'", actor.id, session.course_id)
  insist(assignment, 'session_not_offered', 404)
  requireRegistrationOpen(session)
  insist(await prerequisiteMet(env, assignment), 'prerequisite_incomplete', 409)
  insist(!await one(env, "SELECT 1 FROM beam_session_registrations WHERE session_id = ? AND learner_id = ? AND state = 'registered'", session.id, actor.id), 'already_registered', 409)
  insist(!await one(env, "SELECT 1 FROM beam_session_waitlist WHERE session_id = ? AND learner_id = ? AND state IN ('waiting', 'offered')", session.id, actor.id), 'already_waitlisted', 409)
  const taken = await take(env, session, actor.id, assignment.id)
  if (taken.registered) {
    await commit(env, [], { actor, action: 'session.register', subject: session.id, detail: { registration: taken.registration, switchedFrom: taken.switchedFrom } })
    if (taken.switchedFrom) await promote(env, taken.switchedFrom)
    return { id: session.id, outcome: 'registered', registration: taken.registration }
  }
  const wait = newId()
  const [queued] = await env.DB.batch([
    stmt(env, `INSERT OR IGNORE INTO beam_session_waitlist (id, session_id, course_id, learner_id, assignment_id, state, joined_at)
      SELECT ?4, s.id, s.course_id, ?2, ?5, 'waiting', ?3 FROM beam_sessions s WHERE s.id = ?1 AND ${REGISTRATION_OPEN}
      AND NOT EXISTS (SELECT 1 FROM beam_session_registrations r WHERE r.course_id = s.course_id AND r.session_id = s.id AND r.learner_id = ?2 AND r.state = 'registered')`,
      session.id, actor.id, now(), wait, assignment.id),
    event(env, session.id, actor.id, 'waitlisted', {}, 'changes() = 1'),
    sessionAudit(env, actor, 'session.waitlist', session.id, { waitlist: wait }),
  ])
  if (queued.meta.changes !== 1) {
    requireRegistrationOpen((await loadSession(env, sessionId))!)
    insist(!await one(env, "SELECT 1 FROM beam_session_registrations WHERE session_id = ? AND learner_id = ? AND state = 'registered'", session.id, actor.id), 'already_registered', 409)
    throw new BeamError('already_waitlisted', 409)
  }
  await promote(env, session.id)
  return { id: session.id, outcome: 'waitlisted', waitlist: wait }
}

/** Accepting an offer turns the held seat into a registration. */
export async function acceptOffer(env: Bindings, actor: Actor, input: Input) {
  const sessionId = input.text('session')
  await sweep(env, sessionId)
  const offer = await one(env, "SELECT * FROM beam_session_waitlist WHERE session_id = ? AND learner_id = ? AND state = 'offered'", sessionId, actor.id)
  insist(offer, 'no_open_offer', 409)
  const session = (await loadSession(env, sessionId))!
  insist(session.state === 'scheduled', 'session_cancelled', 409)
  insist(session.first > now(), 'session_started', 409)
  const taken = await take(env, session, actor.id, offer.assignment_id, { wait: offer.id, state: 'accepted', kind: 'accepted', held: true })
  insist(taken.registered, 'no_open_offer', 409)
  await commit(env, [], { actor, action: 'session.accept', subject: session.id, detail: { registration: taken.registration, switchedFrom: taken.switchedFrom } })
  if (taken.switchedFrom) await promote(env, taken.switchedFrom)
  return { id: session.id, registration: taken.registration }
}

/** Leaving gives up a seat, declines an offer or leaves the waitlist; a freed seat passes on at once. */
export async function leave(env: Bindings, actor: Actor, input: Input) {
  const session = input.text('session')
  await sweep(env, session)
  const registration = await one(env, "SELECT id FROM beam_session_registrations WHERE session_id = ? AND learner_id = ? AND state = 'registered'", session, actor.id)
  const wait = registration ? null : await one(env, "SELECT id, state FROM beam_session_waitlist WHERE session_id = ? AND learner_id = ? AND state IN ('waiting', 'offered')", session, actor.id)
  insist(registration || wait, 'not_registered', 404)
  const kind = registration ? 'left' : wait!.state === 'offered' ? 'declined' : 'withdrawn'
  const action = `session.${kind === 'left' ? 'leave' : kind === 'declined' ? 'decline' : 'unwaitlist'}`
  const at = now()
  const [changed] = await env.DB.batch([
    registration ? stmt(env, "UPDATE beam_session_registrations SET state = 'cancelled', ended_at = ?, end_reason = 'left' WHERE id = ? AND state = 'registered'", at, registration.id)
      : stmt(env, 'UPDATE beam_session_waitlist SET state = ?, ended_at = ? WHERE id = ? AND state = ?', kind, at, wait!.id, wait!.state),
    event(env, session, actor.id, kind, {}, 'changes() = 1'),
    sessionAudit(env, actor, action, session),
  ])
  insist(changed.meta.changes === 1, 'session_registration_changed', 409)
  await promote(env, session)
  return { id: session }
}

/** This person's waitlist places and offers, with their place in the queue. */
export async function myWaits(env: Bindings, actor: Actor) {
  await sweep(env)
  const rows = await all(env, `SELECT w.id, w.session_id AS session, w.state, w.joined_at AS joinedAt, w.offer_expires_at AS offerExpiresAt, s.title, c.title AS courseTitle, s.timezone, s.waitlist_order AS waitlistOrder, a.due_at AS dueAt
    FROM beam_session_waitlist w JOIN beam_sessions s ON s.id = w.session_id JOIN beam_courses c ON c.id = s.course_id JOIN beam_assignments a ON a.id = w.assignment_id WHERE w.learner_id = ? AND w.state IN ('waiting', 'offered')`, actor.id)
  return await Promise.all(rows.map(async row => {
    const ahead = row.state === 'offered' ? null : await one<{ n: number }>(env, `SELECT COUNT(*) AS n FROM beam_session_waitlist w JOIN beam_assignments a ON a.id = w.assignment_id WHERE w.session_id = ? AND w.state = 'waiting'
      AND (CASE WHEN ? = 'due' THEN a.due_at ELSE 0 END < ? OR (CASE WHEN ? = 'due' THEN a.due_at ELSE 0 END = ? AND (w.joined_at < ? OR (w.joined_at = ? AND w.id < ?))))`,
      row.session, row.waitlistOrder, row.waitlistOrder === 'due' ? row.dueAt : 0, row.waitlistOrder, row.waitlistOrder === 'due' ? row.dueAt : 0, row.joinedAt, row.joinedAt, row.id)
    return { ...row, position: ahead ? ahead.n + 1 : null } as Row
  }))
}

/** Roster events: one learner's own, or a whole session's with names for whoever schedules it. */
export const learnerEvents = (env: Bindings, actor: Actor) => all(env, 'SELECT e.session_id AS session, s.title, e.kind, e.at, e.detail FROM beam_session_events e JOIN beam_sessions s ON s.id = e.session_id WHERE e.learner_id = ? ORDER BY e.at, e.rowid', actor.id)
export const sessionEvents = (env: Bindings, session: string) => all(env, 'SELECT e.learner_id AS learner, m.name AS learnerName, e.kind, e.at, e.detail FROM beam_session_events e JOIN beam_members m ON m.id = e.learner_id WHERE e.session_id = ? ORDER BY e.at, e.rowid', session)
