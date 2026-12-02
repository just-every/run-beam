import assert from 'node:assert/strict'
import {createHash, randomUUID, sign} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {harness} from './harness.mjs'
import {importTrust} from './import-flows.mjs'

const namespace = 'talentlms-portal'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const fixture = new URL('./fixtures/talentlms/northwind-portal.xlsx', import.meta.url)
const expected = {
  user: [205, 200, 5], course: [11, 10, 1], enrollment: [205, 203, 2],
  category: [3, 0, 3], branch: [3, 0, 3], group: [4, 0, 4],
  'user-to-group': [200, 0, 200], 'user-to-branch': [200, 0, 200],
  'course-to-group': [10, 0, 10], 'course-to-branch': [10, 0, 10], 'workbook-link': [1, 0, 1],
}

export async function talentLmsPortalImportCheck() {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const trust = importTrust()
  const h = await harness({bindings: {...trust.bindings, OWNER_EMAIL: 'owner@example.com'}})
  try {
    assert.equal((await h.raw('/auth/bootstrap', {body: {token: h.vars.SETUP_TOKEN, displayName: 'Northwind Owner'}})).status, 303)
    const owner = await h.signIn(h.vars.OWNER_EMAIL)
    assert.equal((await h.raw('/setup', {cookie: owner, form: new URLSearchParams({confirm: 'yes'})})).status, 303)
    await h.api('business.configure', owner, {name: 'Northwind Cold Chain', timezone: 'Europe/Amsterdam'})
    await h.api('import.settings', owner, {enabled: true})
    const bootedAt = elapsed(), sent = h.mails.length, attempts = h.edge.attempts.length
    const call = async (action, body, review, status = 200) => {
      const iat = Math.floor(Date.now() / 1000)
      const kid = 'business-a'
      const header = Buffer.from(JSON.stringify({alg: 'ES256', typ: 'rer-import-grant+jwt', kid})).toString('base64url')
      const claims = {v: 1, iss: h.vars.RER_OWNER_CLAIM_ISSUER, aud: h.origin,
        installationId: h.vars.RER_OWNER_CLAIM_INSTALLATION_ID, email: h.vars.OWNER_EMAIL, jti: randomUUID(), iat, exp: iat + 300,
        action: action === 'activate-people' ? 'apply' : action, namespace, maxBytes: 10_000_000, maxChunks: 1024, maxRecords: 100_000, ...review}
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
      const signature = sign('sha256', Buffer.from(`${header}.${payload}`), {key: trust.keys[kid].privateKey, dsaEncoding: 'ieee-p1363'}).toString('base64url')
      const response = await h.fetch(`/api/rer/import/${action}`, {method: 'POST', headers: {
        'content-type': 'application/json', authorization: `Bearer ${header}.${payload}.${signature}`,
      }, body: JSON.stringify(body)})
      const value = await response.json()
      assert.equal(response.status, status, `${action}: ${response.status} ${value.error ?? ''} ${value.details?.reason ?? ''}`)
      return value
    }
    const bytes = await readFile(fixture)
    const upload = async () => {
      let uploadId
      const totalChunks = Math.ceil(bytes.length / 65536)
      for (let index = 0; index < totalChunks; index++) {
        const chunk = bytes.subarray(index * 65536, (index + 1) * 65536)
        ;({uploadId} = await call('uploads', {uploadId, name: 'northwind-portal.xlsx', bundleSha256: hash(bytes),
          totalBytes: bytes.length, totalChunks, index, chunkSha256: hash(chunk), base64: chunk.toString('base64')}))
      }
      assert.equal((await call('uploads', {uploadId})).complete, true)
      return uploadId
    }
    const before = await h.api('people', owner)
    const uploadId = await upload(), uploadedAt = elapsed()
    const plan = await call('plan', {uploadId}), plannedAt = elapsed()
    assert.equal(plan.bundleSha256, hash(bytes))
    assert.equal(plan.summary.sourceRecords, 852)
    assert.equal(plan.rejected.length, 439)
    for (const reason of ['Duplicate of', 'valid work email', 'requires owner role mapping', 'another owner', 'Enrollment lacks a carried user', 'Excel hyperlink']) {
      assert.ok(plan.rejected.some(row => row.reason.includes(reason)), reason)
    }
    assert.ok(plan.diagnostics.some(row => row.message.includes('ambiguous')))
    assert.ok(plan.diagnostics.some(row => row.message.includes('Exclude-from-emails')))
    assert.deepEqual(await h.api('people', owner), before, 'plan is write-free for people')
    assert.deepEqual(await h.api('history', owner), [], 'plan is write-free for training history')
    const ownerPreview = await h.raw('/app/import/preview', {cookie: owner, form: new URLSearchParams({source: namespace, uploadId})})
    assert.equal(ownerPreview.status, 200)
    const previewPage = await ownerPreview.text()
    assert.ok(previewPage.includes(plan.fingerprint), 'owner reviews the same plan fingerprint as Business')
    const approval = {fingerprint: plan.fingerprint, approvalRecordId: randomUUID(), approvedAt: new Date().toISOString()}
    const apply = {planId: plan.planId, reviewedFingerprint: plan.fingerprint}
    const wrong = (plan.fingerprint[0] === '0' ? '1' : '0') + plan.fingerprint.slice(1)
    await call('apply', {...apply, reviewedFingerprint: wrong}, approval, 403)
    await call('activate-people', apply, approval, 409)
    let result, requests = 0
    do {
      result = await call('apply', apply, approval)
      assert.ok(['queued', 'applying', 'completed'].includes(result.job.state), result.job.state)
      assert.ok(++requests < 100)
    } while (result.job.state !== 'completed')
    const stagedAt = elapsed()
    assert.deepEqual(await h.api('people', owner), before, 'staging is inert until the reviewed workforce action')
    const pending = await call('reconcile', {planId: plan.planId})
    assert.equal(pending.ok, false)
    assert.equal(pending.accounts.pending, 200)
    await call('activate-people', {...apply, reviewedFingerprint: wrong}, approval, 403)
    const provision = async () => {
      const accounts = []
      let offset = 0
      do {
        const batch = await call('activate-people', {...apply, offset}, approval)
        accounts.push(...batch.people)
        offset = batch.nextOffset
      } while (offset !== null)
      assert.equal(accounts.length, 200)
      assert.ok(accounts.every(account => account.status === 'present'))
    }
    await provision()
    const appliedAt = elapsed()

    const receipt = await call('reconcile', {planId: plan.planId})
    assert.equal(receipt.ok, true)
    assert.deepEqual(receipt.accounts, {active: 180, inactive: 20, pending: 0, changed: 0})
    assert.equal(receipt.counts.sourceRecords, 852)
    assert.deepEqual(receipt.counts.byKind, {'portal-user': 200, 'portal-course': 10, completion: 121, 'portal-enrollment': 82})
    const people = (await h.api('people', owner)).members.filter(person => !person.owner)
    const history = await h.api('history', owner)
    assert.equal(people.length, 200)
    assert.equal(people.filter(person => person.status === 'active').length, 180)
    assert.equal(people.filter(person => person.status === 'inactive').length, 20)
    assert.ok(people.every(person => person.roles.length === 1 && person.roles[0] === 'learner'))
    for (const [kind, counts] of Object.entries(expected)) {
      const input = receipt.sourceIds.filter(row => row.kind === kind)
      const omitted = plan.rejected.filter(row => row.kind === kind)
      assert.ok(omitted.every(row => input.some(source => source.sourceId === row.sourceId && source.reason === row.reason)))
      assert.deepEqual([input.length, input.length - omitted.length, omitted.length], counts, kind)
    }

    const replayPlan = await call('plan', {uploadId: await upload()})
    assert.equal(replayPlan.planId, plan.planId)
    assert.equal((await call('apply', apply, approval)).job.id, result.job.id)
    const auditWrites = async () => (await h.db.prepare("SELECT COUNT(*) AS n FROM beam_audit WHERE action='person.portal-import'").first()).n
    assert.equal(await auditWrites(), 2)
    await provision()
    assert.equal(await auditWrites(), 2, 'replay did not rewrite access or audit another provision')
    const ownerProvision = await h.raw('/app/import/activate-people', {cookie: owner,
      form: new URLSearchParams({...apply, source: namespace})})
    assert.equal(ownerProvision.status, 200)
    const provisionPage = await ownerProvision.text()
    assert.ok(provisionPage.includes('name="offset" value="100"'), 'the owner can continue the bounded workforce action')
    assert.deepEqual((await h.api('people', owner)).members.filter(person => !person.owner), people)
    assert.deepEqual(await h.api('history', owner), history)
    assert.equal(h.mails.length, sent, 'approval and replay sent no mail')
    assert.equal(h.edge.attempts.length, attempts, 'approval and replay made no mail calls')
    const tokenCount = await h.db.prepare("SELECT COUNT(*) AS n FROM oa_tokens WHERE kind='invite'").first()
    assert.equal(tokenCount.n, 0)
    const replayedAt = elapsed()

    // Two people, one archived course and two enrollment records, checked
    // through the owner API and the learner-facing record pages.
    const learner = people.find(person => person.email === 'northwind.001@example.com')
    const inactive = people.find(person => person.email === 'northwind.181@example.com')
    for (const [person, name, username, status, language] of [
      [learner, 'Jéssica Żółć', 'northwind.001', 'active', 'es'],
      [inactive, 'Maël D’Amico', 'northwind.181', 'inactive', 'en'],
    ]) {
      const directory = await h.api(`directory/${person.id}`, owner)
      assert.deepEqual([person.name, person.status, directory.person.username, directory.person.language], [name, status, username, language])
      const response = await h.raw(`/app/people?q=${username}%40example.com`, {cookie: owner})
      assert.equal(response.status, 200)
      assert.ok((await response.text()).includes(name))
    }
    const archived = history.find(row => row.name === 'Armazém antigo — encerrado')
    assert.deepEqual([archived.kind, archived.code, archived.category, archived.active, archived.description],
      ['portal-course', 'NW-LEGACY', 'Operations > Receiving', 'NO', 'Archived procedure awaiting records review.'])
    assert.ok(history.find(row => row.name === 'Cold-chain intake').description.length > 5000)
    const moveIn = await (await h.raw('/app/import', {cookie: owner})).text()
    for (const text of ['Armazém antigo — encerrado', 'NW-LEGACY', 'Archived procedure awaiting records review.', '&lt;reference&gt;']) assert.ok(moveIn.includes(text), text)

    const learner2 = people.find(person => person.email === 'northwind.002@example.com')
    const loggedIn = await h.signIn(learner.email), loggedIn2 = await h.signIn(learner2.email)
    const ownerRecord = await h.api(`records/${learner.id}`, owner)
    const learnerRecord = await h.api('records/me', loggedIn)
    assert.deepEqual(learnerRecord.history, ownerRecord.history)
    const completed = learnerRecord.history.find(row => row.sourceCourse === archived.id)
    assert.deepEqual([completed.sourceCourseName, completed.reportedStatus, completed.reportedEnrolledOn, completed.reportedCompletionDate, completed.completedOn, completed.score],
      [archived.name, 'completed', '2025-10-15 12:00+02:00', '2025-10-26T02:30:00+02:00', '2025-10-26', '97'])
    assert.deepEqual([learnerRecord.completions, learnerRecord.assignments], [[], []])
    const progress = (await h.api('records/me', loggedIn2)).historicalEnrollments.find(row => row.sourceCourse === archived.id)
    assert.deepEqual([progress.sourceCourseName, progress.reportedStatus, progress.reportedEnrolledOn, progress.reportedCompletionDate, progress.completedOn, progress.score],
      [archived.name, 'in_progress', '2025-08-29 13:00', '', null, '72'])
    assert.deepEqual((await h.api(`records/${learner2.id}`, owner)).historicalEnrollments, [progress])
    assert.equal((await h.raw(`/api/beam/records/${learner2.id}`, {cookie: loggedIn})).status, 404)
    for (const [person, cookie, details] of [
      [learner, loggedIn, [archived.name, completed.reportedCompletionDate, 'Score 97']],
      [learner2, loggedIn2, [archived.name, 'in_progress', progress.reportedEnrolledOn, 'Score 72']],
    ]) {
      for (const viewer of [owner, cookie]) {
        const response = await h.raw(`/app/records/${person.id}`, {cookie: viewer})
        assert.equal(response.status, 200)
        const page = await response.text()
        for (const detail of details) assert.ok(page.includes(detail), detail)
      }
    }
    const signInMail = h.mails.length
    assert.equal((await h.raw('/auth/magic-link', {body: {email: inactive.email, returnTo: '/app'}})).status, 202)
    assert.equal(h.mails.length, signInMail, 'inactive account cannot obtain a sign-in link')
    console.log('TalentLMS portal counts', JSON.stringify(expected))
    console.log('TalentLMS portal timeline (ms)', JSON.stringify({bootedAt, uploadedAt, plannedAt, stagedAt, appliedAt, replayedAt, checkedAt: elapsed(), applyRequests: requests}))
  } finally {
    await h.close()
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await talentLmsPortalImportCheck()
