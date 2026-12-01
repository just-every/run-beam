import assert from 'node:assert/strict'

export async function paidRecoveryCheck(f) {
  const { api, cookies, course, h, ids, request, assign, view } = f
  const practical = await course('Overdue yard practical', true)
  const assignment = await assign(practical)
  await api('owner', 'assignment.create', { course: practical.id, learners: [ids.assessor], dueDate: '2030-10-01' })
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
  assert.match(await open('manager', '/app/agent'), /Yard practical at shift end/)
  assert.deepEqual((await api('learner', 'sessions')).agenda, [])

  const decision = { proposal: waiting.id, sha256: waiting.sha256, decision: 'approve' }
  assert.equal((await request('/api/beam/agent.decide', { token, body: decision })).status, 403)
  await api('owner', 'team.coverage', { team: ids.team, member: ids.other, expiresOn: '2030-10-30', reason: 'Cover the early shift' })
  await api('manager', `proposals/${waiting.id}`, undefined, 404)
  assert.equal((await api('manager', 'agent.decide', decision, 403)).error, 'current_recovery_manager_required')
  await api('assessor', 'session.register', { session: first.id })
  const stale = await h.submit('agent.decide', cookies.other, decision, '/app/agent')
  assert.equal(stale.searchParams.get('error'), 'recovery_session_unavailable')
  assert.equal((await api('other', `proposals/${waiting.id}`)).state, 'waiting')
  const unbooked = await api('learner', 'sessions')
  assert.deepEqual(unbooked.agenda, [])
  assert.deepEqual(unbooked.waits, [])
  assert.deepEqual((await api('assessor', 'sessions')).agenda.map(row => row.id), [first.id])

  const alternate = await h.submit('agent.propose', cookies.other, { ...prepare, title: 'Book the later practical',
    inputs: JSON.stringify(prepare.inputs), reasons: JSON.stringify(prepare.reasons), excluded: '[]', payload: JSON.stringify(prepare.payload),
  }, '/app/agent')
  assert.equal(alternate.searchParams.get('error'), null)
  const next = (await api('other', 'proposals')).find(p => p.id !== waiting.id)
  assert.equal(next.payload.recovery.session.id, later.id)
  const approve = { ...decision, proposal: next.id, sha256: next.sha256 }
  const approvals = await Promise.all([1, 2].map(() => h.submit('agent.decide', cookies.other, approve, '/app/agent')))
  assert.deepEqual(approvals.map(result => result.searchParams.get('error') ?? 'approved').sort(), ['approved', 'proposal_decided'])
  const approved = (await api('other', 'proposals?state=approved')).find(p => p.id === next.id)
  assert.equal(approved.result.session, later.id)
  assert.match(await open('other', '/app/agent?state=approved'), /Book the later practical/)
  assert.match(await open('learner', '/app/sessions'), /id="agenda"[\s\S]*Later yard practical/)
  const { agenda, history } = await api('learner', 'sessions')
  assert.deepEqual(agenda.map(row => row.id), [later.id])
  assert.equal(history.filter(row => row.session === later.id && row.kind === 'registered').length, 1)
  const after = await view(assignment)
  for (const key of ['dueAt', 'dueDate', 'dueTime', 'timezone']) assert.equal(after.assignment[key], original.assignment[key])
  assert.ok(Number.isFinite(after.assignment.dueAt))
  assert.deepEqual(after.practical, original.practical)
  assert.equal(after.completion, null)
}
