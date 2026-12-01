import assert from 'node:assert/strict'
import { file } from './harness.mjs'
import { portalPracticalFlow } from './portal-practical-flow.mjs'
import { portalPracticalBrowser } from './portal-practical-browser.mjs'
import { portalWrittenFlow } from './portal-written-flow.mjs'
import { portalReportFlow } from './portal-report-flow.mjs'
import { portalReportBrowser } from './portal-report-browser.mjs'
import { portalTimingFlow } from './portal-timing-flow.mjs'
import { portalTimingBrowser } from './portal-timing-browser.mjs'
import { portalMediaFlow } from './portal-media-flow.mjs'
import { portalMediaBrowser } from './portal-media-browser.mjs'
import { portalBrowser } from './native-portal-browser.mjs'

export const portalNotice = {
  operatorName: 'Synthetic training operator', purpose: 'Customer and partner training',
  collectedData: 'Verified identity, lesson progress, assessment attempts and earned evidence.',
  reportingRecipients: 'Only this portal administrator and the human owner.',
  providers: 'The installation hosting and authentication services. Optional messaging needs separate consent.',
  retentionAndHolds: 'Withdrawal restricts records; erasure follows the separately justified OPS-003 policy and holds. No legal retention is claimed.',
  certificateEffects: 'Withdrawal preserves earned evidence and revokes optional public verification links. Downloaded copies cannot be recalled.',
  withdrawal: 'Use your authenticated portal consent control, including after admission is closed. Other portals are unchanged; renewed consent never restores administrator grants.',
}

