import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPortability } from '@runeditrun/rer/modules/portability'
import { exportArchive, importArchive } from '@runeditrun/rer/modules/portability/files'
import policyForArchive from '../../scripts/installer/portability-policy.mjs'
import { file, harness } from './harness.mjs'
import { migrations } from './regression-archive.mjs'

export async function privacyProgramCheck(f) {
  const { api, cookies, course, h, ids, nextRevision, publish } = f
  const training = await course('Handling synthetic customer records')
  const policy = await api('author', 'source.create', {
    title: 'Customer privacy policy', licence: 'owned', licenceEvidence: 'Written by the employer.',
    reviewer: ids.reviewer, provenance: 'Employer privacy manual', file: file('privacy-v1.txt', 'Use invented examples during training.'),
  })
  const setRole = (role, jobRole) => api('owner', 'person.directory', { member: ids[role], jobRole })
  await setRole('learner', 'Support specialist')
  await setRole('assessor', 'SUPPORT SPECIALIST')
  await setRole('other', 'Inventory specialist')
  const ordinary = await f.assign(training)
  const page = async (path, role = 'owner') => {
    const response = await h.raw(path, { cookie: cookies[role] })
    assert.equal(response.status, 200)
    return response.text()
  }
  const form = async (action, fields, returnTo = '/app/automation') => {
    const result = await h.submit(action, cookies.owner, fields, returnTo)
    assert.equal(result.searchParams.get('error'), null)
    return result
  }
  const fields = { name: 'Support privacy program', jobRoles: 'Support specialist', privacyCourseRevision: training.revision, policyVersion: policy.versionId, dueDays: '7', policyReviewed: 'yes' }
  assert.match(await page('/app/automation'), /name="privacyCourseRevision"/)
  await api('manager', 'audience.save', { ...fields, jobRoles: [fields.jobRoles] }, 403)
  await form('audience.save', fields)
  const program = async () => (await api('owner', 'audiences')).audiences.find(item => item.name === fields.name)
  const draft = await program()
  assert.deepEqual([draft.privacy.course_revision_id, draft.privacy.policy_version_id], [training.revision, policy.versionId])
  const audience = draft.id
  const coveragePath = `coverage?requirement=privacy:${audience}`
  const coverage = (role = 'owner') => api(role, coveragePath)
  const staffRow = async role => (await coverage()).rows.find(row => row.learner === ids[role])
  const acknowledgments = async (role, kind = 'acknowledgment') => (await api(role, 'acknowledgments')).mine.filter(row => row.source === policy.id && row.kind === kind)
  const complete = async (role, assignment) => {
    for (const lesson of (await api(role, `assignments/${assignment}`)).lessons) await api(role, 'lesson.complete', { assignment, lesson: lesson.id })
  }
  const acknowledge = async (role, id) => {
    await page(`/app/acknowledgments/${id}/document`, role)
    await api(role, 'acknowledgment.decide', { acknowledgment: id, decision: 'sign', agree: 'yes' })
  }

  assert.deepEqual((await api('owner', 'audience.preview', { audience })).joins.map(row => row.member).sort(), [ids.learner, ids.assessor].sort())
  const preview = await form('audience.preview', { audience }, `/app/automation?audiencePreview=${audience}#audience-${audience}`)
  assert.match(await page(preview.pathname + preview.search), /2 would join/)
  assert.deepEqual((await coverage()).rows, [])
  assert.deepEqual(await acknowledgments('learner'), [])
  await form('audience.state', { audience, state: 'active' })
  const waiting = await staffRow('learner')
  assert.deepEqual([waiting.status, waiting.evidence.assignment, waiting.evidence.waitingFor], ['missing', null, ordinary])
  assert.ok((await page(`/app/${coveragePath}`)).includes(`href="/app/learn/${ordinary}">open course assignment`))
  assert.deepEqual(await acknowledgments('learner'), [])
  assert.equal((await api('learner', 'records/me')).assignments.filter(row => row.status === 'open' && row.course === training.id).length, 1)
  await complete('learner', ordinary)
  const first = (await staffRow('learner')).evidence
  const second = (await staffRow('assessor')).evidence
  assert.notEqual(first.assignment, ordinary)
  assert.equal(first.completion, null)
  assert.equal((await f.assign(training)), undefined, 'ordinary enrollment keeps the open privacy assignment')
  assert.deepEqual((await coverage()).rows.map(row => row.status), ['open', 'open'])
  assert.deepEqual((await coverage('manager')).rows.map(row => row.learner), [ids.learner])
  assert.deepEqual(await acknowledgments('other'), [])
  await api('other', `acknowledgments/${first.acknowledgment}`, undefined, 404)
  assert.equal((await h.raw(`/app/acknowledgments/${first.acknowledgment}/document`, { cookie: cookies.other })).status, 404)
  assert.ok((await page('/app/learning', 'learner')).includes(`/app/acknowledgments/${first.acknowledgment}`))
  assert.ok((await page(`/app/learn/${first.assignment}`, 'learner')).includes(`/app/acknowledgments/${first.acknowledgment}`))
  assert.ok((await page(`/app/${coveragePath}`)).includes(`/app/learn/${first.assignment}`))

  // Each half is insufficient on its own, whichever one arrives first.
  await complete('learner', first.assignment)
  await acknowledge('assessor', second.acknowledgment)
  assert.deepEqual((await coverage()).rows.map(row => row.status), ['open', 'open'])
  assert.equal((await staffRow('learner')).evidence.acknowledgmentState, 'open')
  assert.equal((await staffRow('assessor')).evidence.completion, null)
  const [signature] = (await api('owner', 'acknowledgment.request', { source: policy.id, kind: 'signature', learners: [ids.learner] })).created
  assert.notEqual(signature, first.acknowledgment)
  await page(`/app/acknowledgments/${signature}/document`, 'learner')
  await api('learner', 'acknowledgment.decide', { acknowledgment: signature, decision: 'sign', agree: 'yes', signature: 'learner' })
  assert.equal((await staffRow('learner')).status, 'open')
  await acknowledge('learner', first.acknowledgment)
  const originalCompletionId = (await staffRow('learner')).evidence.completion
  const originalCompletion = (await api('learner', 'records/me')).completions.find(row => row.id === originalCompletionId)
  assert.equal(originalCompletion.revision, training.revision)
  const originalEvidence = await page(`/app/acknowledgments/${first.acknowledgment}/evidence`, 'learner')
  assert.equal((await staffRow('learner')).status, 'current')

  const revision = await nextRevision(training)
  await publish(revision, { reassignment: 'open' })
  assert.equal((await api('assessor', `assignments/${second.assignment}`)).assignment.revision, training.revision)
  await complete('assessor', second.assignment)
  assert.equal((await coverage()).summary.current, 2)
  const version = await api('author', 'source.version', { source: policy.id, provenance: 'Reviewed employer privacy manual update', file: file('privacy-v2.txt', 'Keep invented examples in the training workspace.') })
  assert.equal((await coverage()).summary.current, 2)
  assert.deepEqual((await acknowledgments('learner')).map(row => row.sourceVersion), [policy.versionId])
  assert.ok((await acknowledgments('learner', 'signature')).some(row => row.sourceVersion === version.id && row.previous === signature))
  assert.ok((await page('/app/automation')).includes(`/app/files/source/${version.id}`))

  const renewal = { audience, edition: draft.privacy.id, privacyCourseRevision: revision, policyVersion: version.id, dueDays: '10' }
  await api('owner', 'audience.privacy.renew', renewal, 400)
  await form('audience.privacy.renew', { ...renewal, policyReviewed: 'yes' })
  await api('owner', 'audience.privacy.renew', { ...renewal, policyReviewed: true }, 409)
  await api('owner', 'audience.sync', { audience })
  const reopened = await staffRow('learner')
  assert.deepEqual([reopened.status, reopened.requirements[0].revision, reopened.evidence.revision, reopened.evidence.policyVersion, reopened.evidence.completion, reopened.evidence.acknowledgmentState], ['open', 2, revision, version.id, null, 'open'])
  assert.notEqual(reopened.evidence.assignment, first.assignment)
  const newAssignment = (await api('learner', `assignments/${reopened.evidence.assignment}`)).assignment
  const reviewedAt = (await program()).privacy.reviewed_at
  assert.equal(newAssignment.dueDate, new Date(reviewedAt + 10 * 86_400_000).toISOString().slice(0, 10))
  assert.equal((await api('learner', 'records/me')).assignments.filter(row => row.course === training.id && row.status === 'open').length, 1)
  assert.equal((await acknowledgments('learner')).find(row => row.sourceVersion === version.id).previous, first.acknowledgment)
  await complete('learner', reopened.evidence.assignment)
  assert.equal((await staffRow('learner')).status, 'open')
  await acknowledge('learner', reopened.evidence.acknowledgment)
  assert.equal((await staffRow('learner')).status, 'current')
  const history = (await api('learner', 'records/me')).completions.filter(row => row.course === training.id)
  assert.deepEqual(history.find(row => row.id === originalCompletion.id), originalCompletion)
  assert.deepEqual(history.map(row => row.revision).sort(), [training.revision, training.revision, revision].sort())
  assert.equal(await page(`/app/acknowledgments/${first.acknowledgment}/evidence`, 'learner'), originalEvidence)

  // Changing roles closes only current program work and keeps decided evidence.
  const departing = (await staffRow('assessor')).evidence
  await setRole('assessor', 'Inventory specialist')
  assert.equal(await staffRow('assessor'), undefined)
  assert.equal((await api('assessor', `assignments/${departing.assignment}`)).assignment.status, 'cancelled')
  assert.deepEqual((await acknowledgments('assessor')).map(row => row.id), [second.acknowledgment])
  await api('assessor', 'acknowledgment.decide', { acknowledgment: departing.acknowledgment, decision: 'decline', reason: 'Previously assigned.' }, 404)
  await setRole('other', 'Support specialist')
  const joining = (await staffRow('other')).evidence
  assert.deepEqual([joining.revision, joining.policyVersion, joining.acknowledgmentState], [revision, version.id, 'open'])
  await api('other', 'acknowledgment.decide', { acknowledgment: joining.acknowledgment, decision: 'decline', reason: 'I need more guidance.' })
  assert.equal((await staffRow('other')).status, 'open')

  // The policy can change even when the owner keeps the same course revision.
  const newest = await api('author', 'source.version', { source: policy.id, provenance: 'Clarified training access', file: file('privacy-v3.txt', 'Use the separate workspace for invented examples.') })
  await form('audience.privacy.renew', { ...renewal, edition: (await program()).privacy.id, policyVersion: newest.id, policyReviewed: 'yes' })
  const again = await staffRow('learner')
  assert.deepEqual([again.status, again.evidence.revision, again.evidence.policyVersion, again.evidence.completion], ['open', revision, newest.id, null])
  assert.notEqual(again.evidence.assignment, reopened.evidence.assignment)
  assert.equal((await api('other', `acknowledgments/${joining.acknowledgment}`)).state, 'declined')

  const archiveDirectory = await mkdtemp(join(tmpdir(), 'beam-privacy-'))
  const archive = join(archiveDirectory, 'privacy.rer')
  const target = await harness()
  try {
    const original = JSON.parse(await page('/app/data-export.json')).records
    await exportArchive(await createPortability({ db: h.db, buckets: { files: h.files }, policy: policyForArchive }), archive)
    await importArchive(await createPortability({ db: target.db, buckets: { files: target.files }, policy: policyForArchive, migrations }), archive)
    assert.equal((await target.raw('/auth/bootstrap', { body: { token: target.vars.SETUP_TOKEN, displayName: 'Owner' } })).status, 303)
    const restoredOwner = await target.signIn('owner@example.test')
    await target.raw('/setup', { cookie: restoredOwner, form: new URLSearchParams({ confirm: 'yes' }) })
    const restored = (await (await target.raw('/app/data-export.json', { cookie: restoredOwner })).json()).records
    for (const table of ['beam_privacy_editions', 'beam_audiences', 'beam_audience_members', 'beam_assignments', 'beam_acknowledgments', 'beam_privacy_acknowledgments', 'beam_completions']) {
      const byId = (a, b) => a.id.localeCompare(b.id)
      assert.deepEqual(restored[table].rows.sort(byId), original[table].rows.sort(byId), `${table} keeps all exported fields and rows after archive restore`)
    }
    assert.deepEqual((await target.api(coveragePath, restoredOwner)).rows, (await coverage()).rows)
  } finally {
    await target.close()
    await rm(archiveDirectory, { recursive: true, force: true })
  }
}
