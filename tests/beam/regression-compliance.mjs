import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createPortability } from '@runeditrun/rer/modules/portability'
import { exportArchive, importArchive } from '@runeditrun/rer/modules/portability/files'
import policy from '../../scripts/installer/portability-policy.mjs'
import { workbook } from './fixtures.mjs'
import { file, harness } from './harness.mjs'
import { migrations } from './regression-archive.mjs'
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
  assert.equal(decision.revision, course.revision)
  return { ...decision.credit.find(credit => credit.member === f.ids.manager), decision: decision.id }
}

async function checkPortability(f, credit) {
  const { h, cookies, ids } = f
  const archiveFolder = await mkdtemp(join(process.cwd(), '.beam-compliance-'))
  try {
    const jsonExport = async (worker, cookie) => {
      const response = await worker.raw('/app/data-export.json', { cookie })
      assert.equal(response.status, 200)
      return (await response.json()).records
    }
    const source = await jsonExport(h, cookies.owner)
    assert.equal(source.beam_members.rows.find(row => row.id === ids.learner).supervisor_since, '2028-08-31')
    assert.ok(source.beam_history_credits.rows.find(row => row.id === credit.decision).revision_id)
    assert.ok(source.beam_assignments.rows.some(row => row.compliance_requirement_id))
    const placements = async worker => (await worker.db.prepare('SELECT id, compliance_placement FROM beam_members WHERE compliance_placement<>0 ORDER BY id').all()).results
    const archive = join(archiveFolder, 'installation.rer')
    await exportArchive(await createPortability({ db: h.db, buckets: { files: h.files }, policy }), archive)
    const target = await harness()
    try {
      assert.equal((await target.raw('/app/programs', { cookie: cookies.owner })).status, 303)
      await importArchive(await createPortability({ db: target.db, buckets: { files: target.files }, policy, migrations }), archive)
      assert.equal((await target.raw('/auth/bootstrap', { body: { token: target.vars.SETUP_TOKEN, displayName: 'Owner' } })).status, 303)
      const owner = await target.signIn('owner@example.test')
      await target.raw('/setup', { cookie: owner, form: new URLSearchParams({ confirm: 'yes' }) })
      const restored = await jsonExport(target, owner)
      for (const table of ['beam_compliance_programs', 'beam_compliance_active', 'beam_compliance_requirements', 'beam_history_credits']) {
        const sort = rows => [...rows].sort((a, b) => (a.id ?? a.state).localeCompare(b.id ?? b.state))
        assert.deepEqual(sort(restored[table].rows), sort(source[table].rows), table)
      }
      const roster = records => records.beam_members.rows.filter(row => row.supervisor_status).map(row => [row.id, row.supervisor_status, row.supervisor_since]).sort()
      const assignments = records => records.beam_assignments.rows.filter(row => row.compliance_requirement_id).map(row => [row.id, row.compliance_requirement_id, row.course_revision_id, row.due_at]).sort()
      assert.deepEqual(roster(restored), roster(source))
      assert.deepEqual(assignments(restored), assignments(source))
      assert.deepEqual(await placements(target), await placements(h))
    } finally { await target.close() }
  } finally { await rm(archiveFolder, { recursive: true, force: true }) }
}

