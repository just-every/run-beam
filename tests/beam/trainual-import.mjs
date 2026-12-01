import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { harness } from './harness.mjs'

const report = await readFile(new URL('./fixtures/trainual-content-by-user.csv', import.meta.url))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const operator = (h, cookie, action, body, source = 'trainual') => h.fetch(`/api/operator/import/${action}`, {
  method: 'POST',
  headers: {'Content-Type': 'application/json', 'X-Import-Source': source, origin: h.origin, cookie},
  body: JSON.stringify(body),
})
const json = async (response, status = 200) => {
  const result = await response
  const body = await result.json()
  assert.equal(result.status, status, body.error)
  return body
}
const upload = (h, cookie, bytes) => json(operator(h, cookie, 'uploads', {
  name: 'trainual-content-by-user.csv', bundleSha256: digest(bytes), chunkSha256: digest(bytes),
  totalBytes: bytes.length, totalChunks: 1, index: 0, base64: bytes.toString('base64'),
}))
const form = (h, cookie, action, values) => h.raw(`/app/import/${action}`, {
  cookie, form: new URLSearchParams({source: 'trainual', ...values}),
})
const history = (h, cookie) => h.api('history', cookie)
async function setup(h, name) {
  assert.equal((await h.raw('/auth/bootstrap', {body: {token: h.vars.SETUP_TOKEN, displayName: 'Owner'}})).status, 303)
  const owner = await h.signIn(h.vars.OWNER_EMAIL)
  assert.equal((await h.raw('/setup', {cookie: owner, form: new URLSearchParams({confirm: 'yes'})})).status, 303)
  await h.api('business.configure', owner, {name, timezone: 'America/Los_Angeles'})
  return owner
}

