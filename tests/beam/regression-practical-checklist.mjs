import assert from 'node:assert/strict'
import { file } from './harness.mjs'
import { scormPackage } from './scorm-fixtures.mjs'

export async function practicalChecklistCheck(f) {
  const { api, h, cookies, ids } = f
  const browser = process.argv.includes('--browser')
  const items = ['Check the probe at North Dock before opening cooler 2', 'Log the observed temperature on the cooler 2 shift sheet']
  const source = await api('author', 'source.create', {
    title: 'Cold room operating procedure', licence: 'owned', licenceEvidence: 'Employer-authored procedure',
    reviewer: ids.reviewer, provenance: 'Approved operating procedure', file: file('cold-room.txt', items.join('\n')),
  })
  const course = await api('author', 'course.create', { title: 'Cold-room handling and safety', reviewer: ids.reviewer })
  const pkg = await api('owner', 'package.import', {
    course: course.id, draftVersion: course.draftVersion, licence: 'permission', licenceEvidence: 'Bundled original CC0 1.0 training package',
    sources: [source.versionId], file: file('cold-chain.zip', scormPackage()),
  })
  const rules = { course: course.id, draftVersion: pkg.draftVersion, practicalInstructions: 'Demonstrate the North Dock inspection in person.', assessor: ids.assessor }
  const editor = await h.submit('course.assessment', cookies.author, { ...rules, practicalChecklist: items.join('\n') }, `/app/courses/${course.id}`)
  assert.equal(editor.searchParams.get('error'), null)
  const draft = await api('author', `courses/${course.id}`)
  const revision = (await api('author', 'course.submit', { course: course.id, draftVersion: draft.draftVersion })).id
  const reviewed = await api('reviewer', `revisions/${revision}`)
  assert.deepEqual(reviewed.assessment.checklist, items)
  assert.equal(reviewed.packages[0].id, pkg.id)
  await f.publish(revision)
  await api('owner', 'theme.save', { primary: '#173f5f', accent: '#325f8b', signinHeading: 'Training', signinText: 'Welcome', senderName: 'Training' })
  const portal = await api('owner', 'portal.create', { kind: 'customer', name: 'Customer training', consentText: 'Customer course delivery', confirm: true })
  assert.equal((await api('owner', 'portal.share', { portal: portal.id, revision, confirm: true }, 409)).error, 'portal_checklist_unavailable')

  const assignment = await f.assign(course)
  await api('author', 'source.version', {
    source: source.id, provenance: 'Dock change approved',
    file: file('cold-room.txt', ['Check the probe at South Dock before opening cooler 2', items[1]].join('\n')),
  })
  const [notice] = (await api('author', `courses/${course.id}`)).notices
  const impact = await api('reviewer', `impact/${notice.id}`)
  assert.deepEqual(impact.checklist, [
    { item: items[0], affected: true, changes: [items[0]] },
    { item: items[1], affected: false, changes: [] },
  ])
  await api('author', 'course.assessment', { ...rules, draftVersion: draft.draftVersion, practicalChecklist: 'Inspect the new South Dock' })
  assert.deepEqual((await f.view(assignment)).practical.checklist, items, 'An assigned checklist is frozen with its revision')
  const practicalPage = await h.raw(`/app/learn/${assignment}/practical`, { cookie: cookies.learner })
  assert.equal(practicalPage.status, 200)
  const instructions = await practicalPage.text()
  for (const item of items) assert.ok(instructions.includes(item))

  if (browser) {
    await onPhone(f, 'learner', async page => {
      await page.goto(`${h.origin}/app/learn/${assignment}`)
      await page.locator('form[action="/app/do/package.launch"]').getByRole('button').tap()
      await page.frameLocator('iframe.package-frame').getByRole('button', { name: 'Pass check' }).tap()
      await page.getByText('Saved. You can return to the course.', { exact: true }).waitFor()
    })
  } else {
    const session = await api('learner', 'package.launch', { package: pkg.id, assignment, sco: 'one' })
    const passed = await api('learner', 'package.runtime', {
      session: session.id, version: 0, event: 'terminate',
      values: { 'cmi.core.lesson_status': 'passed', 'cmi.core.score.raw': '90' },
    })
    assert.equal(passed.passed, true)
    assert.equal(passed.completion, null)
  }
  assert.equal((await f.view(assignment)).completion, null)
  const first = await api('learner', 'practical.submit', { assignment, evidence: 'Observed the probe check and opened the shift sheet.' })
  const decision = { attempt: first.id, note: 'The temperature was missing from the shift sheet.' }
  assert.equal((await api('other', 'practical.decide', { ...decision, scores: ['met', 'met'] }, 403)).error, 'named_assessor_required')
  await api('other', `attempts/${first.id}`, undefined, 404)
  assert.equal((await api('assessor', 'practical.decide', { ...decision, decision: 'accepted' }, 400)).error, 'invalid_checklist_scores')
  assert.equal((await api('assessor', 'practical.decide', { ...decision, scores: ['met', ''] }, 400)).error, 'invalid_checklist_scores')
  await api('owner', 'person.roles', { member: ids.assessor, roles: ['learner'] })
  await api('assessor', `attempts/${first.id}`, undefined, 404)
  await api('assessor', 'practical.decide', { ...decision, scores: ['met', 'met'] }, 403)
  await api('owner', 'person.roles', { member: ids.assessor, roles: ['assessor', 'learner'] })
  if (browser) await scoreOnPhone(f, first.id, items, ['met', 'not_met'], decision.note)
  else {
    const reject = await h.submit('practical.decide', cookies.assessor, { ...decision, scores: ['met', 'not_met'], decision: 'accepted' }, `/app/attempts/${first.id}`)
    assert.equal(reject.searchParams.get('error'), null)
  }
  const failed = await api('learner', `attempts/${first.id}`)
  assert.deepEqual(failed.checklist, [{ item: items[0], score: 'met' }, { item: items[1], score: 'not_met' }])
  assert.deepEqual([failed.state, failed.score, failed.maxScore, failed.decision.assessor], ['rejected', 1, 2, ids.assessor])
  const outstanding = await f.view(assignment)
  assert.equal(outstanding.assignment.status, 'open')
  assert.equal(outstanding.packages[0].scos[0].passed, true)
  assert.equal(outstanding.completion, null)
  assert.equal((await api('learner', 'records/me')).completions.filter(row => row.course === course.id).length, 0)

  const second = await api('learner', 'practical.submit', { assignment, evidence: 'Repeated the check and logged the reading with the assessor watching.' })
  const note = 'Both site checks were observed.'
  if (browser) await scoreOnPhone(f, second.id, items, ['met', 'met'], note)
  else {
    const decisions = await Promise.all([1, 2].map(() => h.submit('practical.decide', cookies.assessor, { attempt: second.id, scores: ['met', 'met'], note }, `/app/attempts/${second.id}`)))
    assert.deepEqual(decisions.map(result => result.searchParams.get('error') ?? 'accepted').sort(), ['accepted', 'attempt_decided'])
  }
  assert.equal((await api('assessor', 'practical.decide', { attempt: second.id, scores: ['met', 'met'], note }, 409)).error, 'attempt_decided')
  const accepted = await api('learner', `attempts/${second.id}`)
  assert.deepEqual(accepted.checklist, items.map(item => ({ item, score: 'met' })))
  assert.equal((await api('learner', `attempts/${first.id}`)).state, 'rejected')
  const finished = await f.view(assignment)
  assert.equal(finished.assignment.status, 'completed')
  const completions = (await api('learner', 'records/me')).completions.filter(row => row.course === course.id)
  assert.equal(completions.length, 1)
  const [completion] = completions
  const runtime = await api('learner', `package-evidence/${assignment}`)
  assert.equal(completion.revision, revision)
  assert.equal(completion.assessmentRevision, reviewed.assessment.id)
  assert.equal(completion.evidence.practicalAttempt, second.id)
  assert.deepEqual(completion.evidence.packages, [{
    package: pkg.id, revision, scos: [{ sco: 'one', run: runtime.runs[0].id, completed: true, passed: true }],
  }])
  assert.equal(completion.certificate, finished.completion.certificate)
  const certificate = await api('learner', `certificates/${completion.certificate}`)
  const run = runtime.runs[0].id
  assert.deepEqual(certificate.evidence, { practicalAttempt: second.id, packageAssignment: assignment, packageRuns: [run] })
  await api('other', `certificates/${completion.certificate}`, undefined, 404)
  await api('other', `package-evidence/${assignment}`, undefined, 404)
  const verification = await api('learner', 'certificate.link', { certificate: completion.certificate })
  const publicCertificate = await h.raw(verification.path)
  assert.equal(publicCertificate.status, 200)
  const publicHtml = await publicCertificate.text()
  for (const privateValue of [items[0], second.id, run]) assert.ok(!publicHtml.includes(privateValue))
  const certificatePage = await h.raw(`/app/certificates/${completion.certificate}`, { cookie: cookies.learner })
  assert.equal(certificatePage.status, 200)
  const html = await certificatePage.text()
  assert.ok(html.includes(`href="/app/attempts/${second.id}"`))
  assert.ok(html.includes(`href="/app/packages/evidence/${assignment}#run-${run}"`))
  const evidencePage = await h.raw(`/app/packages/evidence/${assignment}`, { cookie: cookies.learner })
  assert.equal(evidencePage.status, 200)
  assert.ok((await evidencePage.text()).includes(`id="run-${run}"`))

  const exported = await h.raw('/app/data-export.json', { cookie: cookies.owner })
  assert.equal(exported.status, 200)
  const { records } = await exported.json()
  assert.deepEqual(JSON.parse(records.beam_assessment_revisions.rows.find(row => row.id === completion.assessmentRevision).practical_checklist_json), items)
  for (const attempt of [failed, accepted]) {
    const review = records.beam_review_decisions.rows.find(row => row.attempt_id === attempt.id)
    assert.deepEqual(JSON.parse(review.checklist_scores_json), attempt.checklist.map(entry => entry.score))
  }
  await checkLocalizedPackage(f, course.id, revision, pkg.id, items)
  if (process.argv.includes('--archive')) {
    const { packageArchiveCheck } = await import('./regression-archive.mjs')
    await packageArchiveCheck(f, { packageAssignment: assignment, completion: completion.id, checklistAttempts: [first.id, second.id] })
  }
}

