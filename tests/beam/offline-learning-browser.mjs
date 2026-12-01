import assert from 'node:assert/strict'
import { fixture } from './regression-fixture.mjs'

const { chromium } = await import(process.env.BEAM_PLAYWRIGHT_MODULE || '@playwright/test')
const passphrase = 'lesson copy on my device'
const privateText = 'Record the clean probe reading before opening.'

async function assignedCourse(f, title, { timed = false } = {}) {
  const course = await f.api('author', 'course.create', { title, reviewer: f.ids.reviewer })
  let draftVersion = course.draftVersion
  const edit = async (action, fields) => {
    draftVersion = (await f.api('author', action, { course: course.id, draftVersion, ...fields })).draftVersion
  }
  await edit('course.lesson', { title: 'Cold room procedure', body: privateText, sources: [] })
  await edit('course.lesson', { title: 'Opening checklist', body: 'Check the seals every morning.', sources: [] })
  await edit('course.question', { prompt: 'Which probe?', choices: 'Clean probe\nUsed probe', correct: '1', points: 2 })
  await edit('course.question', { prompt: 'When are the seals checked?', choices: 'Every morning\nOnce a month', correct: '1' })
  await edit('course.assessment', { passPercent: 60, maxAttempts: 2, ...(timed ? { timeLimitMinutes: 10 } : {}) })
  const revision = (await f.api('author', 'course.submit', { course: course.id, draftVersion })).id
  await f.publish(revision)
  return { ...course, title, revision, assignment: await f.assign(course) }
}