export async function trainualImport({h, people, ids}) {
  const before = await history(h, people.owner)
  const sam = await h.api('records/me', people.sam)
  const title = 'Safe opening, "Front desk"'

  const malformed = await upload(h, people.owner, Buffer.from('Subject,User,Score\nOrientation,Harper,100\n'))
  const refused = await form(h, people.owner, 'preview', {uploadId: malformed.uploadId})
  assert.equal(refused.status, 422)
  assert.match(await refused.text(), /header must include subject title, user email, completion score and date completed/)

  const uploaded = await upload(h, people.owner, report)
  await json(operator(h, people.manager, 'plan', {uploadId: uploaded.uploadId}), 401)
  await json(operator(h, people.owner, 'plan', {uploadId: uploaded.uploadId}, 'talentlms'), 404)
  const plan = await json(operator(h, people.owner, 'plan', {uploadId: uploaded.uploadId}))
  assert.equal(plan.bundleSha256, digest(report))
  assert.equal(plan.summary.created, 7)
  assert.equal(plan.counts.unmapped, 1)
  assert.deepEqual(plan.rejected.map(row => row.reason), [
    'Duplicate of report row 2.',
    'Subject incomplete. Progress stays in the original report.',
    'No completion date. No dated history can be created.',
    'Unreadable completion date.',
    'Missing or invalid user email.',
    'Missing subject title.',
    'Invalid completion score. Expected 0 to 100 percent.',
    'Column count differs from the report header.',
    'Duplicate of report row 17.',
    'Unreadable completion date.',
  ])
  assert.ok(plan.rejected.some(row => row.sourceId === 'row-16'), 'blank lines preserve report row numbering')
  assert.deepEqual(await history(h, people.owner), before)
  const preview = await form(h, people.owner, 'preview', {uploadId: uploaded.uploadId})
  assert.equal(preview.status, 200)
  const previewHtml = await preview.text()
  assert.match(previewHtml, /Duplicate of report row 2/)
  assert.match(previewHtml, /omar@another-business\.example[\s\S]{0,300}No matching Beam work email/)
  assert.match(previewHtml, /Department/)
  assert.match(previewHtml, /Mar 23, 2025 05:00pm/)
  const reviewed = {planId: plan.planId, reviewedFingerprint: plan.fingerprint}
  const wrongReview = await json(operator(h, people.owner, 'apply', {...reviewed, reviewedFingerprint: '0'.repeat(64)}), 403)
  assert.equal(wrongReview.error, 'review_fingerprint_mismatch')
  assert.deepEqual(await history(h, people.owner), before)
  assert.equal((await form(h, people.owner, 'apply', reviewed)).status, 303)
  const all = await history(h, people.owner)
  const imported = all.filter(row => row.source === 'Trainual')
  assert.equal(imported.length, 7)
  assert.deepEqual(all.filter(row => row.source !== 'Trainual'), before)
  assert.ok(imported.every(row => row.kind === 'completion' && row.historical && row.sourceCourseName === title && row.mappedCourse === null))
  assert.deepEqual(imported.map(({email, member, name, completedOn}) => [email, member, name, completedOn]).sort(), [
    ['ana@example.test', ids.author, 'Ana Ruiz', '2024-02-29'],
    ['lee@example.test', ids.lee, '이서윤', '2025-03-14'],
    ['omar@another-business.example', null, 'Omar Haddad', '2025-03-12'],
    ['sam@example.test', ids.sam, '', '2025-03-11'],
    ['sam@example.test', ids.sam, 'Zoë Lee, R.N.', '2025-03-10'],
    ['sam@example.test', ids.sam, 'Zoë Lee, R.N.', '2025-08-09'],
    ['sam@example.test', ids.sam, 'Zoë Lee', '2025-03-10'],
  ].sort())
  const first = imported.find(row => row.reportedCompletionDate === 'Mar 10, 2025 12:13pm')
  assert.equal(first.reportedDueDate, 'Mar 23, 2025 05:00pm')
  assert.equal(first.score, '100%')
  assert.deepEqual((await h.api('records/me', people.sam)).completions, sam.completions)
  assert.equal((await h.api('records/me', people.sam)).history.filter(row => row.source === 'Trainual').length, 4)
  assert.ok(!(await history(h, people.manager)).some(row => row.email === 'omar@another-business.example'))
  const check = await form(h, people.owner, 'reconcile', {planId: plan.planId})
  assert.equal(check.status, 200)
  assert.match(await check.text(), /No Beam member with this work email/)

  const repeatedUpload = await upload(h, people.owner, report)
  const repeated = await json(operator(h, people.owner, 'plan', {uploadId: repeatedUpload.uploadId}))
  assert.equal(repeated.planId, plan.planId)
  assert.equal((await form(h, people.owner, 'apply', reviewed)).status, 303)
  assert.deepEqual(await history(h, people.owner), all)

  const company = await harness({bindings: {OWNER_EMAIL: 'owner@another-business.example'}})
  try {
    const owner = await setup(company, 'Another Business')
    const omar = await company.api('person.invite', owner, {email: 'omar@another-business.example', name: 'Omar Haddad', roles: ['learner']})
    await json(operator(company, owner, 'status', {planId: plan.planId}), 404)
    await json(operator(company, owner, 'plan', {uploadId: uploaded.uploadId}), 404)
    await json(operator(company, people.owner, 'plan', {uploadId: uploaded.uploadId}), 401)
    assert.deepEqual(await history(company, owner), [])
    await company.api('erasure.policy', owner, {assessmentDays: 0, justification: 'Approved retention policy', consent: true})
    const custody = await company.api('erasure.preview', owner, {kind: 'person', subject: omar.id})
    const erasure = await company.api('erasure.begin', owner, {
      kind: 'person', subject: omar.id, digest: custody.digest, justification: 'Approved erasure request', consent: true,
    })
    for (let attempt = 0; attempt < 30; attempt++) {
      const state = await company.api('erasure.resume', owner, {job: erasure.id})
      assert.notEqual(state.state, 'failed', state.failure)
      if (state.state === 'complete') break
      assert.notEqual(attempt, 29, 'erasure should finish')
    }
    const reconnect = await upload(company, owner, report)
    assert.equal((await json(operator(company, owner, 'plan', {uploadId: reconnect.uploadId}), 409)).error, 'source_erased')
    await json(operator(company, owner, 'plan', {uploadId: reconnect.uploadId}), 404)
    assert.deepEqual(await history(company, owner), [])
  } finally { await company.close() }

  const nextReport = Buffer.from('Subject Title,User,User Email,Completion Score,Date Due,Date Completed\nClosing checks,Sam Lee,sam@example.test,100%,,"Nov 14, 2025 05:05pm"\nClosing checks,Rosie,rosie@example.test,100%,,2025-11-15\n')
  const catchup = await upload(h, people.owner, nextReport)
  const added = await json(operator(h, people.owner, 'plan', {uploadId: catchup.uploadId, catchup: true}))
  assert.equal(added.summary.created, 2)
  const updatedPreview = await form(h, people.owner, 'preview', {uploadId: catchup.uploadId, catchup: 'true'})
  assert.equal(updatedPreview.status, 200)
  assert.match(await updatedPreview.text(), /rosie@example\.test[\s\S]{0,300}No matching Beam work email/)
  assert.equal((await form(h, people.owner, 'apply', {planId: added.planId, reviewedFingerprint: added.fingerprint})).status, 303)
  assert.equal((await history(h, people.owner)).filter(row => row.source === 'Trainual').length, 9)
  assert.equal((await form(h, people.owner, 'undo', {planId: added.planId})).status, 303)
  assert.deepEqual(await history(h, people.owner), all)
  assert.equal((await form(h, people.owner, 'undo', {planId: plan.planId})).status, 303)
  assert.deepEqual(await history(h, people.owner), before)
}

if (process.argv[1] === import.meta.filename) {
  const h = await harness()
  try {
    const people = {owner: await setup(h, 'Harbour Physio')}, ids = {}
    for (const [key, email, roles] of [
      ['sam', 'sam@example.test', ['learner']],
      ['lee', 'lee@example.test', ['learner']],
      ['author', 'ana@example.test', ['author', 'learner']],
      ['manager', 'tom@example.test', ['manager', 'learner']],
    ]) {
      ids[key] = (await h.api('person.invite', people.owner, {email, name: key, roles})).id
      people[key] = await h.signIn(email, {requested: true})
    }
    await trainualImport({h, people, ids})
    console.log('MOVE-002 Trainual report import passed')
  } finally { await h.close() }
}
