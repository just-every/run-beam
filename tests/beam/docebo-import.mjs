import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'
import { harness } from './harness.mjs'

const fixture = new URL('./fixtures/docebo-users-courses.csv', import.meta.url)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function ownerFor(h, name) {
  assert.equal((await h.raw('/auth/bootstrap', { body: { token: h.vars.SETUP_TOKEN, displayName: name } })).status, 303)
  const owner = await h.signIn(h.vars.OWNER_EMAIL)
  assert.equal((await h.raw('/setup', { cookie: owner, form: new URLSearchParams({ confirm: 'yes' }) })).status, 303)
  await h.api('business.configure', owner, { name, timezone: 'UTC' })
  return owner
}

const post = (h, cookie, action, fields) => h.raw(`/app/import/${action}`, { cookie, form: new URLSearchParams(fields) })

async function door(h, cookie, action, body, expected = 200, source = 'docebo') {
  const response = await h.fetch(`/api/operator/import/${action}`, {
    method: 'POST', headers: { cookie, origin: h.origin, 'content-type': 'application/json', 'X-Import-Source': source }, body: JSON.stringify(body),
  })
  const json = await response.json()
  assert.equal(response.status, expected, `${action}: ${JSON.stringify(json).slice(0, 300)}`)
  return json
}

async function upload(h, owner, bytes) {
  const hash = sha256(bytes)
  const { uploadId } = await door(h, owner, 'uploads', { name: 'docebo-users-courses.csv', bundleSha256: hash,
    totalBytes: bytes.length, totalChunks: 1, index: 0, chunkSha256: hash, base64: bytes.toString('base64') })
  return uploadId
}

async function browserPreview(h, owner) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.BEAM_BROWSER_EXECUTABLE })
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true })
    await context.addCookies(owner.split('; ').map(cookie => {
      const at = cookie.indexOf('=')
      return { name: cookie.slice(0, at), value: cookie.slice(at + 1), url: h.origin }
    }))
    const page = await context.newPage()
    await page.goto(`${h.origin}/app/import`)
    await page.getByLabel('Users – Courses report (.csv)').setInputFiles(fileURLToPath(fixture))
    const [response] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === '/app/import/preview' && res.request().method() === 'POST'),
      page.getByRole('button', { name: 'Preview Docebo import' }).click(),
    ])
    assert.equal(response.status(), 200)
    await page.getByRole('heading', { name: 'Import preview' }).waitFor()
    return { uploadId: new URLSearchParams(response.request().postData()).get('uploadId'), preview: await response.text() }
  } finally { await browser.close() }
}

