import assert from 'node:assert/strict'
import { fixture } from './regression-fixture.mjs'

// LIVE-002: a two-seat session fills, two people wait in order, a cancelled seat is offered to the first, the offer
// expires and overlapping scheduled runs pass the single seat on exactly once under either policy. Simultaneous
// bookings respect capacity, even when the due-date queue is filling freed seats, and each move stays in history.
export async function seatsCheck() {
  const start = Date.UTC(2030, 10, 29, 12)
  const f = await fixture({ clock: start })
  try { await checkSeats(f, start) } finally { await f.h.close() }
}

async function checkSeats(f, start) {
  const { api, h, cookies, ids, course, request } = f
  const hour = 3_600_000, minute = 60_000
  const tick = () => h.scheduled('*/5 * * * *')
  const overlappingTicks = async () => assert.deepEqual((await Promise.all([tick(), tick()])).map(run => run.outcome), ['ok', 'ok'])
  const page = async (path, role) => (await h.raw(path, { cookie: cookies[role] })).text()
  const people = ['learner', 'assessor', 'author', 'reviewer', 'other']
  const forklift = await course('Forklift class'), ladder = await course('Ladder class')
  await api('owner', 'assignment.create', { course: forklift.id, learners: [...people, 'manager'].map(person => ids[person]), dueDate: '2030-10-01', dueTime: '17:00', timezone: 'UTC' })
  // Ladder assignments fall due one day apart: learner last (Oct 10), other first (Oct 6).
  const ladderAssignments = {}
  for (const [index, person] of people.entries()) {
    ladderAssignments[person] = (await api('owner', 'assignment.create', { course: ladder.id, learners: [ids[person]], dueDate: `2030-10-${String(10 - index).padStart(2, '0')}`, dueTime: '17:00', timezone: 'UTC' })).created[0]
  }
  const when = { date: '2030-12-03', time: '09:00', minutes: 120, timezone: 'America/Denver', format: 'classroom', location: 'Yard B' }
  assert.equal((await api('owner', 'session.schedule', { ...when, course: forklift.id, title: 'Forklift', capacity: 2, closesDate: '2030-12-05' }, 400)).error, 'deadline_after_start')
  const forkliftSession = (await api('owner', 'session.schedule', { ...when, course: forklift.id, title: 'Forklift', capacity: 2, policy: 'offer', offerHours: 24, closesDate: '2030-11-29', closesTime: '17:00' })).id
  const session = async (id, role = 'owner') => (await api(role, 'sessions')).managed.find(row => row.id === id)
  const waits = async role => (await api(role, 'sessions')).waits

  // Fill the two seats; the next two wait in joining order.
  const outcomes = []
  for (const person of ['learner', 'assessor', 'author']) outcomes.push((await api(person, 'session.register', { session: forkliftSession })).outcome)
  await h.setClock(start + minute)
  outcomes.push((await api('reviewer', 'session.register', { session: forkliftSession })).outcome)
  assert.deepEqual(outcomes, ['registered', 'registered', 'waitlisted', 'waitlisted'])
  assert.deepEqual([(await waits('author'))[0].position, (await waits('reviewer'))[0].position], [1, 2])
  let state = await session(forkliftSession)
  assert.deepEqual([state.registered, state.offered, state.waiting, state.full], [2, 0, 2, true])
  const offered = await page('/app/sessions', 'other')
  assert.ok(offered.includes('2 of 2 seats taken · 2 waiting') && offered.includes('Join the waitlist') && offered.includes('registration closes Nov 29, 2030, 5:00 p.m. (Denver time)'))
  await h.setClock(start + 2 * minute)
  assert.equal((await api('other', 'session.register', { session: forkliftSession })).outcome, 'waitlisted')

  // A cancelled seat is offered to the first in line; the offer holds the seat, so the session stays full.
  assert.equal((await h.submit('session.leave', cookies.learner, { session: forkliftSession }, '/app/sessions')).searchParams.get('error'), null)
  const offer = (await waits('author'))[0]
  assert.equal(offer.state, 'offered')
  state = await session(forkliftSession)
  assert.deepEqual([state.registered, state.offered, state.waiting, state.full], [1, 1, 2, true])
  assert.ok((await page('/app/learning', 'author')).includes('Session seat offered to you'))
  assert.ok((await page('/app/sessions', 'author')).includes('A seat is offered to you until'))

  await h.setClock(offer.offerExpiresAt - 1)
  assert.equal((await tick()).outcome, 'ok')
  assert.equal((await waits('author'))[0].state, 'offered')
  // Let the scheduled runs overlap at expiry. Read later so roster timestamps tell whether a page promoted anyone.
  await h.setClock(offer.offerExpiresAt)
  await overlappingTicks()
  await h.setClock(offer.offerExpiresAt + minute)
  await overlappingTicks()
  state = await session(forkliftSession)
  assert.deepEqual([state.registered, state.offered, state.waiting, state.full], [1, 1, 1, true])
  assert.deepEqual(state.history.slice(-2).map(row => [row.learner, row.kind, row.at]), [
    [ids.author, 'offer_expired', offer.offerExpiresAt], [ids.reviewer, 'offered', offer.offerExpiresAt],
  ])
  const replacement = (await waits('reviewer'))[0]
  assert.deepEqual([replacement.state, replacement.offerExpiresAt], ['offered', offer.offerExpiresAt + 24 * hour])
  assert.equal((await waits('other'))[0].position, 1)
  assert.equal((await api('author', 'session.accept', { session: forkliftSession }, 409)).error, 'no_open_offer')
  assert.equal((await h.submit('session.accept', cookies.reviewer, { session: forkliftSession }, '/app/sessions')).searchParams.get('error'), null)
  state = await session(forkliftSession)
  assert.deepEqual([state.registered, state.offered, state.waiting], [2, 0, 1])
  const kinds = async role => (await api(role, 'sessions')).history.filter(row => row.session === forkliftSession).map(row => row.kind)
  assert.deepEqual([await kinds('learner'), await kinds('author'), await kinds('reviewer')], [['registered', 'left'], ['waitlisted', 'offered', 'offer_expired'], ['waitlisted', 'offered', 'accepted']])
  assert.deepEqual(state.history.map(row => [row.learnerName, row.kind]), [['learner', 'registered'], ['assessor', 'registered'], ['author', 'waitlisted'], ['reviewer', 'waitlisted'], ['other', 'waitlisted'], ['learner', 'left'], ['author', 'offered'], ['author', 'offer_expired'], ['reviewer', 'offered'], ['reviewer', 'accepted']])
  assert.ok((await page('/app/sessions', 'owner')).includes('Roster history'))

  // After the registration deadline nobody new registers or joins the waitlist.
  assert.equal((await api('manager', 'session.register', { session: forkliftSession }, 409)).error, 'registration_closed')

  // Five simultaneous registrations for two seats: exactly two seats are taken and three people wait.
  const ladderSession = (await api('owner', 'session.schedule', { ...when, course: ladder.id, title: 'Ladder', capacity: 2, policy: 'assign', order: 'due' })).id
  const results = await Promise.all(people.map(person => api(person, 'session.register', { session: ladderSession })))
  const seated = people.filter((_, index) => results[index].outcome === 'registered'), waiting = people.filter((_, index) => results[index].outcome === 'waitlisted')
  assert.deepEqual([seated.length, waiting.length], [2, 3])
  state = await session(ladderSession)
  assert.deepEqual([state.registered, state.waiting], [2, 3])

  // A freed seat, then an added one, go straight to the waiting learner due soonest (later in the list = due sooner).
  const soonest = list => list.reduce((best, person) => people.indexOf(person) > people.indexOf(best) ? person : best)
  const first = soonest(waiting)
  await api(seated[0], 'session.leave', { session: ladderSession })
  assert.ok((await api(first, 'sessions')).agenda.some(row => row.id === ladderSession))
  assert.ok((await page('/app/sessions', first)).includes('Moved from the waitlist into the session'))
  const second = soonest(waiting.filter(person => person !== first))
  assert.equal((await h.submit('session.seats', cookies.owner, { session: ladderSession, capacity: '3', policy: 'assign', order: 'due', offerHours: '24' }, '/app/sessions')).searchParams.get('error'), null)
  assert.ok((await api(second, 'sessions')).agenda.some(row => row.id === ladderSession))
  state = await session(ladderSession)
  assert.deepEqual([state.registered, state.waiting, state.capacity], [3, 1, 3])
  await api('learner', 'session.seats', { session: ladderSession, capacity: 5 }, 403)

  // Change the policy while an offer is held. On expiry, skip learners whose assignment or access was removed.
  const replacementSession = (await api('owner', 'session.schedule', { ...when, course: ladder.id, title: 'Ladder refresher', capacity: 1, policy: 'offer', order: 'due', offerHours: 1 })).id
  for (const person of people) await api(person, 'session.register', { session: replacementSession })
  await api('learner', 'session.leave', { session: replacementSession })
  const held = (await waits('other')).find(row => row.session === replacementSession)
  assert.equal(held.state, 'offered')
  await api('owner', 'session.seats', { session: replacementSession, capacity: 1, policy: 'assign', order: 'due' })
  await api('owner', 'assignment.cancel', { assignment: ladderAssignments.reviewer, reason: 'No longer needs the refresher.' })
  await api('owner', 'person.access', { member: ids.author, status: 'inactive' })
  await h.setClock(held.offerExpiresAt)
  await overlappingTicks()
  await h.setClock(held.offerExpiresAt + minute)
  state = await session(replacementSession)
  assert.deepEqual([state.registered, state.offered, state.waiting, state.full], [1, 0, 0, true])
  assert.deepEqual(state.history.filter(row => row.at >= held.offerExpiresAt).map(row => [row.learnerName, row.kind, row.at]), [
    ['other', 'offer_expired', held.offerExpiresAt], ['reviewer', 'closed', held.offerExpiresAt],
    ['author', 'closed', held.offerExpiresAt], ['assessor', 'assigned', held.offerExpiresAt],
  ])
  assert.ok((await api('assessor', 'sessions')).agenda.some(row => row.id === replacementSession))
  assert.ok((await page('/app/sessions', 'assessor')).includes('Moved from the waitlist into the session'))

  const leave = () => request('/api/beam/session.leave', { role: 'assessor', body: { session: replacementSession } })
  const departures = (await Promise.all([leave(), leave()])).sort((a, b) => a.status - b.status)
  assert.equal(departures[0].status, 200)
  assert.ok([404, 409].includes(departures[1].status))
  state = await session(replacementSession)
  assert.equal(state.registered, 0)
  assert.deepEqual(state.history.filter(row => row.learner === ids.assessor).map(row => row.kind), ['waitlisted', 'assigned', 'left'])

  const register = () => request('/api/beam/session.register', { role: 'assessor', body: { session: replacementSession } })
  const bookings = (await Promise.all([register(), register()])).sort((a, b) => a.status - b.status)
  assert.deepEqual(bookings.map(result => result.status), [200, 409])
  assert.equal(bookings[0].data.outcome, 'registered')
  assert.equal(bookings[1].data.error, 'already_registered')
  state = await session(replacementSession)
  assert.deepEqual([state.registered, state.waiting], [1, 0])
}