const clock = Date.now()
const f = await fixture({ clock })
let browser
try {
  browser = await chromium.launch({ headless: true, args: ['--use-mock-keychain', '--password-store=basic', '--ignore-certificate-errors'] })
  const context = await browser.newContext({ viewport: { width: 390, height: 850 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true })
  const cookiesFor = role => f.cookies[role].split('; ').map(cookie => {
    const at = cookie.indexOf('=')
    return { name: cookie.slice(0, at), value: cookie.slice(at + 1), url: f.h.origin }
  })
  await context.addCookies(cookiesFor('learner'))
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const unlock = async (phrase = passphrase) => {
    await page.getByLabel('Offline passphrase', { exact: true }).fill(phrase)
    await page.getByRole('button', { name: 'Unlock offline copy' }).click()
  }
  const download = async course => {
    await page.goto(`${f.h.origin}/app/learn/${course.assignment}`)
    await page.getByLabel('Offline passphrase', { exact: true }).fill(passphrase)
    const manifest = page.waitForResponse(response => response.url().endsWith('/api/beam/offline.download'))
    await page.getByRole('button', { name: 'Download for offline' }).click()
    const response = await manifest
    assert.equal(response.status(), 200)
    const downloaded = await response.json()
    await page.getByRole('link', { name: 'Open offline copy' }).click()
    await page.waitForURL(`**/app/offline/${course.assignment}?*`)
    return downloaded
  }
  const queueCourse = async () => {
    await unlock()
    await page.getByText(privateText, { exact: true }).waitFor()
    const first = page.getByRole('heading', { name: 'Cold room procedure' }).locator('..').getByRole('button', { name: 'Mark lesson done' })
    await first.click()
    await first.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'Mark lesson done' }).click()
    await page.getByLabel('Clean probe', { exact: true }).check()
    await page.getByLabel('Once a month', { exact: true }).check()
    await page.getByRole('button', { name: 'Queue quiz answers' }).click()
    await page.getByText('Quiz answers queued for Beam to score.').waitFor()
  }
  const sync = async () => {
    const request = page.waitForRequest(request => request.url().endsWith('/api/beam/offline.sync'))
    await page.getByRole('button', { name: 'Sync offline work' }).click()
    return (await request).postDataJSON()
  }

  const course = await assignedCourse(f, 'Cold room safety')
  const manifest = await download(course)
  assert.equal(manifest.quiz.questions.length, 2)
  assert.ok(manifest.quiz.questions.every(question => !Object.hasOwn(question, 'correct')))
  const otherDownload = await f.request('/api/beam/offline.download', { role: 'other', body: { assignment: course.assignment } })
  assert.equal(otherDownload.status, 404)
  assert.equal(otherDownload.data.error, 'not_found')
  assert.equal(await page.evaluate(async ({ assignment, privateText }) => {
    const db = await new Promise(resolve => {
      const request = indexedDB.open('beam-offline-learning', 1)
      request.onsuccess = () => resolve(request.result)
    })
    const record = await new Promise(resolve => {
      const request = db.transaction('copies').objectStore('copies').get(assignment)
      request.onsuccess = () => resolve(request.result)
    })
    db.close()
    const cached = await caches.open((await caches.keys()).find(name => name.startsWith('beam-offline-shell-')))
    const bodies = await Promise.all((await cached.keys()).map(async request => (await cached.match(request)).text()))
    return record.cipher instanceof ArrayBuffer && !('manifest' in record) &&
      !new TextDecoder().decode(record.cipher).includes(privateText) && bodies.every(body => !body.includes(privateText))
  }, { assignment: course.assignment, privateText }), true)

  await context.setOffline(true)
  await page.reload()
  await unlock('the wrong offline passphrase')
  await page.getByText('Could not unlock this copy.', { exact: false }).waitFor()
  assert.equal(await page.getByText(privateText, { exact: true }).count(), 0)
  await queueCourse()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.reload()
  await unlock()
  await page.getByText('Quiz answers queued for Beam to score.').waitFor()
  let view = await f.view(course.assignment)
  assert.deepEqual([view.lessonsComplete, view.attempts.length, view.completion], [false, 0, null])
  await context.setOffline(false)
  const submission = await sync()
  const [overlapping] = await Promise.all([
    f.api('learner', 'offline.sync', submission),
    page.getByText('Beam scored your quiz 2 of 3.').waitFor(),
  ])
  await page.getByText('Beam recorded your completion.').waitFor()
  const [replay, parallelReplay] = await Promise.all([1, 2].map(() => f.api('learner', 'offline.sync', submission)))
  assert.equal(replay.replayed && parallelReplay.replayed, true)
  assert.equal(overlapping.attempt.id, replay.attempt.id)
  assert.equal(parallelReplay.attempt.id, replay.attempt.id)
  assert.equal((await f.api('learner', 'offline.sync', { ...submission, answers: {} }, 409)).error, 'offline_submission_conflict')
  assert.equal((await f.api('other', 'offline.sync', submission, 404)).error, 'not_found')
  view = await f.view(course.assignment)
  assert.deepEqual(view.attempts.map(attempt => [attempt.id, attempt.score, attempt.maxScore]), [[replay.attempt.id, 2, 3]])
  assert.equal(view.lessonsComplete, true)
  assert.equal(view.completion.revision, course.revision)
  assert.deepEqual((await f.api('learner', 'records/me')).completions.filter(row => row.course === course.id).map(row => row.id), [replay.completion])
  await context.clearCookies()
  await context.addCookies(cookiesFor('other'))
  await page.reload()
  await unlock()
  await page.getByText('Sign in as the learner who downloaded this copy to open or sync it.').waitFor()
  assert.equal(await page.getByText(privateText, { exact: true }).count(), 0)
  await context.clearCookies()
  await context.addCookies(cookiesFor('learner'))

  const changed = await assignedCourse(f, 'Revised opening checklist')
  const changedManifest = await download(changed)
  await context.setOffline(true)
  await page.reload()
  await queueCourse()
  const draft = await f.api('author', `courses/${changed.id}`)
  await f.api('author', 'course.lesson', { course: changed.id, draftVersion: draft.draftVersion, title: 'New safety check', body: 'Check the lock.', sources: [] })
  const revision = await f.nextRevision(changed)
  await f.publish(revision, { reassignment: 'open' })
  await context.setOffline(false)
  await page.getByText('This assignment moved to a different revision.', { exact: false }).waitFor()
  assert.equal(await page.getByText(privateText, { exact: true }).count(), 0)
  const stale = {
    ticket: changedManifest.ticket,
    lessons: changedManifest.lessons.map(lesson => lesson.id),
    answers: Object.fromEntries(changedManifest.quiz.questions.map(question => [question.id, ['0']])),
  }
  assert.equal((await f.api('learner', 'offline.sync', stale, 409)).error, 'offline_revision_changed')
  const current = (await f.api('learner', 'records/me')).assignments.find(row => row.course === changed.id && row.status === 'open')
  assert.notEqual(current.id, changed.assignment)
  for (const assignment of [changed.assignment, current.id]) {
    view = await f.view(assignment)
    assert.deepEqual([view.lessons.some(lesson => lesson.completed), view.attempts.length, view.completion], [false, 0, null])
  }

  const limited = await assignedCourse(f, 'Time-limited access')
  const window = await f.api('owner', 'assignment.window', { assignment: limited.assignment, kind: 'after_enrolment', closeDays: 2 })
  const limitedManifest = await download(limited)
  assert.equal(limitedManifest.expiresAt, window.closesAt)
  await context.setOffline(true)
  await page.reload()
  await queueCourse()
  const pastDate = days => new Date(clock - days * 86_400_000).toISOString().slice(0, 10)
  await f.api('owner', 'assignment.window', { assignment: limited.assignment, kind: 'dates', openDate: pastDate(3), closeDate: pastDate(2) })
  await context.setOffline(false)
  await page.getByText('Access to this assignment has ended.').waitFor()
  assert.equal(await page.getByText(privateText, { exact: true }).count(), 0)
  await context.setOffline(true)
  await page.reload()
  await unlock()
  await page.getByText('Reconnect to check access to this copy.').waitFor()
  assert.equal(await page.getByText(privateText, { exact: true }).count(), 0)
  await context.setOffline(false)
  await page.reload()
  await unlock()
  await page.getByText('Access to this assignment has ended.').waitFor()
  const refused = await f.api('learner', 'offline.sync', { ticket: limitedManifest.ticket, lessons: limitedManifest.lessons.map(lesson => lesson.id) }, 403)
  assert.equal(refused.error, 'access_ended')
  view = await f.view(limited.assignment)
  assert.deepEqual([view.lessonsComplete, view.attempts.length, view.completion], [false, 0, null])
  await f.api('manager', 'access.extend', { assignment: limited.assignment, days: 3, reason: 'Give the learner time to reconnect.' })
  await unlock()
  await page.getByText('Quiz answers queued for Beam to score.').waitFor()
  await sync()
  await page.getByText('Beam recorded your completion.').waitFor()

  const timed = await assignedCourse(f, 'Timed check', { timed: true })
  const timedManifest = await download(timed)
  await context.setOffline(true)
  await page.reload()
  await unlock()
  await page.getByText('The timed quiz requires a connection. Its clock starts on Beam.').waitFor()
  assert.equal(await page.getByRole('button', { name: 'Queue quiz answers' }).count(), 0)
  assert.equal((await f.api('learner', 'offline.sync', { ticket: timedManifest.ticket, lessons: [], answers: {} }, 409)).error, 'offline_quiz_unavailable')
  await page.getByRole('button', { name: 'Mark lesson done' }).first().click()
  await context.setOffline(false)
  await sync()
  await page.getByText('Offline work synced with Beam.').waitFor()
  view = await f.view(timed.assignment)
  assert.deepEqual([view.lessons.filter(lesson => lesson.completed).length, view.attempts.length, view.completion], [1, 0, null])

  const later = clock + 31 * 86_400_000
  await context.setOffline(true)
  await page.clock.setFixedTime(new Date(later))
  await page.reload()
  await unlock()
  await page.getByText('This copy has expired.', { exact: false }).waitFor()
  assert.equal(await page.getByText(privateText, { exact: true }).count(), 0)
  await f.h.setClock(later)
  f.cookies.learner = await f.h.signIn('learner@example.test')
  assert.equal((await f.api('learner', 'offline.sync', { ticket: timedManifest.ticket, lessons: [timedManifest.lessons[0].id] }, 409)).error, 'offline_download_expired')
  assert.deepEqual(errors, [])
  console.log('PASS LEARN-005 mobile offline download, airplane-mode reload, server scoring, replay, revision conflict, account isolation, access windows and expiry')
} finally {
  await browser?.close()
  await f.h.close()
}