async function checkLocalizedPackage(f, course, baseRevision, pkg, items) {
  const { api, h, cookies, ids } = f
  const locale = 'es-US'
  const glossary = await api('author', 'glossary.save', { course, locale, terms: [{ source: 'cooler', target: 'cámara frigorífica' }] })
  await api('owner', 'glossary.approve', { glossary: glossary.id, confirm: true })
  const { template } = await api('author', `course-locales/${course}`)
  const draft = { ...template, title: 'Seguridad en la cámara frigorífica' }
  const request = { course, baseRevision, locale, glossary: glossary.id }
  assert.equal((await api('author', 'locale.prepare', { ...request, draft: { ...draft, packages: [] } }, 409)).error, 'locale_structure_changed')
  const translation = await api('author', 'locale.prepare', { ...request, draft })
  await api('author', 'locale.submit', { translation: translation.id, version: translation.version })
  const approved = await h.submit('locale.approve', cookies.owner, { translation: translation.id, version: translation.version, glossaryReviewed: 'yes', correctnessReviewed: 'yes' }, `/app/courses/${course}`)
  assert.equal(approved.searchParams.get('error'), null)
  const { revision_id: localized } = (await api('author', `course-locales/${course}`)).translations.find(row => row.id === translation.id)
  const learner = await api('owner', 'person.invite', { email: 'checklist-spanish@example.test', name: 'Spanish learner', roles: ['learner'] })
  await api('owner', 'person.directory', { member: learner.id, language: locale })
  const cookie = await h.signIn('checklist-spanish@example.test', { requested: true })
  const { created: [assignment] } = await api('owner', 'assignment.create', { course, learners: [learner.id], dueDate: '2030-10-01' })
  const view = () => h.api(`assignments/${assignment}`, cookie)
  const before = await view()
  assert.equal(before.assignment.revision, localized)
  assert.equal(before.packages[0].id, pkg)
  assert.deepEqual(before.practical.checklist, items)
  const attempt = await h.api('practical.submit', cookie, { assignment, evidence: 'The assessor observed both steps.' })
  const decision = await api('assessor', 'practical.decide', { attempt: attempt.id, scores: ['met', 'met'], note: 'Both items met.' })
  assert.equal(decision.completion, null, 'Accepting the practical cannot waive the package on a localized revision')
  const session = await h.api('package.launch', cookie, { package: pkg, assignment, sco: 'one' })
  const result = await h.api('package.runtime', cookie, { session: session.id, version: 0, event: 'terminate', values: { 'cmi.core.lesson_status': 'passed', 'cmi.core.score.raw': '90' } })
  assert.ok(result.completion)
  const after = await view()
  assert.equal(after.completion.revision, localized)
  assert.equal(after.completion.certificate, result.completion.certificate)
}