// Public HTTP proof of preparation boundaries and native text lesson progress.
export async function enterprisePortalsCheck(f) {
  const { api, h, cookies, ids, course } = f
  const theme = { primary: '#19334d', accent: '#235238', signinHeading: 'Training', signinText: 'Welcome', senderName: 'Training' }
  await api('owner', 'theme.save', theme)
  const create = (kind, status = 200) => api('owner', 'portal.create', { kind, name: `${kind} training`, consentText: `Explicit ${kind} training consent`, confirm: true }, status)
  await api('manager', 'portal.create', { kind: 'customer', name: 'Forbidden', consentText: 'No', confirm: true }, 403)
  await api('owner', 'portal.create', { kind: 'customer', name: 'Unconfirmed', consentText: 'No' }, 400)
  const employee = await create('employee'), customer = await create('customer'), partner = await create('partner')
  assert.equal((await api('owner', 'portals')).portals.length, 3)
  await api('manager', 'portals', undefined, 403)
  await create('employee', 409)
  for (const p of [employee, customer]) await api('owner', 'portal.notice', { portal: p.id, version: 0, ...portalNotice })
  await api('manager', 'portal.notice', { portal: customer.id, version: 1, ...portalNotice }, 403)
  await api('owner', 'portal.notice', { portal: customer.id, version: 0, ...portalNotice }, 409)
  await api('owner', 'portal.notice', { portal: customer.id, version: 1, ...portalNotice, retentionAndHolds: '' }, 400)
  const c = await course('Explicitly shared induction')
  for (const p of [employee, customer, partner]) await api('owner', 'portal.share', { portal: p.id, revision: c.revision, confirm: true })
  const unpublished = await api('author', 'course.create', { title: 'Private draft', reviewer: ids.reviewer })
  await api('owner', 'portal.share', { portal: customer.id, revision: unpublished.id, confirm: true }, 409)
  await api('owner', 'portal.share', { portal: customer.id, revision: c.revision }, 400)
  const invite = (p, email, name) => api('owner', 'portal.invite', { portal: p.id, email, name, sendInvitation: true })
  const imported = await api('owner', 'people.import', { file: file('portal-roster.csv', 'Employee ID,Name,Email\r\nsynthetic-beam-4,Unlinked employee,synthetic-beam-4@example.test\r\n', 'text/csv') })
  assert.equal(imported.created.length, 1)
  const sent = h.mails.length
  const refused = await api('owner', 'portal.invite', { portal: customer.id, email: 'synthetic-beam-4@example.test', name: 'Unlinked employee', sendInvitation: true }, 409)
  assert.equal(refused.error, 'employee_identity_link_required')
  assert.equal(h.mails.length, sent)
  await api('owner', 'portal.invite', { portal: customer.id, email: 'learner@example.test', name: 'Employee collision', sendInvitation: true }, 409)
  assert.equal((await api('learner', 'me')).id, ids.learner)
  const external = await invite(customer, 'synthetic-beam-1@example.test', 'Customer learner')
  const externalCookie = await h.signIn('synthetic-beam-1@example.test', { requested: true })
  const other = await invite(partner, 'synthetic-beam-2@example.test', 'Partner learner')
  const partnerCookie = await h.signIn('synthetic-beam-2@example.test', { requested: true })
  const separate = await invite(partner, 'synthetic-beam-1@example.test', 'Partner identity')
  assert.notEqual(external.id, separate.id)
  const call = async (p, door, cookie, body, status = 200) => {
    const response = await h.raw(`/api/beam/portal/${p.id}/${door}`, { cookie, body })
    const text = await response.text()
    assert.equal(response.status, status, `${door}: ${response.status} ${text.slice(0, 180)}`)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return JSON.parse(text)
  }
  assert.equal(external.state, 'claim_required')
  await call(customer, 'consent', externalCookie, undefined, 404)
  await call(customer, 'catalog', externalCookie, undefined, 404)
  await call(customer, 'claim', partnerCookie, { identity: external.id }, 404)
  await call(partner, 'claim', externalCookie, { identity: external.id }, 404)
  await call(customer, 'claim', cookies.owner, { identity: external.id }, 404)
  const invitation = await h.raw(`/api/beam/portal/${customer.id}/claim?identity=${external.id}`, { cookie: externalCookie })
  assert.equal(invitation.status, 200)
  assert.equal((await invitation.json()).state, 'claim_required')
  await call(customer, 'consent', externalCookie, undefined, 404)
  await call(customer, 'claim', externalCookie, { identity: external.id })
  await call(customer, 'claim', externalCookie, { identity: external.id })
  await call(partner, 'claim', partnerCookie, { identity: other.id })
  await call(partner, 'claim', externalCookie, { identity: separate.id })
  // Account changes preserve the stable binding; a reused delivery address is another identity.
  const changed = await h.raw('/auth/email', { cookie: externalCookie, body: { email: 'synthetic-beam-5@example.test' } })
  assert.equal(changed.status, 200)
  const reused = await invite(customer, 'synthetic-beam-1@example.test', 'Reused address')
  const reusedCookie = await h.signIn('synthetic-beam-1@example.test', { requested: true })
  assert.notEqual(reused.id, external.id)
  await call(customer, 'claim', reusedCookie, { identity: external.id }, 404)
  await call(customer, 'consent', reusedCookie, undefined, 404)
  await call(customer, 'claim', externalCookie, { identity: reused.id }, 404)
  const collision = await invite(customer, 'synthetic-beam-6@example.test', 'Later employee')
  const collisionCookie = await h.signIn('synthetic-beam-6@example.test', { requested: true })
  await api('owner', 'people.import', { file: file('portal-collision.csv', 'Employee ID,Name,Email\r\nsynthetic-beam-6,Later employee,synthetic-beam-6@example.test\r\n', 'text/csv') })
  await call(customer, 'claim', collisionCookie, { identity: collision.id }, 409)
  await call(customer, 'consent', collisionCookie, undefined, 404)
  await call(customer, 'catalog', externalCookie, undefined, 403)
  const consent = await call(customer, 'consent', externalCookie)
  assert.equal(consent.accepted, false)
  assert.deepEqual(consent.notice, portalNotice)
  assert.equal(consent.noticeVersion, 1)
  assert.equal(consent.consentText, 'Explicit customer training consent')
  await call(customer, 'consent', externalCookie, { accept: false }, 400)
  await call(customer, 'consent', cookies.owner, { accept: true, noticeVersion: 1 }, 404)
  await call(customer, 'consent', externalCookie, { accept: true, noticeVersion: 2 }, 409)
  const accepted = await call(customer, 'consent', externalCookie, { accept: true, noticeVersion: 1 })
  const account = await (await h.raw('/auth/session', { cookie: externalCookie })).json()
  assert.deepEqual([accepted.decision.identity, accepted.decision.account, accepted.decision.noticeVersion, accepted.decision.action], [external.id, account.operator.id, 1, 'accept'])
  assert.equal(typeof accepted.decision.at, 'number')
  await call(partner, 'catalog', externalCookie, undefined, 403)
  await call(partner, 'consent', partnerCookie, { accept: true, noticeVersion: 1 }, 409)
  await api('owner', 'portal.notice', { portal: partner.id, version: 0, ...portalNotice })
  await call(partner, 'consent', partnerCookie, { accept: true, noticeVersion: 1 })
  await call(customer, 'catalog', partnerCookie, undefined, 404)
  const catalog = await call(customer, 'catalog', externalCookie)
  assert.deepEqual(catalog.courses.map(row => row.revision), [c.revision])
  assert.equal(catalog.state, 'preparation')
  assert.equal(catalog.theme.primary, theme.primary)
  assert.ok(!JSON.stringify(catalog).includes('source_version_ids'))
  await api('owner', 'theme.save', { ...theme, primary: '#442233' })
  assert.equal((await call(customer, 'catalog', externalCookie)).theme.primary, theme.primary)
  await api('manager', 'portal.theme', { portal: customer.id, ...theme }, 403)
  await api('owner', 'portal.theme', { portal: customer.id, ...theme, primary: '#eeeeee' }, 400)
  await api('owner', 'portal.theme', { portal: customer.id, ...theme, primary: '#442233' })
  assert.equal((await call(customer, 'catalog', externalCookie)).theme.primary, '#442233')
  assert.equal((await call(partner, 'catalog', partnerCookie)).theme.primary, theme.primary)
  for (const door of ['roster', 'report']) await call(customer, door, externalCookie, undefined, 403)
  await call(customer, 'enroll', externalCookie, { identity: external.id, revision: c.revision }, 403)
  await api('owner', 'portal.admin', { portal: customer.id, identity: other.id }, 404)
  await api('owner', 'portal.admin', { portal: partner.id, identity: separate.id }, 404)
  await api('owner', 'portal.admin', { portal: customer.id, identity: external.id })
  const roster = await call(customer, 'roster', externalCookie)
  assert.deepEqual(roster.identities.map(row => row.id), [external.id])
  assert.ok(!JSON.stringify(roster).includes('operator_id'))
  const enrolled = await call(customer, 'enroll', externalCookie, { identity: external.id, revision: c.revision })
  assert.deepEqual(await call(customer, 'enroll', externalCookie, { identity: external.id, revision: c.revision }), enrolled)
  assert.deepEqual(await call(customer, 'enroll', cookies.owner, { identity: external.id, revision: c.revision }), enrolled)
  await call(customer, 'enroll', externalCookie, { identity: other.id, revision: c.revision }, 404)
  // A shared catalog does not confer access to somebody else's enrollment or source files.
  const study = (cookie, body, status = 200, p = customer, enrollment = enrolled.id, door = 'learning') =>
    call(p, `${door}?enrollment=${enrollment}`, cookie, body, status)
  assert.deepEqual((await call(customer, 'catalog', externalCookie)).enrollments, [{ id: enrolled.id, revision: c.revision }])
  const unread = await study(externalCookie)
  assert.equal(unread.revision.id, c.revision)
  assert.deepEqual(unread.lessons.map(row => [row.title, row.body, row.available, row.completedAt]), [['Procedure', 'Perform the owned procedure.', true, null]])
  assert.equal(unread.resumeLesson, unread.lessons[0].id)
  assert.equal(unread.lessonsRead, 0)
  assert.equal(unread.completion, null)
  await study(partnerCookie, undefined, 404)
  await study(partnerCookie, undefined, 404, partner)
  await study(cookies.owner, { enrollment: enrolled.id, lesson: unread.lessons[0].id }, 404)
  await call(customer, 'learning', externalCookie, undefined, 400)
  await call(customer, 'claim', reusedCookie, { identity: reused.id })
  await call(customer, 'consent', reusedCookie, { accept: true, noticeVersion: 1 })
  await study(reusedCookie, undefined, 404)
  await study(reusedCookie, { enrollment: enrolled.id, lesson: unread.lessons[0].id }, 404)
  await study(reusedCookie, undefined, 404, customer, enrolled.id, 'progress.json')
  await api('owner', 'portal.revoke', { portal: customer.id, identity: reused.id })
  // A learner needs no administrator grant to record their own progress.
  await api('owner', 'portal.admin', { portal: customer.id, identity: external.id, revoke: true })
  const read = await study(externalCookie, { enrollment: enrolled.id, lesson: unread.lessons[0].id })
  assert.equal(read.lessonsRead, 1)
  assert.equal(read.resumeLesson, null)
  assert.equal(typeof read.lessons[0].completedAt, 'number')
  assert.equal(read.completion, null)
  assert.deepEqual(await study(externalCookie, { enrollment: enrolled.id, lesson: unread.lessons[0].id }), read, 'repeat reads preserve the original evidence time')
  const download = await h.raw(`/api/beam/portal/${customer.id}/progress.json?enrollment=${enrolled.id}`, { cookie: externalCookie })
  assert.equal(download.status, 200)
  assert.match(download.headers.get('content-disposition'), /^attachment;/)
  const receipt = await download.json()
  assert.deepEqual(receipt.lessons, [{ id: unread.lessons[0].id, title: 'Procedure', completedAt: read.lessons[0].completedAt }])
  assert.equal(receipt.revision.id, c.revision)
  assert.equal(receipt.completion, null)
  await study(externalCookie, { enrollment: enrolled.id, lesson: unread.lessons[0].id }, 405, customer, enrolled.id, 'progress.json')
  const head = await h.raw(`/api/beam/portal/${customer.id}/learning?enrollment=${enrolled.id}`, { cookie: externalCookie, method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  for (const door of ['learning', 'progress.json']) {
    const path = `/api/beam/portal/${customer.id}/${door}?enrollment=${enrolled.id}`
    assert.equal((await h.raw(path)).status, 401)
    assert.equal((await h.fetch(path, { headers: { cookie: externalCookie, authorization: 'Bearer synthetic-beam-7' } })).status, 403)
  }
  await api('owner', 'course.retire', { course: c.id, reason: 'Pause external delivery for review.' })
  await study(externalCookie, undefined, 404)
  await study(externalCookie, { enrollment: enrolled.id, lesson: unread.lessons[0].id }, 404)
  await study(externalCookie, undefined, 404, customer, enrolled.id, 'progress.json')
  await api('owner', 'course.reinstate', { course: c.id })
  assert.deepEqual(await study(externalCookie), read)

  const privateCourse = await course('Private employee course')
  const privateLesson = (await api('reviewer', `revisions/${privateCourse.revision}`)).lessons[0].id
  await study(externalCookie, { enrollment: enrolled.id, lesson: privateLesson }, 404)
  // Publishing and sharing a later revision never replaces the old enrollment or its progress.
  const draft = await api('author', `courses/${c.id}`)
  let edited = await api('author', 'course.lesson', { course: c.id, draftVersion: draft.draftVersion, title: 'Additional material', body: 'New revision text.', sources: [] })
  edited = await api('author', 'course.block', { course: c.id, draftVersion: edited.draftVersion, lesson: edited.draft.lessons[1].id, content: { kind: 'link', text: 'External resource', url: 'https://example.test/material' } })
  const freshRevision = (await api('author', 'course.submit', { course: c.id, draftVersion: edited.draftVersion })).id
  await f.publish(freshRevision)
  await api('owner', 'portal.share', { portal: customer.id, revision: freshRevision, confirm: true })
  assert.deepEqual(await study(externalCookie), read)
  const freshEnrollment = await call(customer, 'enroll', cookies.owner, { identity: external.id, revision: freshRevision })
  const freshStudy = await study(externalCookie, undefined, 200, customer, freshEnrollment.id)
  assert.equal(freshStudy.revision.id, freshRevision)
  assert.equal(freshStudy.lessonsRead, 0)
  assert.equal(freshStudy.lessons.length, 2)
  assert.ok(freshStudy.lessons.every(row => row.completedAt === null))
  const unavailable = freshStudy.lessons.find(row => row.title === 'Additional material')
  assert.deepEqual([unavailable.body, unavailable.available], [null, false])
  await study(externalCookie, { enrollment: freshEnrollment.id, lesson: unavailable.id }, 409, customer, freshEnrollment.id)
  await study(externalCookie, { enrollment: enrolled.id, lesson: freshStudy.lessons[0].id }, 404)
  assert.equal((await study(externalCookie)).lessonsRead, 1)
  await api('owner', 'portal.share', { portal: customer.id, revision: freshRevision, confirm: true, revoke: true })
  await study(externalCookie, undefined, 404, customer, freshEnrollment.id)
  await api('owner', 'portal.admin', { portal: customer.id, identity: external.id })
  assert.deepEqual((await call(customer, 'report', externalCookie)).enrollments.map(row => [row.id, row.revision, row.lessonsRead, row.totalLessons]), [[enrolled.id, c.revision, 1, 1]])

  assert.deepEqual((await call(customer, 'report', externalCookie)).enrollments.map(row => row.identity), [external.id])
  const csv = await h.raw(`/api/beam/portal/${customer.id}/report.csv`, { cookie: externalCookie })
  assert.equal(csv.status, 200)
  assert.ok((await csv.text()).includes(external.id))
  assert.equal((await h.raw(`/api/beam/portal/${customer.id}/report.csv`, { cookie: partnerCookie })).status, 404)
  await call(partner, 'roster', externalCookie, undefined, 403)
  // An external account gains no employee member or authority, even after a portal grant.
  for (const path of ['/app', '/app/people', '/app/people.xlsx', '/app/learning', '/app/reports.csv', '/app/reports.xlsx', '/app/audit.csv', `/app/certificates/${enrolled.id}.pdf`, `/app/files/source/${c.revision}`,
    '/api/beam/me', '/api/beam/people', '/api/beam/directory', '/api/beam/report', '/api/beam/sources', '/api/beam/courses', `/api/beam/revisions/${c.revision}`, `/api/beam/assignments/${enrolled.id}`, '/api/beam/records/me', '/api/beam/units', '/api/beam/roles', '/api/beam/audit', '/api/beam/data-export']) {
    const response = await h.raw(path, { cookie: externalCookie })
    assert.ok([403, 404].includes(response.status), `${path}: ${response.status}`)
    assert.ok(!(await response.text()).includes('Perform the owned procedure.'))
  }
  await h.api('portal.admin', externalCookie, { portal: partner.id, identity: other.id }, 403)
  for (const door of [`catalog/${c.revision}`, 'download', 'admin']) {
    const response = await h.raw(`/api/beam/portal/${customer.id}/${door}`, { cookie: externalCookie })
    assert.equal(response.status, 404)
  }
  assert.equal((await h.fetch(`/api/beam/portal/${customer.id}/enroll`, { method: 'POST', headers: { cookie: externalCookie, 'content-type': 'application/json' }, body: '{}' })).status, 403)
  assert.equal((await h.fetch(`/api/beam/portal/${customer.id}/catalog`, { headers: { authorization: 'Bearer synthetic-beam-3' } })).status, 403)
  assert.equal((await h.raw(`/api/beam/portal/${customer.id}/catalog`)).status, 401)
  const viewed = await h.raw('/api/beam/view.start', { cookie: cookies.owner, body: { learner: ids.learner } })
  assert.equal(viewed.status, 200)
  const viewingCookie = `${cookies.owner}; beam_view=${(await viewed.json()).id}`
  await call(customer, 'catalog', viewingCookie, undefined, 403)
  await call(customer, 'enroll', viewingCookie, { identity: external.id, revision: c.revision }, 403)
  await study(viewingCookie, undefined, 403)
  await study(viewingCookie, undefined, 403, customer, enrolled.id, 'progress.json')
  const exported = await (await h.raw('/app/data-export.json', { cookie: cookies.owner })).json()
  assert.ok(exported.records.beam_portal_enrollments.rows.some(row => row.id === enrolled.id))
  assert.ok(exported.records.beam_portal_identities.rows.every(row => !('operator_id' in row)))
  assert.equal(exported.records.beam_portal_administrators, undefined)
  await call(partner, 'consent', externalCookie, { accept: true, noticeVersion: 1 })
  const independentEnrollment = await call(partner, 'enroll', cookies.owner, { identity: separate.id, revision: c.revision })
  const independentStudy = await study(externalCookie, undefined, 200, partner, independentEnrollment.id)
  assert.deepEqual([independentStudy.revision.id, independentStudy.lessonsRead, independentStudy.lessons[0].completedAt], [c.revision, 0, null])
  await study(externalCookie, undefined, 404, partner)
  await call(customer, 'consent', externalCookie, { withdraw: true })
  assert.deepEqual(await study(externalCookie, undefined, 200, partner, independentEnrollment.id), independentStudy)
  await call(customer, 'catalog', externalCookie, undefined, 403)
  await study(externalCookie, undefined, 403)
  await study(externalCookie, { enrollment: enrolled.id, lesson: unread.lessons[0].id }, 403)
  await study(externalCookie, undefined, 403, customer, enrolled.id, 'progress.json')
  assert.deepEqual((await call(customer, 'roster', cookies.owner)).identities, [])
  assert.deepEqual((await call(customer, 'report', cookies.owner)).enrollments, [])
  await call(customer, 'consent', externalCookie, { accept: true, noticeVersion: 1 })
  assert.equal((await call(partner, 'consent', externalCookie)).accepted, true)
  assert.deepEqual(await study(externalCookie), read, 'renewed consent resumes only this identity and its original revision')
  assert.deepEqual((await call(customer, 'report', cookies.owner)).enrollments.map(row => row.id), [enrolled.id])
  await call(customer, 'roster', externalCookie, undefined, 403)
  await api('owner', 'portal.admin', { portal: customer.id, identity: external.id })
  await api('owner', 'portal.admin', { portal: customer.id, identity: external.id, revoke: true })
  await call(customer, 'roster', externalCookie, undefined, 403)
  // A grant racing withdrawal cannot survive renewed consent.
  await api('owner', 'portal.admin', { portal: customer.id, identity: external.id })
  const raced = await Promise.all([
    h.raw(`/api/beam/portal/${customer.id}/consent`, { cookie: externalCookie, body: { withdraw: true } }),
    h.raw('/api/beam/portal.admin', { cookie: cookies.owner, body: { portal: customer.id, identity: external.id } }),
  ])
  assert.equal(raced[0].status, 200)
  assert.ok([200, 404].includes(raced[1].status))
  await Promise.all(raced.map(response => response.arrayBuffer()))
  await call(customer, 'consent', externalCookie, { accept: true, noticeVersion: 1 })
  await call(customer, 'roster', externalCookie, undefined, 403)
  // A revised disclosure closes prior consent and requires this exact version.
  await api('owner', 'portal.admin', { portal: customer.id, identity: external.id })
  await api('owner', 'portal.notice', { portal: customer.id, version: 1, ...portalNotice, purpose: 'Updated customer training' })
  await call(customer, 'catalog', externalCookie, undefined, 403)
  await study(externalCookie, undefined, 403)
  await study(externalCookie, undefined, 403, customer, enrolled.id, 'progress.json')
  await call(customer, 'consent', externalCookie, { accept: true, noticeVersion: 1 }, 409)
  await call(customer, 'consent', externalCookie, { accept: true, noticeVersion: 2 })
  assert.deepEqual(await study(externalCookie), read)
  await call(customer, 'roster', externalCookie, undefined, 403)
  assert.equal((await call(partner, 'consent', externalCookie)).noticeVersion, 1)
  await api('owner', 'portal.share', { portal: customer.id, revision: c.revision, confirm: true, revoke: true })
  assert.deepEqual((await call(customer, 'catalog', externalCookie)).courses, [])
  await study(externalCookie, undefined, 404)
  await study(externalCookie, { enrollment: enrolled.id, lesson: unread.lessons[0].id }, 404)
  await study(externalCookie, undefined, 404, customer, enrolled.id, 'progress.json')
  await call(customer, 'enroll', cookies.owner, { identity: external.id, revision: c.revision }, 404)
  assert.deepEqual((await call(customer, 'report', cookies.owner)).enrollments, [])
  await api('owner', 'portal.revoke', { portal: customer.id, identity: external.id })
  await call(customer, 'catalog', externalCookie, undefined, 404)
  assert.equal((await call(customer, 'consent', externalCookie)).accessClosed, true)
  await call(customer, 'consent', externalCookie, { withdraw: true })
  assert.equal((await call(customer, 'consent', externalCookie)).accepted, false)
  await call(customer, 'consent', externalCookie, { accept: true, noticeVersion: 2 }, 404)
  assert.equal((await api('learner', 'me')).id, ids.learner)
  const records = (await (await h.raw('/app/data-export.json', { cookie: cookies.owner })).json()).records
  assert.deepEqual(records.beam_portal_lesson_progress.rows, [{ enrollment_id: enrolled.id, lesson_revision_id: unread.lessons[0].id, completed_at: read.lessons[0].completedAt }])
  assert.ok(!records.beam_completions.rows.some(row => row.assignment_id === enrolled.id))
  const events = records.beam_portal_consent_events.rows
  assert.ok(events.some(row => row.identity_id === external.id && row.notice_version === 2 && row.action === 'accept'))
  assert.ok(events.some(row => row.identity_id === external.id && row.action === 'withdraw'))
  assert.ok(events.every(row => !('operator_id' in row)))
  const audit = await api('owner', 'audit')
  assert.deepEqual(audit.events.filter(row => row.action === 'portal.lesson.read').map(row => [row.actor, row.subject, row.detail.identity, row.detail.enrollment, row.detail.revision, row.detail.lesson, row.detail.outcome]), [[account.operator.id, customer.id, external.id, enrolled.id, c.revision, unread.lessons[0].id, 'recorded']])
  assert.ok(audit.events.some(row => row.action === 'portal.identity.bind' && row.detail.identity === external.id && row.detail.outcome === 'bound'))
  assert.ok(audit.events.some(row => row.action === 'portal.identity.collision' && row.detail.identity === collision.id && row.detail.outcome === 'refused'))
  assert.ok(audit.events.some(row => row.action === 'portal.consent.withdraw' && row.detail.identity === external.id))
  assert.ok(!(await api('owner', 'people')).members.some(row => row.name === 'Customer learner'))
  if (process.argv.includes('--browser')) await (await import('./portal-browser.mjs')).portalEntryBrowserCheck(f)
  const assessed = await portalAssessmentCheck(f)
  await portalBrowser(f, partner, assessed.revision, portalNotice, customer, assessed.id)
  const media = await portalMediaFlow(f, partner, customer)
  await portalMediaBrowser(f, media)
  const timed = await portalTimingFlow(f, partner, customer)
  await portalTimingBrowser(f, timed)
  await portalWrittenFlow(f, partner, customer)
  const practical = await portalPracticalFlow(f)
  await portalPracticalBrowser(f, practical)
  const reporting = await portalReportFlow(f)
  await portalReportBrowser(f, reporting)
  await portalAttendanceCheck(f, customer, partner)
}

async function portalAttendanceCheck(f, customer, partner) {
  const { api, h, cookies, ids } = f
  const call = (p, door, cookie, body, status = 200) => h.api(`portal/${p.id}/${door}`, cookie, body, status)
  const admit = async (p, email, name) => {
    const identity = await api('owner', 'portal.invite', { portal: p.id, email, name, sendInvitation: true })
    const cookie = await h.signIn(email, { requested: true })
    await call(p, 'claim', cookie, { identity: identity.id })
    await call(p, 'consent', cookie, { accept: true, noticeVersion: (await call(p, 'consent', cookie)).noticeVersion })
    return { id: identity.id, cookie }
  }
  const learner = await admit(customer, 'synthetic-beam-110@example.test', 'Classroom attendee')
  const admin = await admit(customer, 'synthetic-beam-111@example.test', 'Classroom administrator')
  const foreign = await admit(partner, 'synthetic-beam-112@example.test', 'Partner classroom attendee')
  for (const [p, identity] of [[customer, admin], [partner, foreign]]) await api('owner', 'portal.admin', { portal: p.id, identity: identity.id })

  const course = await api('author', 'course.create', { title: 'Classroom induction', reviewer: ids.reviewer })
  let draftVersion = course.draftVersion
  for (const [action, fields] of [
    ['course.lesson', { title: 'Site induction', body: 'Review the site procedure.', sources: [] }],
    ['course.question', { kind: 'blank', prompt: 'Enter the training area.', answers: 'workshop', ignoreCase: true }],
    ['course.assessment', { passPercent: 100, maxAttempts: 2, feedback: 'attempt' }],
    ['course.attendance', { attendancePercent: 80 }],
  ]) draftVersion = (await api('author', action, { course: course.id, draftVersion, ...fields })).draftVersion
  const revision = (await api('author', 'course.submit', { course: course.id, draftVersion })).id
  await f.publish(revision)
  await api('owner', 'portal.share', { portal: customer.id, revision, confirm: true })
  const schedule = { operation: 'schedule', revision, title: 'Customer workshop', date: '2030-01-16', time: '10:00', timezone: 'UTC', minutes: 60, location: 'North classroom' }
  await call(partner, 'sessions', cookies.owner, schedule, 404)
  await call(customer, 'sessions', admin.cookie, schedule, 403)
  await api('owner', 'portal.share', { portal: partner.id, revision, confirm: true })
  const { session: partnerSession } = await call(partner, 'sessions', cookies.owner, { ...schedule, title: 'Partner workshop' })
  const { id: enrollment } = await call(customer, 'enroll', cookies.owner, { identity: learner.id, revision })
  const { id: foreignEnrollment } = await call(partner, 'enroll', cookies.owner, { identity: foreign.id, revision })
  const query = `?enrollment=${enrollment}`, base = `/app/portal/${customer.id}`
  const learning = await call(customer, `learning${query}`, learner.cookie)
  await call(customer, 'learning', learner.cookie, { enrollment, lesson: learning.lessons[0].id })
  const assessment = await call(customer, `assessment${query}`, learner.cookie)
  assert.equal((await call(customer, 'assessment', learner.cookie, { enrollment, number: 1, [`q_${assessment.questions[0].id}_0`]: 'workshop' })).passed, true)
  const report = (p = customer, cookie = admin.cookie) => call(p, 'report', cookie)
  const outstanding = async () => {
    const row = (await report()).enrollments.find(row => row.id === enrollment)
    assert.deepEqual([row.assessmentPassed, row.status, row.completion], [1, 'in_progress', null])
    assert.equal((await call(customer, `completion${query}`, learner.cookie)).qualified, false)
    await call(customer, 'completion', learner.cookie, { enrollment }, 409)
    return row
  }
  await outstanding()
  const completionPage = `/portal/${customer.id}/completion${query}`
  const pending = await h.raw(completionPage, { cookie: learner.cookie })
  assert.equal(pending.status, 200)
  assert.match(await pending.text(), /Attend at least 80% of one classroom session/)

  const { chromium } = await import(process.env.BEAM_PLAYWRIGHT_MODULE || '@playwright/test')
  const browser = await chromium.launch({ ...(process.env.BEAM_BROWSER_EXECUTABLE ? { executablePath: process.env.BEAM_BROWSER_EXECUTABLE } : {}),
    headless: true, args: ['--use-mock-keychain', '--password-store=basic', '--ignore-certificate-errors'] })
  try {
    const pageFor = async cookie => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, ignoreHTTPSErrors: true })
      await context.addCookies(cookie.split('; ').map(pair => ({ name: pair.slice(0, pair.indexOf('=')), value: pair.slice(pair.indexOf('=') + 1), url: h.origin })))
      return context.newPage()
    }
    const ownerPage = await pageFor(cookies.owner), learnerPage = await pageFor(learner.cookie), adminPage = await pageFor(admin.cookie)
    const submit = async (page, button) => {
      const posted = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `${base}/sessions`)
      await page.getByRole('button', { name: button, exact: true }).click()
      assert.equal((await posted).status(), 303)
      await page.waitForLoadState('domcontentloaded')
    }
    await ownerPage.goto(`${h.origin}/app/business`)
    await ownerPage.getByRole('link', { name: `Classroom sessions for ${customer.name}`, exact: true }).click()
    await ownerPage.getByLabel('Shared course revision').selectOption(revision)
    await ownerPage.getByLabel('Session title').fill(schedule.title)
    await ownerPage.getByLabel('Location').fill(schedule.location)
    await ownerPage.getByLabel('Date', { exact: true }).fill(schedule.date)
    await ownerPage.getByLabel('Start time').fill(schedule.time)
    await ownerPage.getByLabel('Time zone (IANA)').fill(schedule.timezone)
    await submit(ownerPage, 'Schedule session')
    const session = new URL(ownerPage.url()).searchParams.get('session')
    assert.ok(session)
    await learnerPage.goto(`${h.origin}/portal/${customer.id}/learning${query}`)
    await learnerPage.getByRole('link', { name: 'Classroom sessions' }).click()
    await submit(learnerPage, 'Register')
    const learnerSessions = await call(customer, `sessions${query}`, learner.cookie)
    assert.deepEqual(learnerSessions.sessions.map(row => row.id), [session])
    const [{ registration, startsAt, attendanceMinutes }] = learnerSessions.sessions
    assert.ok(registration)
    assert.equal(attendanceMinutes, null)
    const { session: earlierSession } = await call(customer, 'sessions', cookies.owner, { ...schedule, time: '09:00' })
    const earlier = await call(customer, 'sessions', learner.cookie, { operation: 'register', session: earlierSession, enrollment })
    const record = { operation: 'attendance', session, registration, minutes: 47 }
    const rosterDoor = `sessions?session=${session}`
    assert.deepEqual((await call(customer, rosterDoor, admin.cookie)).roster.map(row => row.registration), [registration])
    await call(customer, rosterDoor, learner.cookie, undefined, 403)
    await call(customer, rosterDoor, foreign.cookie, undefined, 404)
    await call(partner, rosterDoor, foreign.cookie, undefined, 404)
    await call(partner, rosterDoor, cookies.owner, undefined, 404)
    assert.equal((await h.raw(`${base}/${rosterDoor}`, { cookie: foreign.cookie })).status, 404)
    await call(customer, 'sessions', foreign.cookie, record, 404)
    await call(customer, 'sessions', admin.cookie, record, 403)
    await call(partner, 'sessions', cookies.owner, { ...record, session: partnerSession }, 404)
    await call(partner, 'sessions', foreign.cookie, { operation: 'register', session, enrollment: foreignEnrollment }, 404)
    await call(customer, 'sessions', learner.cookie, { operation: 'register', session: partnerSession, enrollment }, 404)
    const partnerRegistration = await call(partner, 'sessions', foreign.cookie, { operation: 'register', session: partnerSession, enrollment: foreignEnrollment })
    assert.deepEqual((await call(partner, `sessions?session=${partnerSession}`, foreign.cookie)).roster.map(row => row.registration), [partnerRegistration.registration])
    assert.equal((await call(customer, 'sessions', learner.cookie, { operation: 'register', session, enrollment })).registration, registration)
    await call(customer, 'sessions', cookies.owner, record, 409)
    await h.setClock(startsAt + schedule.minutes * 60_000)
    await call(customer, 'sessions', cookies.owner, { ...record, session: earlierSession, registration: earlier.registration })
    await call(customer, 'sessions', cookies.owner, { ...record, minutes: 61 }, 400)
    await ownerPage.reload()
    await ownerPage.getByLabel('Minutes attended').fill(String(record.minutes))
    await submit(ownerPage, 'Record attendance')
    const partial = (await outstanding()).attendance
    assert.deepEqual(partial, [
      { session: earlierSession, title: schedule.title, startsAt: startsAt - 3_600_000, timezone: schedule.timezone, minutes: 47, scheduledMinutes: 60, qualified: 0 },
      { session, title: schedule.title, startsAt, timezone: schedule.timezone, minutes: 47, scheduledMinutes: 60, qualified: 0 },
    ], 'Partial attendance from two sessions does not combine')
    await call(customer, 'sessions', cookies.owner, record, 409)
    await ownerPage.getByLabel('Minutes attended').fill('48')
    await ownerPage.getByLabel('Reason for correction').fill('Checked classroom sign-out')
    await submit(ownerPage, 'Correct attendance')

    await api('owner', 'portal.share', { portal: customer.id, revision, confirm: true, revoke: true })
    await call(customer, rosterDoor, admin.cookie, undefined, 404)
    await call(customer, `sessions${query}`, learner.cookie, undefined, 404)
    await call(customer, 'completion', learner.cookie, { enrollment }, 404)
    await api('owner', 'portal.share', { portal: customer.id, revision, confirm: true })
    await learnerPage.goto(`${h.origin}${base}/sessions${query}`)
    await learnerPage.getByRole('link', { name: 'Review course completion' }).click()
    await learnerPage.getByRole('button', { name: 'Record course completion' }).click()
    await learnerPage.getByText('Course completed', { exact: true }).waitFor()
    const earned = (await call(customer, `completion${query}`, learner.cookie)).completion
    assert.equal(earned.revision, revision)
    const rows = (await report()).enrollments
    const row = rows.find(row => row.id === enrollment)
    assert.deepEqual([row.attendanceRequiredPercent, row.attendance.find(entry => entry.session === session).qualified, row.status, row.completion], [80, 1, 'completed', earned.id])
    const foreignRows = (await report(partner, foreign.cookie)).enrollments.filter(row => row.revision === revision)
    assert.deepEqual(foreignRows.map(row => [row.id, row.attendance.map(entry => [entry.session, entry.minutes])]), [[foreignEnrollment, [[partnerSession, null]]]])
    const csv = await (await h.raw(`${base}/report.csv`, { cookie: admin.cookie })).text()
    assert.ok(csv.includes('9:00 a.m. (UTC) · 47 of 60 minutes attended') && csv.includes('10:00 a.m. (UTC) · 48 of 60 minutes attended'))
    assert.ok(!csv.includes('Partner workshop'))

    const screens = [
      [ownerPage, '/app/business'],
      [ownerPage, `${base}/sessions`],
      [ownerPage, `${base}/${rosterDoor}`],
      [learnerPage, `/portal/${customer.id}/learning${query}`],
      [learnerPage, completionPage],
      [learnerPage, `${base}/sessions${query}`],
      [adminPage, `${base}/catalog`],
      [adminPage, `${base}/report`],
    ]
    for (const width of [1440, 390]) {
      for (const [page, url] of screens) {
        await page.setViewportSize({ width, height: 1000 })
        assert.equal((await page.goto(`${h.origin}${url}`)).status(), 200)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${url} fits ${width}`)
      }
      await adminPage.getByText('48 of 60 minutes attended', { exact: false }).waitFor()
      await learnerPage.getByText('48 of 60 minutes attended', { exact: true }).waitFor()
    }

    const correction = await call(customer, 'sessions', cookies.owner, { ...record, version: 2, reason: 'Updated sign-out record' })
    assert.notEqual(earned.evidence.attendance, correction.attendance)
    assert.deepEqual((await call(customer, `completion${query}`, learner.cookie)).completion, earned, 'Corrections preserve earned evidence')
    await call(customer, 'consent', learner.cookie, { withdraw: true })
    await call(customer, `sessions${query}`, learner.cookie, undefined, 403)
    assert.deepEqual((await call(customer, rosterDoor, cookies.owner)).roster, [])
    assert.ok(!(await report()).enrollments.some(row => row.id === enrollment))
    await call(customer, 'sessions', cookies.owner, { ...record, version: 3, reason: 'Withdrawn target' }, 404)
    const exported = (await (await h.raw('/app/data-export.json', { cookie: cookies.owner })).json()).records
    assert.deepEqual(exported.beam_portal_attendance.rows.filter(row => row.registration_id === registration).sort((a, b) => a.version - b.version)
      .map(row => [row.version, row.minutes, row.id === earned.evidence.attendance]), [[1, 47, false], [2, 48, true], [3, 47, false]])
  } finally { await browser.close() }
}

// Authoring and publication use the same reviewed revision doors as employee courses.
export async function portalQuizCourse(f, title, mode = 'automatic', feedback = 'attempt', attendancePercent = null) {
  const c = await f.api('author', 'course.create', { title, reviewer: f.ids.reviewer })
  let version = c.draftVersion
  const edit = async (action, fields) => { version = (await f.api('author', action, { course: c.id, draftVersion: version, ...fields })).draftVersion }
  await edit('course.lesson', { title: 'Procedure', body: 'Perform the owned procedure.', sources: [] })
  await edit('course.question', { prompt: 'Select the safe action.', choices: 'Review the procedure\nIgnore the procedure', correct: '1', points: 2 })
  await edit('course.question', { kind: 'blank', prompt: 'Complete the safety word.', answers: 'synthetic-beam-14', ignoreCase: true })
  await edit('course.question', { kind: 'order', prompt: 'Order the procedure.', items: 'Review\nPerform' })
  await edit('course.question', { kind: 'match', prompt: 'Match each action.', pairs: 'Review = Before work\nRecord = After work' })
  if (mode === 'written') await edit('course.question', { kind: 'text', prompt: 'Describe the procedure.', guidance: 'Reviewer-only guidance.' })
  await edit('course.assessment', { passPercent: 100, maxAttempts: 2, feedback, ...(mode === 'timed' ? { timeLimitMinutes: 10 } : {}), ...(mode === 'written' ? { assessor: f.ids.assessor } : {}), ...(mode === 'practical' ? { practicalInstructions: 'Demonstrate the procedure.', assessor: f.ids.assessor } : {}) })
  if (attendancePercent !== null) await edit('course.attendance', { attendancePercent })
  const revision = (await f.api('author', 'course.submit', { course: c.id, draftVersion: version })).id
  await f.publish(revision)
  return { id: c.id, revision }
}

async function portalAssessmentCheck(f) {
  const { api, h, cookies } = f
  const portal = await api('owner', 'portal.create', { kind: 'customer', name: 'External assessment', consentText: 'Independent assessment consent', confirm: true })
  await api('owner', 'portal.notice', { portal: portal.id, version: 0, ...portalNotice })
  const invite = await api('owner', 'portal.invite', { portal: portal.id, email: 'synthetic-beam-12@example.test', name: 'Assessment learner', sendInvitation: true })
  const cookie = await h.signIn('synthetic-beam-12@example.test', { requested: true })
  const accountId = (await (await h.raw('/auth/session', { cookie })).json()).operator.id
  const call = (door, body, status = 200, as = cookie) => h.api(`portal/${portal.id}/${door}`, as, body, status)
  await call('claim', { identity: invite.id })
  await call('consent', { accept: true, noticeVersion: 1 })
  const c = await portalQuizCourse(f, 'External assessed procedure')
  await api('owner', 'portal.share', { portal: portal.id, revision: c.revision, confirm: true })
  const enrollment = await call('enroll', { identity: invite.id, revision: c.revision }, 200, cookies.owner)
  const door = `assessment?enrollment=${enrollment.id}`
  assert.deepEqual(await call(`completion?enrollment=${enrollment.id}`), { portal: portal.id, enrollment: enrollment.id, qualified: false, completion: null })
  await call('completion', { enrollment: enrollment.id }, 409)
  await call(`certificate.pdf?enrollment=${enrollment.id}`, undefined, 404)
  const blocked = await call(door)
  assert.deepEqual([blocked.available, blocked.lessonsComplete, blocked.attempts, blocked.questions], [true, false, [], []])
  await call(door, { enrollment: enrollment.id, number: 1 }, 409)
  for (const other of [cookies.owner, cookies.learner]) {
    await call(door, undefined, 404, other)
    await call(door, { enrollment: enrollment.id, number: 1 }, 404, other)
    await call(`assessment.json?enrollment=${enrollment.id}`, undefined, 404, other)
    await call('completion', { enrollment: enrollment.id }, 404, other)
    await call(`completion?enrollment=${enrollment.id}`, undefined, 404, other)
    await call(`certificate.pdf?enrollment=${enrollment.id}`, undefined, 404, other)
  }
  const foreign = await api('owner', 'portal.create', { kind: 'partner', name: 'Independent assessment portal', consentText: 'Separate partner consent', confirm: true })
  await api('owner', 'portal.notice', { portal: foreign.id, version: 0, ...portalNotice })
  const separate = await api('owner', 'portal.invite', { portal: foreign.id, email: 'synthetic-beam-12@example.test', name: 'Independent identity', sendInvitation: true })
  assert.notEqual(separate.id, invite.id)
  await h.api(`portal/${foreign.id}/claim`, cookie, { identity: separate.id })
  await h.api(`portal/${foreign.id}/consent`, cookie, { accept: true, noticeVersion: 1 })
  for (const door of ['assessment', 'assessment.json', 'completion', 'certificate.pdf']) {
    await h.api(`portal/${foreign.id}/${door}?enrollment=${enrollment.id}`, cookie, undefined, 404)
    const path = `/api/beam/portal/${portal.id}/${door}?enrollment=${enrollment.id}`
    assert.equal((await h.raw(path)).status, 401)
    assert.equal((await h.fetch(path, { headers: { cookie, authorization: 'Bearer synthetic-beam-16' } })).status, 403)
    assert.equal((await h.raw(path, { cookie: `${cookies.owner}; beam_view=synthetic-beam-17` })).status, 403)
    assert.equal((await h.fetch(path, { method: 'PUT', headers: { cookie } })).status, 405)
    assert.equal((await h.fetch(path, { method: 'POST', headers: { cookie, origin: 'https://example.test', 'content-type': 'application/json' }, body: JSON.stringify({ enrollment: enrollment.id }) })).status, 403)
  }
  const lesson = (await call(`learning?enrollment=${enrollment.id}`)).lessons[0].id
  await call('learning', { enrollment: enrollment.id, lesson })
  const ready = await call(door), [choice, blank, order, match] = ready.questions
  assert.deepEqual(ready.questions.map(question => question.kind), ['choice', 'blank', 'order', 'match'])
  assert.deepEqual([ready.attemptsLeft, ready.nextNumber, ready.passed, ready.completion], [2, 1, false, null])
  assert.ok(!JSON.stringify(ready).includes('synthetic-beam-14'))
  assert.ok(!JSON.stringify(ready).includes('correct'))
  const empty = { enrollment: enrollment.id, number: 1 }
  const repeated = await Promise.all([call(door, empty), call(door, empty)])
  assert.deepEqual(repeated[0], repeated[1], 'Concurrent retries consume only one numbered attempt')
  const failed = repeated[0]
  assert.deepEqual(failed.attempts.map(row => [row.number, row.score, row.maxScore, row.percent, row.passed]), [[1, 0, 5, 0, 0]])
  assert.deepEqual([failed.attemptsLeft, failed.nextNumber, failed.passed], [1, 2, false])
  await call('completion', { enrollment: enrollment.id }, 409)
  await call(door, { enrollment: enrollment.id, number: 2, [`q_${choice.id}`]: ['99'] }, 400)
  assert.equal((await call(door)).attempts.length, 1, 'Invalid answers do not consume an attempt')
  const answers = { enrollment: enrollment.id, number: 2, [`q_${choice.id}`]: ['0'], [`q_${blank.id}_0`]: ' SYNTHETIC-BEAM-14 ', [`q_${order.id}_0`]: '0', [`q_${order.id}_1`]: '1', [`q_${match.id}_0`]: '0', [`q_${match.id}_1`]: '1' }
  const passed = await call(door, answers)
  assert.deepEqual(passed.attempts.map(row => [row.number, row.score, row.maxScore, row.percent, row.passed]), [[1, 0, 5, 0, 0], [2, 5, 5, 100, 1]])
  assert.deepEqual([passed.passed, passed.questions, passed.attemptsLeft, passed.completion], [true, [], 0, null])
  assert.deepEqual(await call(door, answers), passed)
  await call(door, { ...answers, number: 3 }, 409)
  const receiptResponse = await h.raw(`/api/beam/portal/${portal.id}/assessment.json?enrollment=${enrollment.id}`, { cookie })
  assert.match(receiptResponse.headers.get('content-disposition'), /^attachment;/)
  const receipt = await receiptResponse.json()
  assert.deepEqual(receipt.attempts.map(row => row.assessmentRevision), [ready.assessmentRevision, ready.assessmentRevision])
  assert.deepEqual(receipt.attempts[1].responses.map(row => [row.question, row.points, row.weight]), [[choice.id, 2, 2], [blank.id, 1, 1], [order.id, 1, 1], [match.id, 1, 1]])
  assert.equal(receipt.questions.length, 0)
  assert.ok(!JSON.stringify(receipt).includes('correct":['), 'No answer keys travel in personal receipts')
  await call(`assessment.json?enrollment=${enrollment.id}`, answers, 405)
  const draft = await api('author', `courses/${c.id}`)
  const changed = await api('author', 'course.question', { course: c.id, draftVersion: draft.draftVersion, question: choice.id, prompt: 'Changed assessment', choices: 'Review\nPerform', correct: '2' })
  const next = (await api('author', 'course.submit', { course: c.id, draftVersion: changed.draftVersion })).id
  await f.publish(next)
  assert.deepEqual(await call(door), passed, 'Later publication preserves the original assessment and attempts')
  const completed = await call('completion', { enrollment: enrollment.id })
  assert.equal(completed.qualified, true)
  assert.deepEqual([completed.completion.revision, completed.completion.assessmentRevision, completed.completion.attempt, completed.completion.method], [c.revision, ready.assessmentRevision, passed.attempts[1].id, 'assessed'])
  assert.deepEqual(completed.completion.evidence, { lessons: [{ lesson, completedAt: (await call(`learning?enrollment=${enrollment.id}`)).lessons[0].completedAt }], quizAttempt: passed.attempts[1].id })
  assert.deepEqual(await call('completion', { enrollment: enrollment.id }), completed, 'Repeated completion preserves the earned time and certificate')
  const assessedCompletion = await call(door)
  assert.deepEqual([assessedCompletion.completion.id, assessedCompletion.completion.revision], [completed.completion.id, c.revision])
  const pdfPath = `/api/beam/portal/${portal.id}/certificate.pdf?enrollment=${enrollment.id}`
  const pdf = await h.raw(pdfPath, { cookie })
  assert.equal(pdf.status, 200)
  assert.equal(pdf.headers.get('content-type'), 'application/pdf')
  const pdfBytes = Buffer.from(await pdf.arrayBuffer())
  const { extractText } = await import('unpdf')
  const pdfText = (await extractText(new Uint8Array(pdfBytes), { mergePages: true })).text
  assert.ok(pdfText.includes(completed.completion.number) && pdfText.includes('Assessment learner') && pdfText.includes(c.revision))
  const pdfHead = await h.raw(pdfPath, { cookie, method: 'HEAD' })
  assert.deepEqual([pdfHead.status, await pdfHead.text()], [200, ''])
  await call('consent', { withdraw: true })
  for (const path of [door, `completion?enrollment=${enrollment.id}`, `certificate.pdf?enrollment=${enrollment.id}`, `assessment.json?enrollment=${enrollment.id}`]) await call(path, undefined, 403)
  await call(door, answers, 403)
  assert.deepEqual((await call('report', undefined, 200, cookies.owner)).enrollments, [])
  await call('consent', { accept: true, noticeVersion: 1 })
  assert.deepEqual(await call(door), assessedCompletion)
  assert.deepEqual(await call(`completion?enrollment=${enrollment.id}`), completed, 'Consent renewal preserves earned evidence without issuing another certificate')
  assert.deepEqual(Buffer.from(await (await h.raw(pdfPath, { cookie })).arrayBuffer()), pdfBytes)
  const report = (await call('report', undefined, 200, cookies.owner)).enrollments
  assert.deepEqual(report.map(row => [row.id, row.attempts, row.assessmentPassed]), [[enrollment.id, 2, 1]])
  assert.deepEqual(report.map(row => [row.completion, row.completedAt]), [[completed.completion.id, completed.completion.completedAt]])
  assert.ok(!JSON.stringify(report).includes('responses'))
  await api('owner', 'portal.share', { portal: portal.id, revision: c.revision, confirm: true, revoke: true })
  await call(door, undefined, 404)
  await call(door, answers, 404)
  await call(`assessment.json?enrollment=${enrollment.id}`, undefined, 404)
  await call(`completion?enrollment=${enrollment.id}`, undefined, 404)
  await call('completion', { enrollment: enrollment.id }, 404)
  assert.equal((await h.raw(pdfPath, { cookie })).status, 404)
  const exported = (await (await h.raw('/app/data-export.json', { cookie: cookies.owner })).json()).records
  assert.deepEqual(exported.beam_portal_attempts.rows.map(row => [row.enrollment_id, row.assessment_revision_id, row.number, row.percent, row.passed]), [[enrollment.id, ready.assessmentRevision, 1, 0, 0], [enrollment.id, ready.assessmentRevision, 2, 100, 1]])
  assert.deepEqual(exported.beam_portal_completions.rows.map(row => [row.id, row.enrollment_id, row.revision_id, row.assessment_revision_id, row.attempt_id]), [[completed.completion.id, enrollment.id, c.revision, ready.assessmentRevision, passed.attempts[1].id]])
  assert.ok(!exported.beam_completions.rows.some(row => row.assignment_id === enrollment.id))
  const audit = await api('owner', 'audit')
  assert.deepEqual(audit.events.filter(row => row.action === 'portal.quiz.submit').map(row => [row.actor, row.subject, row.detail.enrollment, row.detail.number, row.detail.outcome]).sort((a,b) => a[3]-b[3]), [[accountId, portal.id, enrollment.id, 1, 'failed'], [accountId, portal.id, enrollment.id, 2, 'passed']])
  assert.ok(!JSON.stringify(audit.events.filter(row => row.action === 'portal.quiz.submit')).includes('SYNTHETIC-BEAM-14'))
  assert.deepEqual(audit.events.filter(row => row.action === 'portal.completion.record').map(row => [row.actor, row.subject, row.detail.identity, row.detail.revision, row.detail.attempt, row.detail.outcome]), [[accountId, portal.id, invite.id, c.revision, passed.attempts[1].id, 'earned']])
  assert.deepEqual(audit.events.filter(row => ['portal.quiz.submit', 'portal.completion.record'].includes(row.action)).map(row => typeof row.at), ['number', 'number', 'number'])
  // Unqualified assessment modes refuse scoring instead of silently dropping requirements.
  for (const mode of ['written']) {
    const unsupported = await portalQuizCourse(f, `External ${mode} assessment`, mode)
    await api('owner', 'portal.share', { portal: portal.id, revision: unsupported.revision, confirm: true })
    const held = await call('enroll', { identity: invite.id, revision: unsupported.revision }, 200, cookies.owner)
    assert.deepEqual([(await call(`assessment?enrollment=${held.id}`)).available, (await call(`assessment?enrollment=${held.id}`)).questions], [false, []])
    const heldLesson = (await call(`learning?enrollment=${held.id}`)).lessons[0].id
    await call('learning', { enrollment: held.id, lesson: heldLesson })
    await call('assessment', { enrollment: held.id, number: 1 }, 409)
    await call('completion', { enrollment: held.id }, 409)
    await call(`assessment-review?enrollment=${held.id}`, undefined, 403, cookies.owner)
    await call(`certificate.pdf?enrollment=${held.id}`, undefined, 404)
  }
  const exhaustedIdentity = await api('owner', 'portal.invite', { portal: portal.id, email: 'synthetic-beam-15@example.test', name: 'Second assessment learner', sendInvitation: true })
  const exhaustedCookie = await h.signIn('synthetic-beam-15@example.test', { requested: true })
  const second = (door, body, status = 200) => call(door, body, status, exhaustedCookie)
  await second('claim', { identity: exhaustedIdentity.id })
  await second('consent', { accept: true, noticeVersion: 1 })
  await api('owner', 'portal.share', { portal: portal.id, revision: c.revision, confirm: true })
  const secondEnrollment = await call('enroll', { identity: exhaustedIdentity.id, revision: c.revision }, 200, cookies.owner)
  await second(`assessment?enrollment=${enrollment.id}`, undefined, 404)
  await second(`certificate.pdf?enrollment=${enrollment.id}`, undefined, 404)
  assert.deepEqual((await second(`assessment?enrollment=${secondEnrollment.id}`)).attempts, [])
  const secondLesson = (await second(`learning?enrollment=${secondEnrollment.id}`)).lessons[0].id
  await second('learning', { enrollment: secondEnrollment.id, lesson: secondLesson })
  await second('assessment', { enrollment: secondEnrollment.id, number: 1 })
  const exhausted = await second('assessment', { enrollment: secondEnrollment.id, number: 2 })
  assert.deepEqual([exhausted.attemptsLeft, exhausted.passed, exhausted.questions], [0, false, []])
  await second('assessment', { enrollment: secondEnrollment.id, number: 3 }, 409)
  await second('completion', { enrollment: secondEnrollment.id }, 409)
  const native = await f.course('External native lesson-only completion')
  await api('owner', 'portal.share', { portal: portal.id, revision: native.revision, confirm: true })
  const nativeEnrollment = await call('enroll', { identity: exhaustedIdentity.id, revision: native.revision }, 200, cookies.owner)
  await second('completion', { enrollment: nativeEnrollment.id }, 409)
  const nativeStudy = await second(`learning?enrollment=${nativeEnrollment.id}`)
  await second('learning', { enrollment: nativeEnrollment.id, lesson: nativeStudy.lessons[0].id })
  const nativeReady = await second(`completion?enrollment=${nativeEnrollment.id}`)
  assert.deepEqual([nativeReady.qualified, nativeReady.completion], [true, null], 'Lesson reads qualify without automatically writing completion')
  const nativeComplete = await second('completion', { enrollment: nativeEnrollment.id })
  assert.deepEqual([nativeComplete.completion.method, nativeComplete.completion.assessmentRevision, nativeComplete.completion.attempt], ['lessons', null, null])
  const draftNative = await api('author', `courses/${native.id}`)
  const attendance = await api('author', 'course.attendance', { course: native.id, draftVersion: draftNative.draftVersion, attendancePercent: 100 })
  const attendanceRevision = (await api('author', 'course.submit', { course: native.id, draftVersion: attendance.draftVersion })).id
  await f.publish(attendanceRevision)
  await api('owner', 'portal.share', { portal: portal.id, revision: attendanceRevision, confirm: true })
  const attended = await call('enroll', { identity: exhaustedIdentity.id, revision: attendanceRevision }, 200, cookies.owner)
  const attendedStudy = await second(`learning?enrollment=${attended.id}`)
  await second('learning', { enrollment: attended.id, lesson: attendedStudy.lessons[0].id })
  await second('completion', { enrollment: attended.id }, 409)
  assert.deepEqual(await second(`completion?enrollment=${nativeEnrollment.id}`), nativeComplete, 'New attendance requirements cannot rewrite earlier earned evidence')
  for (const feedback of ['score', 'final']) {
    const heldFeedback = await portalQuizCourse(f, `External ${feedback} feedback`, 'automatic', feedback)
    await api('owner', 'portal.share', { portal: portal.id, revision: heldFeedback.revision, confirm: true })
    const heldEnrollment = await call('enroll', { identity: exhaustedIdentity.id, revision: heldFeedback.revision }, 200, cookies.owner)
    const heldStudy = await second(`learning?enrollment=${heldEnrollment.id}`)
    await second('learning', { enrollment: heldEnrollment.id, lesson: heldStudy.lessons[0].id })
    const heldQuiz = await second(`assessment?enrollment=${heldEnrollment.id}`)
    await second('assessment', { enrollment: heldEnrollment.id, number: 1, [`q_${heldQuiz.questions[0].id}`]: ['1'] })
    const before = await second(`assessment.json?enrollment=${heldEnrollment.id}`)
    assert.equal(before.feedback, 'withheld')
    assert.deepEqual(before.attempts[0].responses.map(response => response.question), heldQuiz.questions.map(question => question.id))
    assert.deepEqual(before.attempts[0].responses[0].selected, [1])
    assert.deepEqual(before.attempts[0].responses.map(response => Object.keys(response).sort()), Array.from({ length: 4 }, () => ['question', 'selected', 'weight']))
    await second('assessment', { enrollment: heldEnrollment.id, number: 2 })
    const after = await second(`assessment.json?enrollment=${heldEnrollment.id}`)
    assert.equal(after.feedback, feedback === 'final' ? 'shown' : 'withheld')
    assert.deepEqual(after.attempts.map(attempt => attempt.percent), [0, 0])
    assert.deepEqual(after.attempts[0].responses.map(response => response.points ?? null), feedback === 'final' ? [0, 0, 0, 0] : [null, null, null, null])
  }
  return c
}