export async function complianceProgramsCheck() {
  const f = await fixture({ clock: Date.parse('2028-02-29T12:00:00Z') })
  const { h, api, ids, cookies, course } = f
  try {
    await api('owner', 'business.configure', { name: 'Regression training', timezone: 'America/Los_Angeles' })
    const [staff, supervisor, illinois, newYork] = await Promise.all([
      course('California staff edition'), course('California supervisor edition'),
      course('Illinois edition'), course('Interactive New York edition'),
    ])
    const edit = (person, fields) => api('owner', 'person.directory', { member: ids[person], ...fields })
    const records = async person => (await api('owner', `records/${ids[person]}`)).assignments
    const byCourse = async (person, edition) => (await records(person)).filter(row => row.course === edition.id)
    const tick = async () => assert.equal((await h.scheduled()).outcome, 'ok')
    const advance = async (to, utcTime = '12:00') => {
      await h.setClock(Date.parse(`${to}T${utcTime}:00Z`))
      for (const role of ['owner', 'reviewer', 'author']) cookies[role] = await h.signIn(`${role}@example.test`)
    }

    await edit('learner', { location: 'Fresno DC', supervisorStatus: 'non_supervisor', hireDate: '2028-02-29' })
    await edit('assessor', { location: 'Illinois', hireDate: '2028-02-29' })
    await edit('other', { location: 'Albany', hireDate: '2028-02-29' })
    await edit('manager', { location: 'Fresno DC', hireDate: '2028-02-29' })
    const manual = (person, edition) => api('owner', 'assignment.create', { course: edition.id, learners: [ids[person]], dueDate: '2028-06-01' })
    const ordinary = (await manual('other', illinois)).created[0]
    for (const lesson of (await api('other', `assignments/${ordinary}`)).lessons) await api('other', 'lesson.complete', { assignment: ordinary, lesson: lesson.id })
    const ordinaryRule = (await api('owner', 'renewal.save', { course: illinois.id, basis: 'annual', leadDays: 30, graceDays: 0 })).id
    await api('owner', 'renewal.preview', { rule: ordinaryRule })
    await api('owner', 'renewal.state', { rule: ordinaryRule, state: 'active' })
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
    await api('owner', 'person.roles', { member: ids.author, roles: ['author', 'reviewer'] })
    assert.ok(!(await api('author', 'programs')).editions.some(edition => edition.id === staff.revision))
    await api('author', 'compliance.approve', california, 403)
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
    const illinoisFields = { state: 'IL', locations: 'Illinois', revision_all: illinois.revision, note: california.note, qualified: true }
    const originalIllinois = await api('reviewer', 'compliance.approve', illinoisFields)
    assert.equal((await programs()).approved.length, 3)

    const newerIllinois = await f.nextRevision(illinois)
    await f.publish(newerIllinois, { reassignment: 'none' })
    const conflicting = (await manual('assessor', illinois)).created[0]
    await tick()
    assert.deepEqual((await api('owner', 'programs')).blockers.map(row => row.assignment), [conflicting])
    assert.deepEqual((await programs()).blockers, [])
    const conflictPage = await h.raw('/app/programs', { cookie: cookies.owner })
    assert.match(await conflictPage.text(), /action="\/app\/do\/assignment\.cancel"/)
    const cancelled = await h.submit('assignment.cancel', cookies.owner, { assignment: conflicting, reason: 'Keep the reviewed Illinois edition' }, '/app/programs')
    assert.equal(cancelled.searchParams.get('error'), null)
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
    const illinoisProgramAssignments = async () => (await byCourse('assessor', illinois)).filter(row => row.id !== conflicting)
    const [initial] = await illinoisProgramAssignments()
    const view = () => api('assessor', `assignments/${initial.id}`)
    assert.equal((await view()).assignment.revision, illinois.revision, 'publication does not silently change the reviewed edition')
    for (const lesson of (await view()).lessons) await api('assessor', 'lesson.complete', { assignment: initial.id, lesson: lesson.id })
    const completion = (await view()).completion
    assert.equal(completion.expiresAt, Date.parse('2029-02-28T17:00:00-08:00'))
    const automation = () => api('owner', 'automation-controls')
    const policyVersion = async () => (await automation()).policy.version
    const automationPage = await h.raw('/app/automation', { cookie: cookies.owner })
    assert.equal(automationPage.status, 200)
    const illinoisRule = originalIllinois.requirements[0].id
    assert.ok((await automationPage.text()).includes(`name="rule" value="${illinoisRule}"`))
    const savedMode = await h.submit('automation.policy', cookies.owner,
      { rule: illinoisRule, kind: 'renewal', mode: 'approval', version: await policyVersion() }, '/app/automation')
    assert.equal(savedMode.searchParams.get('error'), null)
    const replacement = await api('reviewer', 'compliance.approve', { ...illinoisFields, previous: originalIllinois.id })
    assert.ok((await automation()).controls.some(row => row.rule === replacement.requirements[0].id && row.kind === 'renewal' && row.mode === 'approval'))

    await advance('2028-09-01', '02:00') // August 31 in the employer's time zone.
    await edit('learner', { supervisorStatus: 'supervisor' })
    await tick()
    const [promoted] = await byCourse('learner', supervisor)
    const { assignment: assigned, compliance } = await api('owner', `assignments/${promoted.id}`)
    assert.equal(assigned.revision, supervisor.revision)
    assert.equal(assigned.dueDate, '2029-02-28', 'six calendar months from promotion, clamped to month end')
    assert.deepEqual(compliance, { state: 'CA', minutes: 120, interactive: 1 })
    assert.equal((await h.raw(`/app/learn/${promoted.id}`, { cookie: cookies.owner })).status, 200)
    assert.equal((await byCourse('learner', staff))[0].status, 'cancelled')
    assert.equal((await illinoisProgramAssignments()).length, 1)

    await advance('2029-01-28')
    await tick()
    assert.equal((await illinoisProgramAssignments()).length, 1)
    assert.deepEqual(await records('manager'), [])
    await advance('2029-01-29')
    await tick()
    assert.equal((await illinoisProgramAssignments()).length, 1, 'replacement retains the approval control')
    const held = (await automation()).executions.find(row => row.rule_id === replacement.requirements[0].id && row.outcome === 'approval_required')
    assert.ok(held)
    await api('owner', 'automation.approve', { execution: held.id, version: await policyVersion() })
    await Promise.all([tick(), api('owner', 'compliance.run', {})])
    await tick()
    const illinoisRecords = await illinoisProgramAssignments()
    assert.equal(illinoisRecords.length, 2)
    const renewal = illinoisRecords.find(row => row.status === 'open')
    assert.equal(renewal.dueDate, '2029-02-28')
    assert.equal((await api('owner', `assignments/${renewal.id}`)).assignment.revision, illinois.revision)
    const regular = (await byCourse('other', illinois)).find(row => row.status === 'open')
    assert.equal(regular.dueDate, '2029-02-28', 'the general course renewal still runs outside Illinois')
    assert.equal((await api('owner', `assignments/${regular.id}`)).assignment.revision, newerIllinois)
    const creditedRecord = await api('owner', `records/${ids.manager}`)
    assert.deepEqual(creditedRecord.assignments.map(row => [row.course, row.dueDate]), [[staff.id, credit.expiresOn]])
    assert.deepEqual(creditedRecord.completions, [], 'credit and renewal preserve the imported record as history')

    await edit('learner', { location: ' Albany ' })
    await tick()
    await tick()
    assert.equal((await byCourse('learner', supervisor))[0].status, 'cancelled')
    assert.deepEqual((await byCourse('learner', newYork)).map(row => row.status), ['open'])
    assert.equal((await illinoisProgramAssignments()).length, 2)
    await edit('learner', { employment: 'terminated' })
    await tick()
    assert.equal((await byCourse('learner', newYork))[0].status, 'cancelled')
    await edit('learner', { employment: 'active' })
    await tick()
    await tick()
    assert.deepEqual((await byCourse('learner', newYork)).map(row => row.status), ['open', 'cancelled'])
    const currentCalifornia = (await programs()).approved.find(program => program.state === 'CA')
    const newerStaff = await f.nextRevision(staff)
    await f.publish(newerStaff, { reassignment: 'none' })
    await api('reviewer', 'compliance.approve', { ...california, previous: currentCalifornia.id, revision_non_supervisor: newerStaff })
    await tick()
    const newStaff = (await byCourse('manager', staff)).find(row => row.status === 'open')
    assert.equal(newStaff.dueDate, '2028-08-29', 'a credit for the previous edition does not become evidence for its replacement')
    assert.equal((await api('owner', `assignments/${newStaff.id}`)).assignment.revision, newerStaff)
    await checkPortability(f, credit)
  } finally {
    await h.close()
  }
}
