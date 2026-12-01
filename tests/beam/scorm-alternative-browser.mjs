import assert from 'node:assert/strict'
import { preparePackage } from './regression-packages.mjs'

async function tabTo(page, control) {
  await control.waitFor({ state: 'visible' })
  for (let step = 0; step < 60; step++) {
    if (await control.evaluate(node => node === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  assert.fail('Expected the control to be reachable by Tab')
}

async function activate(page, control) {
  await tabTo(page, control)
  await page.keyboard.press('Enter')
}

export async function scormAlternativeBrowserCheck(f, as, width) {
  const { api, ids, h, cookies } = f
  const c = await preparePackage(f, '1.2', { title: `Accessible cold chain ${width}` })
  const sco = c.manifest.scos[0].id
  const title = 'Check and record the cold-room temperature'
  const followUp = 'Respond to an out-of-range reading'
  const barrier = 'The package has a visual temperature check with no keyboard equivalent.'
  let draftVersion = c.draftVersion
  const edit = async (action, fields) => {
    const result = await api('author', action, { course: c.id, draftVersion, ...fields })
    draftVersion = result.draftVersion
    return result
  }
  await edit('course.lesson', { title, body: 'Read the thermometer. Keep vaccines between 2 and 8 degrees and record the reading.', sources: [] })
  await edit('course.lesson', { title: followUp, body: 'Hold the stock and tell the supervisor if the reading is outside the required range.', sources: [] })
  const author = await as('author')
  const coursePath = `/app/courses/${c.id}`
  await author.goto(h.origin + coursePath)
  await author.getByText('Flag an accessibility barrier', { exact: true }).click()
  await author.getByLabel('Accessibility barrier').fill(barrier)
  await author.getByRole('button', { name: 'Save accessible alternative' }).click()
  await author.getByText('Edit accessible alternative', { exact: true }).waitFor()
  draftVersion++
  const submit = status => api('author', 'course.submit', { course: c.id, draftVersion }, status)
  assert.equal((await submit(400)).error, 'scorm_alternative_lessons_required')
  await author.getByText('Edit accessible alternative', { exact: true }).click()
  await author.getByRole('checkbox', { name: title }).check()
  await author.getByRole('checkbox', { name: followUp }).check()
  await author.getByRole('button', { name: 'Save accessible alternative' }).click()
  await author.getByText('Edit accessible alternative', { exact: true }).waitFor()
  draftVersion++
  assert.equal((await submit(400)).error, 'scorm_alternative_quiz_required')
  await edit('course.question', { prompt: 'What must you do before using the vaccines?', choices: 'Ignore the reading\nConfirm the temperature is between 2 and 8 degrees and record it', correct: '2' })
  await edit('course.assessment', { passPercent: 100, maxAttempts: 2 })
  const { id: revision } = await submit(200)
  const revisionPath = `/app/revisions/${revision}`
  const publish = { revision, decision: 'publish' }
  const owner = await h.submit('revision.decide', cookies.owner, { ...publish, scormAlternativesApproved: 'true' }, revisionPath)
  assert.equal(owner.searchParams.get('error'), 'named_reviewer_required')

  const reviewer = await as('reviewer')
  await reviewer.goto(h.origin + revisionPath)
  await reviewer.getByText(barrier, { exact: true }).waitFor()
  const publishButton = reviewer.getByRole('button', { name: 'Publish this revision' })
  await publishButton.click()
  await reviewer.waitForURL(url => url.searchParams.get('error') === 'scorm_alternative_approval_required')
  assert.equal((await api('reviewer', `revisions/${revision}`)).revision.state, 'in_review')
  await reviewer.getByRole('checkbox', { name: /approve the native lessons and quiz/ }).check()
  await publishButton.click()
  await reviewer.waitForURL(url => url.searchParams.has('notice'))
  const frozen = await api('reviewer', `revisions/${revision}`)
  assert.equal(frozen.revision.reviewed_by, ids.reviewer)
  const publishedEditor = await author.goto(h.origin + coursePath)
  assert.equal(publishedEditor.status(), 200)
  const lessons = frozen.scormAlternatives[0].lessons
  const [lesson, nextLesson] = lessons
  assert.deepEqual(frozen.lessons.filter(item => lessons.includes(item.id)).map(item => item.title), [title, followUp])

  const cloned = await h.submit('course.clone', cookies.owner, { course: c.id }, '/app/courses/{id}')
  assert.match(cloned.searchParams.get('notice') ?? '', /training packages, SCORM alternative links/)
  const copy = await api('author', `courses/${cloned.pathname.split('/').at(-1)}`)
  assert.deepEqual(copy.draft.lessons.map(item => item.title), [title, followUp])
  assert.equal(copy.draft.packages, undefined)
  assert.equal(copy.draft.scormAlternatives, undefined)
  await api('author', 'course.details', { course: copy.id, draftVersion: copy.draftVersion, title: copy.title, summary: 'Update the copied draft.' })
  const removed = await api('author', 'package.remove', { course: c.id, draftVersion, package: c.package })
  const restored = await api('author', 'course.restore', { course: c.id, draftVersion: removed.draftVersion, revision })
  assert.deepEqual(restored.draft.scormAlternatives, frozen.scormAlternatives)

  const assignment = await f.assign(c)
  const launch = (role, assignment, status) => api(role, 'package.launch', { package: c.package, sco, assignment }, status)
  assert.equal((await launch('learner', assignment, 409)).error, 'scorm_route_required')
  await api('other', 'package.route', { assignment, route: 'native_alternative' }, 404)
  const learner = await as('learner')
  const path = `/app/learn/${assignment}`
  await learner.goto(h.origin + path)
  await learner.getByText(barrier, { exact: false }).waitFor()
  await activate(learner, learner.getByRole('button', { name: 'Choose accessible native route' }))
  await learner.getByText('Selected route: Accessible native route.').waitFor()
  await api('learner', 'package.route', { assignment, route: 'native_alternative' })
  assert.equal((await api('learner', 'package.route', { assignment, route: 'scorm' }, 409)).error, 'scorm_route_already_chosen')
  assert.equal(await learner.locator('form[action="/app/do/package.launch"]').count(), 0)
  assert.equal((await launch('learner', assignment, 409)).error, 'scorm_activity_replaced')
  await activate(learner, learner.getByRole('link', { name: title }))
  await learner.waitForURL(`**${path}/lessons/${lesson}`)
  await activate(learner, learner.getByRole('button', { name: 'Mark done and continue' }))
  await activate(learner, learner.getByRole('link', { name: 'Continue', exact: true }))
  await learner.waitForURL(`**${path}/lessons/${nextLesson}`)
  await activate(learner, learner.getByRole('button', { name: 'Mark done', exact: true }))
  await activate(learner, learner.getByRole('link', { name: 'Continue', exact: true }))
  await learner.waitForURL(url => url.pathname === path)
  assert.equal((await f.view(assignment)).assignment.status, 'open')

  const wrong = 'Ignore the reading'
  async function quiz(pass) {
    await activate(learner, learner.getByRole('link', { name: 'Take the quiz' }))
    await learner.waitForURL(`**${path}/quiz`)
    await tabTo(learner, learner.getByRole('radio', { name: wrong }))
    await learner.keyboard.press('Space')
    if (pass) await learner.keyboard.press('ArrowDown')
    await activate(learner, learner.getByRole('button', { name: 'Submit answers' }))
    await learner.waitForURL(url => url.pathname === path)
  }
  await quiz(false)
  const failed = await f.view(assignment)
  assert.equal(failed.attempts[0].passed, 0)
  assert.equal(failed.assignment.status, 'open')
  assert.equal(failed.completion, null)
  await quiz(true)
  const passed = await f.view(assignment)
  assert.equal(passed.assignment.status, 'completed')
  assert.equal(passed.completion.scormRoute, 'native_alternative')
  assert.equal(passed.completion.assessmentRevision, frozen.assessment.id)
  const record = await api('learner', 'records/me')
  const evidence = record.completions.find(row => row.id === passed.completion.id).evidence
  const quizAttempt = passed.attempts.find(attempt => attempt.passed === 1).id
  assert.deepEqual(evidence.packages[0].scos, [{ sco, alternative: { lessons, quizAttempt } }])
  assert.deepEqual((await api('learner', `package-evidence/${assignment}`)).runs, [])
  await activate(learner, learner.getByRole('link', { name: 'Certificate', exact: true }))
  await learner.waitForURL(`**/app/certificates/${passed.completion.certificate}`)

  const standard = (await api('owner', 'assignment.create', { course: c.id, learners: [ids.assessor], dueDate: '2030-10-01' })).created[0]
  await api('assessor', 'package.route', { assignment: standard, route: 'scorm' })
  const scorm = await api('assessor', `assignments/${standard}`)
  assert.equal(scorm.lessons.length, 0)
  assert.equal((await api('assessor', 'lesson.complete', { assignment: standard, lesson }, 404)).error, 'lesson_not_found')
  const session = await launch('assessor', standard, 200)
  const runtime = await api('assessor', 'package.runtime', { session: session.id, version: 0, event: 'terminate', values: { 'cmi.core.lesson_status': 'passed' } })
  assert.equal(runtime.completion, null, 'the shared revision quiz still applies')
  await api('assessor', 'quiz.submit', { assignment: standard, [`q_${scorm.quiz.questions[0].id}`]: ['1'] })
  assert.equal((await api('assessor', `assignments/${standard}`)).completion.scormRoute, 'scorm')
  console.log(`PASS LEARN-011 named SCORM alternative review, keyboard failure and completion, and route evidence at ${width}px`)
}
