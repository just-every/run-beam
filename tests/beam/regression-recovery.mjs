import assert from 'node:assert/strict'
import { file } from './harness.mjs'

export async function paidRecoveryCheck(f) {
  const { api, cookies, course, h, ids, request, assign, lessons, view } = f
  const practical = await course('Overdue yard practical', true, { attendancePercent: 100 })
  const assignment = await assign(practical)
  const { created: [rostered] } = await api('owner', 'people.import', { file: file('roster.csv',
    'Employee ID,Name,Team\nYARD-01,Rostered learner,Regression floor\n', 'text/csv') })
  const { created: [rosterAssignment] } = await api('manager', 'assignment.create', { course: practical.id, learners: [rostered], dueDate: '2030-10-01' })
  await api('owner', 'assignment.create', { course: practical.id, learners: [ids.assessor, ids.other], dueDate: '2030-10-01' })
  const original = await view(assignment)
  await h.setClock(Date.UTC(2030, 9, 2, 12))
  await api('owner', 'instructor.grant', { member: ids.assessor })

  const schedule = (title, time, extra = {}) => api('owner', 'session.schedule', {
    course: practical.id, title, instructor: ids.assessor, date: '2030-10-03', time, minutes: 30, timezone: 'UTC',
    format: 'classroom', location: 'Yard', capacity: 1, ...extra,
  })
  await schedule('Outside paid work', '05:45')
  await schedule('Series with an out-of-window meeting', '06:00', { repeat: 'daily', count: 2 })
  await schedule('Same course without the named assessor', '06:15', { instructor: '' })
  const first = await schedule('Yard practical at shift end', '06:30')
  const later = await schedule('Later yard practical', '07:00')

  const windowFields = { assignment, team: ids.team, startDate: '2030-10-02', startTime: '23:00', endDate: '2030-10-03', endTime: '00:30', timezone: 'America/Los_Angeles' }
  const open = async (role, path) => {
    const page = await h.raw(path, { cookie: cookies[role] })
    assert.equal(page.status, 200)
    return page.text()
  }
  assert.match(await open('manager', '/app/agent'), /action="\/app\/do\/recovery.window"/)
  const { token } = await api('manager', 'agent.issue', { expiresInSeconds: 600 })
  const refused = await request('/api/beam/recovery.window', { token, body: windowFields })
  assert.equal(refused.status, 403, refused.errorText)
  await api('assessor', 'recovery.window', windowFields, 403)
  const skipped = { ...windowFields, startDate: '2031-03-09', startTime: '02:30', endDate: '2031-03-09', endTime: '03:30' }
  assert.equal((await api('manager', 'recovery.window', skipped, 400)).error, 'nonexistent_local_time')
  const confirmed = await h.submit('recovery.window', cookies.manager, windowFields, '/app/agent')
  assert.equal(confirmed.searchParams.get('error'), null)
  const confirmedPage = await open('manager', '/app/agent')
  const window = confirmedPage.match(/id="paid-recovery"[\s\S]*?<code>([^<]+)<\/code>/)?.[1]
  assert.ok(window)
  assert.match(confirmedPage, /action="\/app\/do\/agent.propose"/)

  const prepare = { kind: 'process_change', title: 'Book the shift-end practical', inputs: [{ type: 'assignment', id: assignment }],
    reasons: ['The practical is overdue and the shift-end window is paid.'], payload: { recovery: { window } } }
  const prepared = await request('/api/beam/agent.propose', { token, body: { ...prepare, idempotency_key: 'paid-recovery' } })
  assert.equal(prepared.status, 200, prepared.errorText)
  const waiting = await api('manager', `proposals/${prepared.data.id}`)
  assert.equal(waiting.state, 'waiting')
  assert.equal(waiting.payload.recovery.session.id, first.id)
  assert.deepEqual(waiting.payload.recovery.session.schedule, [{ startsAt: Date.UTC(2030, 9, 3, 6, 30), endsAt: Date.UTC(2030, 9, 3, 7) }])
  assert.match(await open('manager', '/app/agent'), /Yard practical at shift end/)
  assert.deepEqual((await api('learner', 'sessions')).agenda, [])

  const decision = { proposal: waiting.id, sha256: waiting.sha256, decision: 'approve' }
  assert.equal((await request('/api/beam/agent.decide', { token, body: decision })).status, 403)
  await api('owner', 'team.coverage', { team: ids.team, member: ids.other, expiresOn: '2030-10-30', reason: 'Cover the early shift' })
  await api('manager', `proposals/${waiting.id}`, undefined, 404)
  const otherTeam = await api('owner', 'team.create', { name: 'Other shift' })
  await api('owner', 'team.managers', { team: otherTeam.id, members: [ids.manager] })
  await api('manager', 'recovery.window', { ...windowFields, team: otherTeam.id }, 403)
  assert.equal((await api('manager', 'agent.decide', decision, 403)).error, 'current_recovery_manager_required')
  await api('assessor', 'session.register', { session: first.id })
  const stale = await h.submit('agent.decide', cookies.other, decision, '/app/agent')
  assert.equal(stale.searchParams.get('error'), 'recovery_session_unavailable')
  assert.equal((await api('other', `proposals/${waiting.id}`)).state, 'waiting')
  const unbooked = await api('learner', 'sessions')
  assert.deepEqual(unbooked.agenda, [])
  assert.deepEqual(unbooked.waits, [])
  assert.deepEqual((await api('assessor', 'sessions')).agenda.map(row => row.id), [first.id])
  assert.equal((await api('other', 'session.register', { session: first.id })).outcome, 'waitlisted')
  await api('assessor', 'session.leave', { session: first.id })
  assert.ok((await api('other', 'sessions')).waits.some(row => row.session === first.id && row.state === 'offered'))

  const alternate = await h.submit('agent.propose', cookies.other, { ...prepare, title: 'Book the later practical',
    inputs: JSON.stringify(prepare.inputs), reasons: JSON.stringify(prepare.reasons), excluded: '[]', payload: JSON.stringify(prepare.payload),
  }, '/app/agent')
  assert.equal(alternate.searchParams.get('error'), null)
  const next = (await api('other', 'proposals')).find(p => p.id !== waiting.id)
  assert.equal(next.payload.recovery.session.id, later.id)
  await api('owner', 'session.update', { session: later.id, title: 'Later yard practical', format: 'classroom', location: 'East yard', instructor: ids.assessor })
  assert.equal((await api('other', 'agent.decide', { ...decision, proposal: next.id, sha256: next.sha256 }, 409)).error, 'recovery_session_unavailable')
  const refreshed = await api('other', 'agent.propose', prepare)
  const approve = { ...decision, proposal: refreshed.id, sha256: refreshed.sha256 }
  const approvals = await Promise.all([1, 2].map(() => h.submit('agent.decide', cookies.other, approve, '/app/agent')))
  assert.deepEqual(approvals.map(result => result.searchParams.get('error') ?? 'approved').sort(), ['approved', 'proposal_decided'])
  const approved = (await api('other', 'proposals?state=approved')).find(p => p.id === refreshed.id)
  assert.equal(approved.result.session, later.id)
  assert.match(await open('other', '/app/agent?state=approved'), /East yard/)
  assert.match(await open('learner', '/app/sessions'), /id="agenda"[\s\S]*Later yard practical/)
  const { agenda, history } = await api('learner', 'sessions')
  assert.deepEqual(agenda.map(row => row.id), [later.id])
  assert.equal(history.filter(row => row.session === later.id && row.kind === 'registered').length, 1)
  const after = await view(assignment)
  for (const key of ['dueAt', 'dueDate', 'dueTime', 'timezone']) assert.equal(after.assignment[key], original.assignment[key])
  assert.ok(Number.isFinite(after.assignment.dueAt))
  assert.deepEqual(after.practical, original.practical)
  assert.equal(after.completion, null)

  const rosterWindow = await api('other', 'recovery.window', { ...windowFields, assignment: rosterAssignment })
  await api('learner', 'session.leave', { session: later.id })
  const unresolved = await api('other', 'agent.propose', prepare)
  await lessons(assignment)
  const evidence = await api('learner', 'practical.submit', { assignment, evidence: 'Demonstrated in the yard.' })
  await api('assessor', 'practical.decide', { attempt: evidence.id, decision: 'accepted', note: 'Observed the procedure.' })
  assert.equal((await view(assignment)).completion, null)
  await api('other', 'recovery.window', windowFields, 409)
  assert.equal((await api('other', 'agent.decide', { ...decision, proposal: unresolved.id, sha256: unresolved.sha256 }, 409)).error, 'recovery_session_unavailable')
  assert.deepEqual((await api('learner', 'sessions')).agenda, [])

  const email = 'rostered-learner@example.test'
  await api('owner', 'person.directory', { member: rostered, email })
  assert.equal((await api('owner', 'person.access', { member: rostered, status: 'active' })).status, 'invited')
  const rosterProposal = await api('other', 'agent.propose', { ...prepare, inputs: [{ type: 'assignment', id: rosterAssignment }],
    payload: { recovery: { window: rosterWindow.id } } })
  await api('other', 'agent.decide', { ...decision, proposal: rosterProposal.id, sha256: rosterProposal.sha256 })
  const rosterCookie = await h.signIn(email, { requested: true })
  assert.deepEqual((await h.api('sessions', rosterCookie)).agenda.map(row => row.id), [later.id])

  const exported = await (await h.raw('/app/data-export.json', { cookie: cookies.owner })).json()
  const record = exported.records.beam_recovery_windows.rows.find(row => row.id === rosterWindow.id)
  assert.deepEqual(record, { id: rosterWindow.id, assignment_id: rosterAssignment, team_id: ids.team,
    starts_at: rosterWindow.startsAt, ends_at: rosterWindow.endsAt, timezone: rosterWindow.timezone,
    confirmed_by: ids.other, confirmed_at: Date.UTC(2030, 9, 2, 12) })
}
