// Run in a disposable fresh clone with its pinned dependencies installed.
import assert from 'node:assert/strict'
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { chromium } from '@playwright/test'
import { command, devKey, enter, serving } from './cli.mjs'

assert.equal(process.env.BEAM_TEST_CHECKOUT, '1', 'Set BEAM_TEST_CHECKOUT=1 only in a disposable fresh git clone')
await assert.rejects(access('.dev.vars'), { code: 'ENOENT' })

const root = process.cwd()
const socket = createServer()
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
const port = socket.address().port
await new Promise(resolve => socket.close(resolve))
const origin = `http://127.0.0.1:${port}`
const appName = 'Northline Bicycle Repair'
const offerDescription = 'We inspect the rim tape, valve and tyre bead for wear before replacing the tube. '.repeat(8).trim()
const company = {
  name: 'Northline Bicycle Repair and Commuter Cycle Maintenance Cooperative of the Front Range',
  timeZone: 'America/Denver',
  locale: 'en-US',
  currency: 'USD',
  email: 'hello@northline.example',
  about: 'We help Denver riders keep everyday bicycles safe and reliable.',
  offers: [{ name: 'Flat repair', description: offerDescription }, { name: 'Commuter tune-ups' }],
  people: [{ name: 'Casey Jordan', email: 'casey@northline.example' }],
  hours: { sat: '09:00-17:00' },
}
const ownerEmail = 'learning@northline.example'
const course = 'first-run-onboarding'
const companyDraftTitle = `Getting started at ${company.name}`
const ownerDraftTitle = 'Northline staff orientation'
const dueDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10)

await mkdir('exports', { recursive: true })
const answers = 'exports/company-answers.json'
const setup = (refuse = false) => command(root, ['setup', '--answers', answers, '--non-interactive', '--port', String(port)], { extraEnv: { CI: 'true' }, refuse })
const saveAnswers = (input) => writeFile(answers, JSON.stringify({ OWNER_EMAIL: ownerEmail, company, ...input }), { mode: 0o600 })

async function app(path, { cookie, body, form } = {}) {
  const headers = cookie ? { cookie } : {}
  if (body || form) headers.origin = origin
  if (body) headers['content-type'] = 'application/json'
  return fetch(origin + path, { headers, redirect: 'manual', ...(body || form ? { method: 'POST', body: form ? new URLSearchParams(form) : JSON.stringify(body) } : {}) })
}

async function api(path, cookie, body, status = 200) {
  const result = await app(`/api/beam/${path}`, { cookie, body })
  assert.equal(result.status, status, path)
  return result.json()
}

async function session(as) {
  const result = await enter(origin, await devKey(root), as)
  assert.equal(result.status, 303, as)
  assert.ok(Boolean(result.cookie), as)
  return result.cookie
}

async function verifyDraft(cookie) {
  const settings = (await api('me', cookie)).business
  const courses = await api('courses', cookie)
  assert.equal(courses.length, 1)
  const draft = await api(`courses/${course}`, cookie)
  const events = (await api('audit?category=content', cookie)).events.filter(event => event.action === 'course.first_run')
    .concat((await api('audit?category=access', cookie)).events.filter(event => event.action === 'business.first_run'))
  assert.deepEqual(events.map(event => event.actor), ['installer', 'installer'])
  assert.equal(draft.publishedRevision, null)
  assert.deepEqual(draft.revisions, [])
  return { settings, draft, events }
}

