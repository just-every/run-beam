import assert from 'node:assert/strict'

export async function hireEnrollmentCheck(f) {
  const { api, cookies, course, h, ids, team } = f
  const onboardingTeam = await team('Onboarding team', [])
  const safety = await course('New hire safety')
  const equipment = await course('New hire equipment')
  const draft = await api('author', 'course.create', { title: 'Unpublished hire course', reviewer: ids.reviewer })
  const path = (await api('owner', 'path.create', { name: 'Equipment operator onboarding', team: onboardingTeam })).id
  const revise = (second, days = '2') => api('owner', 'path.revise', {
    path, courses: [safety.id, second], prerequisites: ['', safety.id],
    dueAnchors: ['hire', 'prerequisite'], dueDays: ['1', days],
  })
  await revise(draft.id)
  const mapping = { jobRole: 'Equipment operator', location: 'North plant', path }
  const event = { type: 'hire', eventId: 'hire-delivery-1', employeeId: 'HIRE-1', name: 'Sam Rivera',
    jobRole: mapping.jobRole, location: mapping.location, hireDate: '2030-03-09', timeZone: 'America/Chicago' }
  const issue = (audience, teams = []) => api('owner', 'app.issue', { name: 'Employer HR fixture', audience, teams })
  const hr = await issue('hires.write', [onboardingTeam])
  const elsewhere = await issue('hires.write', [ids.team])
  const roster = await issue('roster.read')
  const send = async (data, status = 200, token = hr.token, cookie) => {
    const response = await h.fetch('/api/beam/v1/hire-events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie, origin: h.origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : { origin: h.origin }) },
      body: JSON.stringify(data),
    })
    const body = JSON.parse(await response.text())
    assert.equal(response.status, status, body.error ?? 'hire event')
    return body
  }
  const hires = async () => (await api('owner', 'people')).members.filter(member => member.employeeId === event.employeeId)

  await api('manager', 'hire-mapping.save', mapping, 403)
  await api('manager', 'hire-mappings', undefined, 403)
  assert.equal((await send(event, 401, null)).error, 'authentication_required')
  assert.equal((await send(event, 403, roster.token)).error, 'audience_forbidden')
  assert.equal((await send(event, 403, hr.token, cookies.owner)).error, 'hire_session_refused')
  assert.equal((await send(event, 409)).error, 'hire_path_not_mapped')
  const saved = await h.submit('hire-mapping.save', cookies.owner, mapping, '/app/integrations')
  assert.equal(saved.searchParams.get('error'), null)
  const settings = await h.raw('/app/integrations', { cookie: cookies.owner })
  assert.equal(settings.status, 200)
  assert.match(await settings.text(), /Equipment operator onboarding/)
  assert.equal((await api('owner', 'hire-mappings')).find(item => item.jobRole === event.jobRole && item.location === event.location).path, path)
  assert.equal((await send(event, 403, elsewhere.token)).error, 'outside_your_teams')
  assert.equal((await send({ ...event, location: 'South plant' }, 409)).error, 'hire_path_not_mapped')
  assert.equal((await send({ ...event, hireDate: '2030-13-01' }, 400)).error, 'invalid_hire_date')
  assert.equal((await send(event, 409)).error, 'course_not_published')
  assert.deepEqual(await hires(), [])

  const { id: revision } = await revise(equipment.id)
  const handbook = await course('New hire site handbook')
  const { id: audience } = await api('owner', 'audience.save', {
    name: 'Onboarding site staff', locations: [mapping.location], teams: [onboardingTeam], course: safety.id, dueDays: 10,
  })
  await api('owner', 'audience.preview', { audience })
  await api('owner', 'audience.state', { audience, state: 'active' })
  const { id: rule } = await api('owner', 'automation.save', {
    name: 'Handbook after hire enrollment', trigger: 'enrollment', sourceCourse: equipment.id,
    targetCourse: handbook.id, team: onboardingTeam, dueDays: 7,
  })
  await api('owner', 'automation.preview', { rule })
  await api('owner', 'automation.state', { rule, state: 'active' })
  const mails = h.mails.length
  const results = await Promise.all([send(event), send(event)])
  const applied = results.find(result => !result.replayed)
  assert.ok(applied)
  assert.equal(applied.pathRevision, revision)
  assert.deepEqual(results.find(result => result.replayed), { ...applied, replayed: true })
  await revise(equipment.id, '8')
  assert.deepEqual(await send(event), { ...applied, replayed: true })
  assert.equal((await send({ ...event, name: 'Another person' }, 409)).error, 'idempotency_key_reused')
  assert.equal((await send({ ...event, eventId: 'new-delivery-id' }, 409)).error, 'hire_identity_already_exists')

  const [person, duplicate] = await hires()
  assert.equal(duplicate, undefined)
  assert.deepEqual([person.id, person.email, person.roles, person.teams], [applied.member, null, ['learner'], [onboardingTeam]])
  const siteAudience = (await api('owner', 'audiences')).audiences.find(item => item.id === audience)
  assert.deepEqual(siteAudience.members.map(item => [item.member, item.outcome]), [[person.id, 'already_open']])
  const records = await api('owner', `records/${person.id}`)
  assert.deepEqual(records.assignments.filter(item => item.course === handbook.id).map(item => item.reason), [`rule ${rule}`])
  const required = records.assignments.filter(item => item.course !== handbook.id)
  assert.deepEqual(required.map(item => item.id).sort(), [...applied.assignments].sort())
  const assignments = await Promise.all(required.map(async item => (await api('owner', `assignments/${item.id}`)).assignment))
  assert.deepEqual(assignments.map(item => [item.course, item.revision, item.pathRevision, item.dueDate, item.dueTime, item.timezone, item.dueAt]), [
    [safety.id, safety.revision, revision, '2030-03-10', '17:00', 'America/Chicago', Date.parse('2030-03-10T22:00:00Z')],
    [equipment.id, equipment.revision, revision, '2030-03-12', '17:00', 'America/Chicago', Date.parse('2030-03-12T22:00:00Z')],
  ])
  const inCompanyZone = await send({ ...event, eventId: 'hire-company-zone', employeeId: 'HIRE-2', timeZone: undefined })
  const companyZoneAssignment = (await api('owner', `assignments/${inCompanyZone.assignments[0]}`)).assignment
  assert.deepEqual([companyZoneAssignment.timezone, companyZoneAssignment.dueAt], ['UTC', Date.parse('2030-03-10T17:00:00Z')])
  assert.equal(h.mails.length, mails)

  await api('owner', 'erasure.policy', { assessmentDays: 0, justification: 'Erase new-hire records on approved request.', consent: true })
  const subject = { kind: 'person', subject: person.id }
  const preview = await api('owner', 'erasure.preview', subject)
  assert.deepEqual(preview.inventory.unsupported, [])
  assert.ok(preview.inventory.rows.some(row => row.table === 'beam_hire_receipts'))
  const job = await api('owner', 'erasure.begin', { ...subject, digest: preview.digest, justification: 'Approved hire erasure.', consent: true })
  for (let step = 0; step < 60; step++) {
    const report = await api('owner', 'erasure.resume', { job: job.id })
    assert.notEqual(report.state, 'failed', report.failure)
    if (report.state === 'complete') break
    assert.notEqual(step, 59, 'New-hire erasure completes')
  }
  assert.equal((await send(event, 409)).error, 'erased_identity')
  assert.deepEqual(await hires(), [])
  await api('owner', 'app.revoke', { credential: hr.id })
  assert.equal((await send(event, 401)).error, 'invalid_application_credential')
}