export async function doceboImportCheck() {
  const first = await harness()
  try {
    const owner = await ownerFor(first, 'Harbour Clinic')
    const sam = await first.api('person.invite', owner, { email: 'sam@example.test', name: 'Sam Lee', roles: ['learner'] })
    const lee = await first.api('person.invite', owner, { email: 'lee@example.test', name: 'Léa Park', roles: ['learner'] })
    await first.api('person.invite', owner, { email: 'jo@example.test', name: 'Jo Rivera', roles: ['learner'] })
    const samCookie = await first.signIn('sam@example.test', { requested: true })
    const history = () => first.api('history', owner)

    const bytes = await readFile(fixture)
    const incomplete = await upload(first, owner, Buffer.from('Username,Email\nsam.lee,sam@example.test\n'))
    const invalid = await door(first, owner, 'plan', { uploadId: incomplete })
    assert.match(invalid.rejected[0].reason, /Missing Docebo columns: .*Course unique ID/)
    assert.equal(invalid.summary.created, 0)
    assert.equal((await post(first, owner, 'undo', { planId: invalid.planId })).status, 303)

    const sample = bytes.toString().split('\n').slice(0, 2)
    const withField = (label, value) => Buffer.from(`${sample[0]},${label}\n${sample[1]},${value}\n`)
    const withExtra = await door(first, owner, 'plan', { uploadId: await upload(first, owner, withField('Branch name', 'Harbour clinic')) })
    assert.equal(withExtra.summary.created, 1)
    assert.ok(withExtra.rejected.some(row => row.reason.includes('Columns kept in the original CSV only: Branch name')))
    assert.equal((await post(first, owner, 'undo', { planId: withExtra.planId })).status, 303)

    const conflicting = await upload(first, owner, Buffer.from(`${sample.join('\n')}\n${sample[1].replace(/,96$/, ',77')}\n`))
    const conflict = await door(first, owner, 'plan', { uploadId: conflicting })
    assert.equal(conflict.summary.created, 0)
    assert.ok(conflict.rejected.every(row => row.reason.includes('conflicting evidence')))
    assert.equal((await post(first, owner, 'undo', { planId: conflict.planId })).status, 303)

    const unsafe = await upload(first, owner, withField('Password', 'example-noncredential-fixture'))
    assert.equal((await door(first, owner, 'plan', { uploadId: unsafe }, 422)).error, 'source_credential')
    await door(first, owner, 'plan', { uploadId: unsafe }, 404)

    const { uploadId, preview } = await browserPreview(first, owner)
    await door(first, samCookie, 'plan', { uploadId }, 401)
    await door(first, owner, 'plan', { uploadId }, 404, 'talentlms')
    for (const reason of ['Duplicate completion from CSV row 2', 'No Beam person', 'Missing work email', 'In progress',
      'Missing or invalid completion date', 'conflicting identities', 'Column count', 'CSV row 14',
      'Sam Lee', 'sam.lee', '2025-03-14 15:40:02', 'Opening, locking and']) assert.ok(preview.includes(reason), reason)
    const plan = await door(first, owner, 'plan', { uploadId })
    assert.equal(plan.bundleSha256, sha256(bytes))
    assert.equal(plan.summary.created, 5)
    assert.equal(plan.rejected.length, 11)
    assert.deepEqual(await history(), [])

    const fields = { planId: plan.planId, reviewedFingerprint: plan.fingerprint }
    assert.equal((await post(first, owner, 'apply', fields)).status, 303)
    const applied = await history()
    assert.deepEqual(applied.map(row => [row.member, row.sourceCourse, row.completedOn, row.score]).sort(), [
      [sam.id, 'C00381', '2025-03-14', '96'], [sam.id, 'C00381', '2025-03-14', '100'], [sam.id, 'C00385', '2025-02-11', '84'],
      [lee.id, 'C00383', '2024-02-29', ''], [lee.id, 'C00384', '2024-02-29', '90'],
    ].sort())
    assert.ok(applied.every(row => row.kind === 'completion' && row.source === 'Docebo' && row.historical && row.mappedCourse === null))
    assert.equal(applied.find(row => row.sourceCourse === 'C00381').sourceCourseName, 'Opening, locking and "all clear"')
    assert.equal(applied.find(row => row.sourceCourse === 'C00383').name, 'Léa Park, 김')
    const learner = await first.api('records/me', samCookie)
    assert.equal(learner.history.length, 3)
    assert.deepEqual(learner.completions, [])

    const replay = await door(first, owner, 'plan', { uploadId: await upload(first, owner, bytes) })
    assert.equal(replay.planId, plan.planId)
    assert.equal((await post(first, owner, 'apply', fields)).status, 303)
    assert.deepEqual(await history(), applied)

    const other = await harness({ bindings: { OWNER_EMAIL: 'owner@coastside.example' } })
    try {
      const otherOwner = await ownerFor(other, 'Coastside Workshop')
      const noor = await other.api('person.invite', otherOwner, { email: 'noor@coastside.example', name: 'Noor Ali', roles: ['learner'] })
      await door(other, otherOwner, 'plan', { uploadId }, 404)
      await door(other, otherOwner, 'apply', fields, 404)
      const local = await door(other, otherOwner, 'plan', { uploadId: await upload(other, otherOwner, bytes) })
      assert.equal(local.summary.created, 1)
      await door(other, otherOwner, 'apply', { planId: local.planId, reviewedFingerprint: local.fingerprint })
      assert.deepEqual((await other.api('history', otherOwner)).map(row => [row.member, row.email]), [[noor.id, 'noor@coastside.example']])
      assert.deepEqual(await history(), applied)
    } finally { await other.close() }

    assert.equal((await post(first, owner, 'reconcile', { planId: plan.planId })).status, 200)
    const changedRows = bytes.toString().split('\n').filter((row, index) => index === 0 || row.endsWith(',100') || row.includes('C00384'))
    const changed = Buffer.from([
      changedRows[0],
      changedRows[1].replace('sam@example.test', 'jo@example.test'),
      changedRows[1].replace('sam@example.test', 'jo@example.test').replace('2025-03-14', '2025-03-15'),
      changedRows[2].replace(/,90$/, ',87'),
    ].join('\n'))
    const catchup = await door(first, owner, 'plan', { uploadId: await upload(first, owner, changed), catchup: true })
    assert.equal(catchup.summary.updated, 1)
    assert.equal(catchup.summary.created, 0)
    assert.equal(catchup.rejected.filter(row => row.reason.includes('previously matched to a different Beam person')).length, 2)
    assert.equal((await post(first, owner, 'apply', { planId: catchup.planId, reviewedFingerprint: catchup.fingerprint })).status, 303)
    const updated = await history()
    assert.equal(updated.find(row => row.sourceCourse === 'C00384').score, '87')
    assert.equal(updated.find(row => row.score === '100').member, sam.id)
    assert.equal((await post(first, owner, 'undo', { planId: catchup.planId })).status, 303)
    const reviewed = applied.find(row => row.score === '100')
    await first.api('history.accept', owner, { history: reviewed.id, note: 'Checked against the training record.' })
    assert.equal((await post(first, owner, 'undo', { planId: plan.planId })).status, 303)
    assert.deepEqual((await history()).map(row => row.id), [reviewed.id])

    await first.api('erasure.policy', owner, { assessmentDays: 0, justification: 'Delete records for approved erasure requests.', consent: true })
    const subject = { kind: 'person', subject: sam.id }
    const erasePreview = await first.api('erasure.preview', owner, subject)
    const erase = await first.api('erasure.begin', owner, { ...subject, digest: erasePreview.digest, justification: 'Approved erasure request.', consent: true })
    let erasure
    for (let step = 0; step < 30; step++) {
      erasure = await first.api('erasure.resume', owner, { job: erase.id })
      assert.notEqual(erasure.state, 'failed', erasure.failure)
      if (erasure.state === 'complete') break
    }
    assert.equal(erasure?.state, 'complete')
    assert.deepEqual(await history(), [])
    const reupload = await upload(first, owner, Buffer.from(bytes.toString().replace('2025-02-11,84', '2025-02-12,84')))
    assert.equal((await door(first, owner, 'plan', { uploadId: reupload }, 409)).error, 'source_erased')
    await door(first, owner, 'plan', { uploadId: reupload }, 404)
  } finally { await first.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await doceboImportCheck()
  console.log('MOVE-003 Docebo CSV import passed')
}