let server
try {
  await saveAnswers({})
  assert.ok(/APP_NAME.*80.*company\.name/.test(await setup(true)), 'Long names need a shorter APP_NAME')
  await saveAnswers({ APP_NAME: appName, company: { ...company, timeZone: '+05:30' } })
  assert.ok(/company\.timeZone.*IANA/.test(await setup(true)), 'Fixed offsets need a named time zone')
  await saveAnswers({ APP_NAME: appName, company: { ...company, offers: [{ name: 'Flat repair', description: 'Maintenance. '.repeat(4200) }] } })
  assert.ok(/company\.offers.*50,000/.test(await setup(true)), 'An oversized lesson needs shorter offer descriptions')
  await assert.rejects(access('.dev.vars'), { code: 'ENOENT' })
  await saveAnswers({ APP_NAME: appName })
  assert.ok((await setup()).includes('RER_SETUP_READY'), 'Company setup reached readiness')
  console.log('rer setup --answers: RER_SETUP_READY')
  const branding = await readFile('src/branding.json', 'utf8')
  const config = await readFile('src/first-run.json', 'utf8')
  assert.deepEqual(JSON.parse(branding), {
    name: appName, primaryColor: '#191D29', timeZone: company.timeZone,
    locale: company.locale, currency: company.currency, contact: { email: company.email },
  })
  assert.equal(JSON.parse(config).content.people, undefined)
  assert.equal(JSON.parse(config).content.hours, undefined)
  const clientAssets = (await readdir('dist/client/assets')).filter(path => /\.js(?:\.map)?$/.test(path))
  assert.ok(clientAssets.length > 0)
  const privateAnswers = [ownerEmail, company.email, company.about, offerDescription, company.people[0].email]
  for (const path of clientAssets) {
    const asset = await readFile(`dist/client/assets/${path}`, 'utf8')
    assert.ok(privateAnswers.every(value => !asset.includes(value)), 'The browser bundle must keep contact metadata and draft inputs private')
  }

  server = await serving(root, 'dev', port)
  assert.ok(server.output().includes(`RER_SIGNED_IN ${ownerEmail}`))
  const lobby = await (await app('/')).text()
  assert.ok(lobby.includes(appName))
  assert.match(lobby, /href="\/signin"/)
  assert.doesNotMatch(lobby, /href="\/setup"|learning@northline|Casey Jordan|Flat repair/)
  assert.equal((await app('/api/beam/courses')).status, 401)
  console.log('The public lobby uses the application brand and links to sign-in without exposing the owner or draft.')

  const ownerEntry = server.open()
  assert.ok(Boolean(ownerEntry), 'rer dev must provide a local owner entry')
  const browser = await chromium.launch({ headless: true, args: ['--use-mock-keychain', '--password-store=basic'] })
  try {
    const page = await browser.newPage()
    try {
      await page.goto(ownerEntry, { waitUntil: 'commit' })
      await page.waitForURL(url => ['/setup', '/app/manage'].includes(url.pathname))
      assert.equal(new URL(page.url()).pathname, '/setup', 'Company answers still require owner confirmation')
      await page.getByRole('checkbox', { name: /confirm this owner account/i }).check()
      await page.getByRole('button', { name: 'Finish setup' }).click()
      await page.waitForURL(origin + '/app/manage')
    } catch {
      assert.fail('The local owner link did not open Manage training')
    }
    await page.getByRole('heading', { name: 'Manage training' }).waitFor()
    await page.getByRole('heading', { name: 'Onboarding draft' }).waitFor()
    await page.getByRole('link', { name: companyDraftTitle }).click()
    await page.getByRole('heading', { name: companyDraftTitle }).waitFor()
    const welcome = page.locator('summary').filter({ hasText: /^1\. Welcome and what we do$/ })
    await welcome.click()
    const lesson = page.locator('details').filter({ has: welcome })
    assert.match(await lesson.getByLabel('Lesson text', { exact: true }).inputValue(), /Denver riders[\s\S]*Flat repair[\s\S]*Commuter tune-ups/)
  } finally {
    await browser.close()
  }

  let owner = await session('owner')
  const seeded = await verifyDraft(owner)
  assert.deepEqual(seeded.settings, { name: company.name, timezone: company.timeZone })
  assert.equal(seeded.draft.title, companyDraftTitle)
  assert.match(seeded.draft.draft.lessons[0].body, /Denver riders[\s\S]*Flat repair[\s\S]*Commuter tune-ups/)
  assert.ok(seeded.draft.draft.lessons[0].body.includes(offerDescription), 'The full offer description is in the editable draft')
  assert.equal(seeded.draft.reviewer, (await api('me', owner)).id)
  assert.deepEqual((await api('members', owner)).map(member => member.id), [seeded.draft.reviewer])
  console.log('RER_OPEN: confirmed owner, then Manage training → Onboarding draft → Getting started at Northline Bicycle Repair. The Welcome lesson describes Denver bicycle maintenance, flat repair and commuter tune-ups.')

  let learner = await session('learner')
  const learning = await (await app('/app', { cookie: learner })).text()
  assert.ok(!learning.includes(companyDraftTitle))
  await api(`courses/${course}`, learner, undefined, 403)
  const learnerId = (await api('me', learner)).id
  await api('assignment.create', owner, { course, learners: [learnerId], dueDate }, 409)

  await api('business.configure', owner, { name: 'Northline Workshop', timezone: 'America/Phoenix' })
  await api('course.details', owner, { course, draftVersion: seeded.draft.draftVersion, title: ownerDraftTitle, summary: seeded.draft.draft.summary })
  const edited = await verifyDraft(owner)
  await server.stop()
  server = null
  assert.ok((await setup()).includes('RER_SETUP_READY'), 'Second setup reached readiness')
  assert.equal(await readFile('src/branding.json', 'utf8'), branding)
  assert.equal(await readFile('src/first-run.json', 'utf8'), config)

  server = await serving(root, 'dev', port)
  owner = await session('owner')
  learner = await session('learner')
  assert.deepEqual(await verifyDraft(owner), edited)
  console.log('Second setup preserved the files, owner-edited settings and draft, and both audit events.')

  const revision = await api('course.submit', owner, { course, draftVersion: edited.draft.draftVersion })
  await api('revision.decide', owner, { revision: revision.id, decision: 'publish' }, 403)
  const publish = await app('/app/do/revision.decide', { cookie: owner, form: { revision: revision.id, decision: 'publish' } })
  assert.equal(publish.status, 303)
  const { created: [assignment] } = await api('assignment.create', owner, { course, learners: [learnerId], dueDate })
  assert.match(await (await app('/app', { cookie: learner })).text(), /Northline staff orientation/)
  const assigned = await api(`assignments/${assignment}`, learner)
  assert.equal(assigned.assignment.revision, revision.id)
  const lesson = assigned.lessons[0].id
  assert.match(await (await app(`/app/learn/${assignment}/lessons/${lesson}`, { cookie: learner })).text(), /Denver riders/)
  await api('lesson.complete', learner, { assignment, lesson })
  const learnerRecord = await api('records/me', learner)
  assert.equal(learnerRecord.completions[0].revision, revision.id)
  assert.ok(Boolean(learnerRecord.completions[0].certificate))
  console.log('Staff /app: “My learning” · “Northline staff orientation” after human publication and assignment. Lesson completion issued a revision-bound certificate.')
} finally {
  await server?.stop()
}
