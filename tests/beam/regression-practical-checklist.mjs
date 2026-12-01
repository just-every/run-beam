import assert from 'node:assert/strict'
import { file } from './harness.mjs'
import { scormPackage } from './scorm-fixtures.mjs'

export async function practicalChecklistCheck(f) {
  const { api, h, cookies, ids } = f
  const course = await api('author', 'course.create', { title: 'Cold-room handling and safety', reviewer: ids.reviewer })
  const pkg = await api('owner', 'package.import', {
    course: course.id, draftVersion: course.draftVersion, licence: 'permission', licenceEvidence: 'Bundled original CC0 1.0 training package',
    file: file('cold-chain.zip', scormPackage()),
  })
  const items = ['Check the probe at North Dock before opening cooler 2', 'Log the observed temperature on the cooler 2 shift sheet']
  const rules = { course: course.id, draftVersion: pkg.draftVersion, practicalInstructions: 'Demonstrate the North Dock inspection in person.', assessor: ids.assessor }
  const editor = await h.submit('course.assessment', cookies.author, { ...rules, practicalChecklist: items.join('\n') }, `/app/courses/${course.id}`)
  assert.equal(editor.searchParams.get('error'), null)
  const draft = await api('author', `courses/${course.id}`)
  const revision = (await api('author', 'course.submit', { course: course.id, draftVersion: draft.draftVersion })).id
  const reviewed = await api('reviewer', `revisions/${revision}`)
  assert.deepEqual(reviewed.assessment.checklist, items)
  assert.equal(reviewed.packages[0].id, pkg.id)
  await f.publish(revision)

  const assignment = await f.assign(course)
  await api('author', 'course.assessment', { ...rules, draftVersion: draft.draftVersion, practicalChecklist: 'Inspect the new South Dock' })
  assert.deepEqual((await f.view(assignment)).practical.checklist, items, 'An assigned checklist is frozen with its revision')
  const practicalPage = await h.raw(`/app/learn/${assignment}/practical`, { cookie: cookies.learner })
  assert.equal(practicalPage.status, 200)
  const instructions = await practicalPage.text()
  for (const item of items) assert.ok(instructions.includes(item))

  const session = await api('learner', 'package.launch', { package: pkg.id, assignment, sco: 'one' })
  const passed = await api('learner', 'package.runtime', {
    session: session.id, version: 0, event: 'terminate',
    values: { 'cmi.core.lesson_status': 'passed', 'cmi.core.score.raw': '90' },
  })
  assert.equal(passed.passed, true)
  assert.equal(passed.completion, null)
  const first = await api('learner', 'practical.submit', { assignment, evidence: 'Observed the probe check and opened the shift sheet.' })
  const decision = { attempt: first.id, note: 'The temperature was missing from the shift sheet.' }
  assert.equal((await api('other', 'practical.decide', { ...decision, scores: ['met', 'met'] }, 403)).error, 'named_assessor_required')
  await api('other', `attempts/${first.id}`, undefined, 404)
  assert.equal((await api('assessor', 'practical.decide', { ...decision, decision: 'accepted' }, 400)).error, 'invalid_checklist_scores')
  assert.equal((await api('assessor', 'practical.decide', { ...decision, scores: ['met', ''] }, 400)).error, 'invalid_checklist_scores')
  const reject = await h.submit('practical.decide', cookies.assessor, { ...decision, scores: ['met', 'not_met'], decision: 'accepted' }, `/app/attempts/${first.id}`)
  assert.equal(reject.searchParams.get('error'), null)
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
  if (process.argv.includes('--browser')) await scoreOnPhone(f, second.id, items, note)
  else {
    const accepted = await h.submit('practical.decide', cookies.assessor, { attempt: second.id, scores: ['met', 'met'], note }, `/app/attempts/${second.id}`)
    assert.equal(accepted.searchParams.get('error'), null)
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
  assert.deepEqual(certificate.evidence, { practicalAttempt: second.id, packageAssignment: assignment })
  await api('other', `certificates/${completion.certificate}`, undefined, 404)
  const certificatePage = await h.raw(`/app/certificates/${completion.certificate}`, { cookie: cookies.learner })
  assert.equal(certificatePage.status, 200)
  const html = await certificatePage.text()
  assert.ok(html.includes(`href="/app/attempts/${second.id}"`))
  assert.ok(html.includes(`href="/app/packages/evidence/${assignment}"`))
}

async function scoreOnPhone(f, attempt, items, note) {
  const { chromium } = await import(process.env.BEAM_PLAYWRIGHT_MODULE || '@playwright/test')
  const browser = await chromium.launch({ headless: true, executablePath: process.env.BEAM_BROWSER_EXECUTABLE, args: ['--use-mock-keychain', '--password-store=basic'] })
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true })
    const origin = f.h.origin
    await context.addCookies(f.cookies.assessor.split('; ').map(cookie => {
      const at = cookie.indexOf('=')
      return { name: cookie.slice(0, at), value: cookie.slice(at + 1), url: origin }
    }))
    const page = await context.newPage()
    await page.goto(`${origin}/app/attempts/${attempt}`)
    const form = page.locator('form[action="/app/do/practical.decide"]')
    for (const item of items) {
      const score = form.getByLabel(item, { exact: true })
      assert.equal(await score.inputValue(), '', 'The assessor chooses each score explicitly')
      await score.selectOption('met')
    }
    await form.getByLabel('Note to the learner').fill(note)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await form.getByRole('button', { name: 'Record scores' }).tap()
    await page.getByText(note, { exact: false }).waitFor()
  } finally {
    await browser.close()
  }
}
