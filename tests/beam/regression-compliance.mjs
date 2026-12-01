import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { workbook } from './fixtures.mjs'
import { file } from './harness.mjs'
import { fixture } from './regression-fixture.mjs'

async function creditStaffTraining(f, course) {
  const { h, cookies, api } = f
  const bundle = Buffer.from(JSON.stringify({
    courseList: file('courses.csv', 'ID,Course,Code,Category\r\n301,California staff edition,CA,Operations\r\n'),
    dateFormat: 'YMD',
    mappings: { 301: course.id },
    reports: [{ course: '301', file: file('staff-training.xlsx', workbook([['Users', [
      ['User', 'Email', 'Completion date', 'Score'], ['Manager', 'manager@example.test', '2027-03-01', 100],
    ]]])) }],
  }))
  const door = async (action, body) => {
    const response = await h.fetch(`/api/operator/import/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: h.origin, 'X-Import-Source': 'talentlms', cookie: cookies.owner },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 200, `import ${action}`)
    return response.json()
  }
  const sha = createHash('sha256').update(bundle).digest('hex')
  const { uploadId } = await door('uploads', {
    name: 'staff-training.json', bundleSha256: sha, totalBytes: bundle.length, totalChunks: 1, index: 0, chunkSha256: sha, base64: bundle.toString('base64'),
  })
  const plan = await door('plan', { uploadId })
  let state
  for (let batch = 0; batch < 50 && state !== 'completed'; batch++) {
    state = (await door('apply', { planId: plan.planId, reviewedFingerprint: plan.fingerprint })).job.state
  }
  assert.equal(state, 'completed')
  const decision = await api('owner', 'credit.approve', { course: course.id, intervalDays: 730, reason: 'Reviewed the imported staff edition' })
  return decision.credit.find(credit => credit.member === f.ids.manager)
}

export async function complianceProgramsCheck() {
  const f = await fixture({ clock: Date.parse('2028-02-29T12:00:00Z') })
  const { h, api, ids, cookies, course } = f
  try {
    const [staff, supervisor, illinois, newYork] = await Promise.all([
      course('California staff edition'), course('California supervisor edition'),
      course('Illinois edition'), course('Interactive New York edition'),
    ])
    const edit = (person, fields) => api('owner', 'person.directory', { member: ids[person], ...fields })
    const records = async person => (await api('owner', `records/${ids[person]}`)).assignments
    const byCourse = async (person, edition) => (await records(person)).filter(row => row.course === edition.id)
    const tick = async () => assert.equal((await h.scheduled()).outcome, 'ok')
    const advance = async to => {
      await h.setClock(Date.parse(`${to}T12:00:00Z`))
      cookies.owner = await h.signIn('owner@example.test')
    }

    await edit('learner', { location: 'Fresno DC', supervisorStatus: 'non_supervisor', hireDate: '2028-02-29' })
    await edit('assessor', { location: 'Illinois', hireDate: '2028-02-29' })
    await edit('other', { location: 'Albany', hireDate: '2028-02-29' })
    await edit('manager', { location: 'Fresno DC', hireDate: '2028-02-29' })
    const california = {
      state: 'CA', locations: 'Fresno DC', revision_non_supervisor: staff.revision,
      revision_supervisor: supervisor.revision, note: 'Reviewed language, interaction and applicability.', qualified: 'yes',
    }
    const programs = () => api('reviewer', 'programs')
    const templates = (await programs()).templates
    assert.deepEqual(templates.CA.requirements.map(row => [row.audience, row.minutes, row.initialMonths, row.renewalMonths]),
      [['supervisor', 120, 6, 24], ['non_supervisor', 60, 6, 24]])
    assert.equal(templates.NY.requirements[0].interactive, true)
    assert.equal(templates.IL.requirements[0].renewalMonths, 12)
    await api('manager', 'compliance.approve', california, 403)
    await api('reviewer', 'compliance.approve', { ...california, qualified: false }, 400)
    await api('reviewer', 'compliance.run', {}, 403)
    await tick()
    assert.deepEqual(await records('learner'), [], 'templates cannot enroll before approval')

    const page = await h.raw('/app/programs', { cookie: cookies.reviewer })
    assert.equal(page.status, 200)
    assert.match(await page.text(), /action="\/app\/do\/compliance\.approve"/)
    const approved = await h.submit('compliance.approve', cookies.reviewer, california, '/app/programs')
    assert.equal(approved.pathname, '/app/programs')
    assert.equal(approved.searchParams.get('error'), null)
    await api('reviewer', 'compliance.approve', california, 409)
    await api('reviewer', 'compliance.approve', { state: 'NY', locations: 'Albany', revision_all: newYork.revision, note: california.note, qualified: true })
    await api('reviewer', 'compliance.approve', { state: 'IL', locations: 'Illinois', revision_all: illinois.revision, note: california.note, qualified: true })
    assert.equal((await programs()).approved.length, 3)

    const newerIllinois = await f.nextRevision(illinois)
    await f.publish(newerIllinois, { reassignment: 'none' })
    await tick()
    assert.deepEqual(await records('manager'), [], 'unknown California supervisor status is held')
    const credit = await creditStaffTraining(f, staff)
    assert.equal(credit.expiresOn, '2029-02-28')
    await edit('manager', { supervisorStatus: 'non_supervisor' })
    await tick()
    assert.deepEqual(await records('manager'), [], 'current imported credit covers the approved staff edition')
    const [staffAssignment] = await byCourse('learner', staff)
    assert.equal(staffAssignment.dueDate, '2028-08-29')
    assert.deepEqual((await byCourse('other', newYork)).map(row => row.dueDate), ['2029-02-28'])
    const [initial] = await byCourse('assessor', illinois)
    const view = () => api('assessor', `assignments/${initial.id}`)
    assert.equal((await view()).assignment.revision, illinois.revision, 'publication does not silently change the reviewed edition')
    for (const lesson of (await view()).lessons) await api('assessor', 'lesson.complete', { assignment: initial.id, lesson: lesson.id })
    const completion = (await view()).completion
    assert.equal(completion.expiresAt, Date.parse('2029-02-28T17:00:00Z'))

    await advance('2028-08-31')
    await edit('learner', { supervisorStatus: 'supervisor' })
    await tick()
    const [promoted] = await byCourse('learner', supervisor)
    const assigned = (await api('owner', `assignments/${promoted.id}`)).assignment
    assert.equal(assigned.revision, supervisor.revision)
    assert.equal(assigned.dueDate, '2029-02-28', 'six calendar months from promotion, clamped to month end')
    assert.equal((await byCourse('learner', staff))[0].status, 'cancelled')
    assert.equal((await byCourse('assessor', illinois)).length, 1)

    await advance('2029-01-28')
    await tick()
    assert.equal((await byCourse('assessor', illinois)).length, 1)
    assert.deepEqual(await records('manager'), [])
    await advance('2029-01-29')
    await Promise.all([tick(), api('owner', 'compliance.run', {})])
    await tick()
    const illinoisRecords = await byCourse('assessor', illinois)
    assert.equal(illinoisRecords.length, 2)
    const renewal = illinoisRecords.find(row => row.status === 'open')
    assert.equal(renewal.dueDate, '2029-02-28')
    assert.equal((await api('owner', `assignments/${renewal.id}`)).assignment.revision, illinois.revision)
    const creditedRecord = await api('owner', `records/${ids.manager}`)
    assert.deepEqual(creditedRecord.assignments.map(row => [row.course, row.dueDate]), [[staff.id, credit.expiresOn]])
    assert.deepEqual(creditedRecord.completions, [], 'credit and renewal preserve the imported record as history')

    await edit('learner', { location: ' Albany ' })
    await tick()
    await tick()
    assert.equal((await byCourse('learner', supervisor))[0].status, 'cancelled')
    assert.deepEqual((await byCourse('learner', newYork)).map(row => row.status), ['open'])
    assert.equal((await byCourse('assessor', illinois)).length, 2)
    await edit('learner', { employment: 'terminated' })
    await tick()
    assert.equal((await byCourse('learner', newYork))[0].status, 'cancelled')
    await edit('learner', { employment: 'active' })
    await tick()
    await tick()
    assert.deepEqual((await byCourse('learner', newYork)).map(row => row.status), ['open', 'cancelled'])
  } finally {
    await h.close()
  }
}
