import assert from 'node:assert/strict'
import { file } from './harness.mjs'

// LIVE-003: a reviewed course revision requires 80% session attendance. The session's instructor takes attendance on
// its roster once it has begun: one learner attends with evidence, one is absent, one partly attends (below the
// policy); a mistake is amended with a reason and the timeline keeps both records. Attendance and lessons stay separate
// requirements: the classroom course completes only when both are met, on its exact revision, and the blended path's
// self-paced course stays outstanding. Only the instructor and schedulers keep the roster. Only a scheduler can
// rebook its absent and partial learners, and the original attendance survives both booking and waitlisting.
export async function attendanceCheck(f) {
  const { api, h, cookies, ids, course, publish } = f
  const page = async (path, role) => (await h.raw(path, { cookie: cookies[role] })).text()
  const theory = await course('Scaffold theory')

  // The attendance rule is part of the revision the reviewer reviews and publishes.
  const c = await api('author', 'course.create', { title: 'Scaffold practical', reviewer: ids.reviewer })
  let draftVersion = (await api('author', 'course.lesson', { course: c.id, draftVersion: c.draftVersion, title: 'Before the session', body: 'Read the scaffold checklist.', sources: [] })).draftVersion
  draftVersion = (await api('author', 'course.attendance', { course: c.id, draftVersion, attendancePercent: 80 })).draftVersion
  const revision = (await api('author', 'course.submit', { course: c.id, draftVersion })).id
  assert.ok((await page(`/app/revisions/${revision}`, 'reviewer')).includes('at least 80% of its scheduled minutes'))
  await publish(revision)

  // A blended path: the self-paced course and the classroom course; two more people are assigned the classroom course.
  const path = (await api('manager', 'path.create', { name: 'Scaffold crew', team: ids.team })).id
  await api('manager', 'path.revise', { path, courses: [theory.id, c.id], prerequisites: ['', ''], dueDays: ['14', '30'], renewalDays: ['', ''] })
  await api('manager', 'path.assign', { path })
  await api('owner', 'assignment.create', { course: c.id, learners: [ids.assessor, ids.author, ids.reviewer], dueDate: '2030-10-01', dueTime: '17:00', timezone: 'UTC' })
  await api('owner', 'instructor.grant', { member: ids.other })
  const session = (await api('owner', 'session.schedule', { course: c.id, title: 'Scaffold yard', format: 'classroom', location: 'Yard C', instructor: ids.other, date: '2030-12-10', time: '08:00', minutes: 60, timezone: 'America/Phoenix' })).id
  for (const person of ['learner', 'assessor', 'author']) await api(person, 'session.register', { session })
  const practical = (await api('learner', 'records/me')).assignments.find(row => row.course === c.id && row.status === 'open').id

  // Attendance opens when the session begins; only its instructor and schedulers keep the roster.
  assert.equal((await api('other', 'attendance.record', { session, learner: ids.learner, status: 'attended', decision: 'complete' }, 409)).error, 'session_not_started')
  assert.ok((await page(`/app/sessions/${session}/roster`, 'other')).includes('Attendance opens when the session begins'))
  await h.db.prepare('UPDATE beam_session_meetings SET starts_at = ?, ends_at = ? WHERE session_id = ?').bind(Date.now() - 2 * 3_600_000, Date.now() - 3_600_000, session).run()
  for (const role of ['learner', 'manager']) await api(role, `sessions/${session}/roster`, undefined, 404)
  await api('learner', 'attendance.record', { session, learner: ids.assessor, status: 'absent' }, 404)

  // Take attendance: attended with evidence, absent, and a partial 30 of 60 minutes.
  const attended = await api('other', 'attendance.record', { session, learner: ids.learner, status: 'attended', decision: 'complete', note: 'Signed the sheet', file: file('sheet.txt', 'Sign-in sheet, Yard C') })
  assert.equal(attended.completion, null)
  assert.equal((await h.submit('attendance.record', cookies.other, { session, learner: ids.assessor, status: 'absent', decision: 'complete' }, `/app/sessions/${session}/roster`)).searchParams.get('error'), null)
  await api('other', 'attendance.record', { session, learner: ids.author, status: 'partial', minutes: 30, decision: 'complete', file: file('late.txt', 'Late sign-in, Yard C') })
  await api('other', 'attendance.record', { session, learner: ids.author, status: 'attended', decision: 'complete' }, 409)
  let roster = await api('other', `sessions/${session}/roster`)
  const person = name => roster.learners.find(row => row.learnerName === name)
  assert.deepEqual([person('assessor').current.status, person('assessor').current.minutes, person('assessor').current.decision], ['absent', 0, 'incomplete'])
  assert.deepEqual([person('author').current.minutes, person('author').attendance.met], [30, false])

  // Attendance met, lessons not: the classroom course stays open and the roster names what is outstanding.
  assert.deepEqual([person('learner').attendance.met, person('learner').completion], [true, null])
  assert.ok((await page(`/app/sessions/${session}/roster`, 'other')).includes('Still outstanding: lessons 0 of 1'))
  assert.equal((await api('learner', `assignments/${practical}`)).attendance.met, true)
  await f.lessons(practical)
  const record = await api('learner', 'records/me')
  const completion = record.completions.find(row => row.course === c.id)
  assert.deepEqual([completion.revision, completion.evidence.attendance], [revision, attended.id])
  assert.equal(record.assignments.find(row => row.course === theory.id).status, 'open')
  const evidence = person('learner').current.attachment
  assert.equal((await h.raw(`/app/files/attachment/${evidence}`, { cookie: cookies.learner })).status, 200)
  assert.equal((await h.raw(`/app/files/attachment/${evidence}`, { cookie: cookies.assessor })).status, 404)
  // The learner's manager reads their team member's attendance records and evidence; a manager outside the team is refused.
  assert.deepEqual((await api('manager', `assignments/${practical}`)).attendanceRecords.map(item => [item.status, item.attachment, item.recordedByName]), [['attended', evidence, 'other']])
  assert.equal((await h.raw(`/app/files/attachment/${evidence}`, { cookie: cookies.manager })).status, 200)
  assert.ok((await page(`/app/learn/${practical}`, 'manager')).includes(`/app/files/attachment/${evidence}`))
  // Another team's manager reads only their own member: the author's records and evidence, not the learner's.
  const crew = (await api('owner', 'team.create', { name: 'Scaffold B crew' })).id
  await api('owner', 'team.members', { team: crew, members: [ids.author] })
  await api('owner', 'team.managers', { team: crew, members: [ids.reviewer] })
  const late = person('author').current.attachment
  assert.deepEqual((await api('reviewer', `assignments/${person('author').assignment}`)).attendanceRecords.map(item => item.attachment), [late])
  assert.equal((await h.raw(`/app/files/attachment/${late}`, { cookie: cookies.reviewer })).status, 200)
  await api('reviewer', `assignments/${practical}`, undefined, 404)
  assert.equal((await h.raw(`/app/files/attachment/${evidence}`, { cookie: cookies.reviewer })).status, 404)
  await api('owner', 'team.managers', { team: crew, members: [] })

  const unit = (await api('owner', 'unit.create', { name: 'Scaffold training' })).id
  await api('owner', 'course.unit', { course: c.id, unit })
  const grant = (await api('owner', 'admin.grant', { unit, member: ids.manager })).id
  const later = { format: 'classroom', location: 'Yard C', date: '2030-12-17', time: '08:00', minutes: 60, timezone: 'America/Phoenix', capacity: 1 }
  const makeup = (await api('manager', 'session.schedule', { ...later, course: c.id, title: 'Scaffold makeup' })).id
  const full = (await api('manager', 'session.schedule', { ...later, course: c.id, title: 'Scaffold practice', time: '11:00' })).id
  const unrelated = (await api('owner', 'session.schedule', { ...later, course: theory.id, title: 'Theory review' })).id
  await api('reviewer', 'session.register', { session: full })
  const originalRoster = `/app/sessions/${session}/roster`
  const original = ['assessor', 'author'].map(name => ({ learner: ids[name], assignment: person(name).assignment, attendance: person(name).current.id, status: person(name).current.status }))
  const rebooking = attendance => ({ attendance, session: makeup, waitlist: true })
  const schedulerPage = await page(originalRoster, 'owner')
  assert.equal([...schedulerPage.matchAll(/action="\/app\/do\/attendance.rebook"/g)].length, 2)
  assert.ok(schedulerPage.includes(`value="${makeup}"`))
  assert.ok(!(await page(originalRoster, 'other')).includes('/app/do/attendance.rebook'))
  await api('other', 'attendance.rebook', rebooking(original[0].attendance), 403)
  await api('learner', 'attendance.rebook', rebooking(original[0].attendance), 404)
  await api('owner', 'attendance.rebook', rebooking(attended.id), 409)
  await api('manager', 'attendance.rebook', { attendance: original[0].attendance, session: unrelated, waitlist: true }, 404)
  await h.db.prepare('UPDATE beam_sessions SET registration_closes_at = ? WHERE id = ?').bind(Date.now() - 1000, full).run()
  assert.ok(!(await page(originalRoster, 'owner')).includes(`value="${full}"`))
  await api('manager', 'attendance.rebook', { attendance: original[0].attendance, session: full, waitlist: true }, 409)
  await api('manager', 'session.seats', { session: full, capacity: 1 })
  assert.equal((await api('manager', 'attendance.rebook', { attendance: original[0].attendance, session: full }, 409)).error, 'session_full')
  assert.equal((await api('manager', 'sessions')).managed.find(row => row.id === full).waiting, 0)

  // Submit one booking through the roster form and race it against the other learner's JSON action.
  const [returned] = await Promise.all([
    h.submit('attendance.rebook', cookies.owner, { ...rebooking(original[0].attendance), waitlist: 'yes' }, originalRoster),
    api('manager', 'attendance.rebook', rebooking(original[1].attendance)),
  ])
  assert.equal(returned.searchParams.get('error'), null)
  const destination = (await api('owner', 'sessions')).managed.find(row => row.id === makeup)
  assert.deepEqual([destination.registered, destination.waiting, destination.offered], [1, 1, 0])
  const targetRoster = await api('owner', `sessions/${makeup}/roster`)
  const booked = original.find(item => item.learner === targetRoster.learners[0].learner)
  assert.equal(targetRoster.learners[0].assignment, booked.assignment)
  roster = await api('other', `sessions/${session}/roster`)
  for (const item of original) {
    const row = roster.learners.find(learner => learner.learner === item.learner)
    assert.deepEqual([row.current.id, row.current.status, row.timeline[0].id], [item.attendance, item.status, item.attendance])
    assert.equal(row.registrationState, item === booked ? 'cancelled' : 'registered')
  }
  const waiting = ['assessor', 'author'].find(name => ids[name] !== booked.learner)
  assert.ok((await api(waiting, 'sessions')).waits.some(row => row.session === makeup && row.state === 'waiting'))
  assert.ok((await page(originalRoster, 'owner')).includes(`/app/sessions/${makeup}/roster`))
  const rebookAudit = (await api('owner', 'audit?q=attendance')).events.filter(event => event.action === 'attendance.rebook')
  assert.deepEqual(rebookAudit.map(event => event.detail.outcome).sort(), ['registered', 'waitlisted'])

  // An expired offer no longer hides that session from the scheduler's rebooking choices.
  const waitingAttendance = original.find(item => item.learner === ids[waiting]).attendance
  await api('manager', 'attendance.rebook', { attendance: waitingAttendance, session: full, waitlist: true })
  await api('reviewer', 'session.leave', { session: full })
  assert.ok((await api(waiting, 'sessions')).waits.some(row => row.session === full && row.state === 'offered'))
  await h.db.prepare("UPDATE beam_session_waitlist SET offer_expires_at = ? WHERE session_id = ? AND state = 'offered'").bind(Date.now() - 1000, full).run()
  assert.ok((await page(originalRoster, 'owner')).includes(`value="${full}"`))

  // The existing seat offer promotes the waiting learner on the original assignment when they accept.
  const seated = ['assessor', 'author'].find(name => ids[name] === booked.learner)
  await api(seated, 'session.leave', { session: makeup })
  assert.ok((await api(waiting, 'sessions')).waits.some(row => row.session === makeup && row.state === 'offered'))
  await api(waiting, 'session.accept', { session: makeup })
  const promoted = (await api('owner', `sessions/${makeup}/roster`)).learners[0]
  assert.equal(promoted.assignment, original.find(item => item.learner === ids[waiting]).assignment)
  roster = await api('other', `sessions/${session}/roster`)
  assert.deepEqual(original.map(item => roster.learners.find(row => row.learner === item.learner).current.id), original.map(item => item.attendance))
  await api('owner', 'admin.revoke', { grant })

  // Amend a mistake with a reason: the partial record is superseded and stays in the timeline.
  await api('other', 'attendance.amend', { attendance: person('author').current.id, status: 'attended', decision: 'complete' }, 400)
  assert.equal((await h.submit('attendance.amend', cookies.other, { attendance: person('author').current.id, status: 'attended', decision: 'complete', reason: 'Late sign-in; the sheet shows the full hour' }, `/app/sessions/${session}/roster`)).searchParams.get('error'), null)
  roster = await api('other', `sessions/${session}/roster`)
  assert.deepEqual(person('author').timeline.map(item => [item.minutes, item.reason, item.supersededAt === null]), [[30, null, false], [60, 'Late sign-in; the sheet shows the full hour', true]])
  assert.equal(person('author').attendance.met, true)
  assert.ok((await page(`/app/sessions/${session}/roster`, 'owner')).includes('Amendment: Late sign-in'))
  assert.ok((await api('owner', 'audit?q=attendance')).events.some(event => event.action === 'attendance.amend' && event.detail.reason.startsWith('Late sign-in')))

  // A correction on the old roster does not displace qualifying attendance on the makeup roster.
  await h.db.prepare('UPDATE beam_session_meetings SET starts_at = ?, ends_at = ? WHERE session_id = ?').bind(Date.now() - 2 * 3_600_000, Date.now() - 3_600_000, makeup).run()
  const makeupAttendance = await api('owner', 'attendance.record', { session: makeup, learner: ids[waiting], status: 'attended', decision: 'complete' })
  assert.equal(makeupAttendance.completion, null)
  await api('other', 'attendance.amend', {
    attendance: person(waiting).current.id, status: 'partial', minutes: 20, decision: 'incomplete', reason: 'Confirmed original arrival time',
  })
  const assignment = await api(waiting, `assignments/${promoted.assignment}`)
  assert.ok(assignment.attendanceRecords.some(item => item.id === waitingAttendance))
  assert.ok(assignment.attendanceRecords.some(item => item.id === makeupAttendance.id))
  assert.equal(assignment.attendance.record.id, makeupAttendance.id)
  assert.equal(assignment.attendance.met, true)
  for (const lesson of assignment.lessons) await api(waiting, 'lesson.complete', { assignment: promoted.assignment, lesson: lesson.id })
  const makeupCompletion = (await api(waiting, 'records/me')).completions.find(row => row.course === c.id)
  assert.deepEqual([makeupCompletion.revision, makeupCompletion.evidence.attendance], [revision, makeupAttendance.id])
}