async function onPhone(f, role, work) {
  const { chromium } = await import(process.env.BEAM_PLAYWRIGHT_MODULE || '@playwright/test')
  const browser = await chromium.launch({ headless: true, executablePath: process.env.BEAM_BROWSER_EXECUTABLE, args: ['--use-mock-keychain', '--password-store=basic'] })
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true })
    const origin = f.h.origin
    await context.addCookies(f.cookies[role].split('; ').map(cookie => {
      const at = cookie.indexOf('=')
      return { name: cookie.slice(0, at), value: cookie.slice(at + 1), url: origin }
    }))
    await work(await context.newPage())
  } finally {
    await browser.close()
  }
}

async function scoreOnPhone(f, attempt, items, scores, note) {
  await onPhone(f, 'assessor', async page => {
    await page.goto(`${f.h.origin}/app/learning`)
    await page.locator(`section[aria-labelledby="assess"] a[href="/app/attempts/${attempt}"]`).tap()
    const form = page.locator('form[action="/app/do/practical.decide"]')
    for (const [index, item] of items.entries()) {
      const score = form.getByLabel(item, { exact: true })
      assert.equal(await score.inputValue(), '', 'The assessor chooses each score explicitly')
      await score.selectOption(scores[index])
    }
    await form.getByLabel('Note to the learner').fill(note)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await form.getByRole('button', { name: 'Record scores' }).tap()
    await page.getByText(note, { exact: false }).waitFor()
  })
}
