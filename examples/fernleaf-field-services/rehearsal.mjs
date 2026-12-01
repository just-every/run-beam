// Run from a disposable Beam checkout with its local dev server already running.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { devKey, enter } from '../../tests/beam/cli.mjs'

const [mode, address] = process.argv.slice(2)
assert.ok(['seed', 'check', 'reconnect'].includes(mode), 'Use seed, check or reconnect')
const origin = new URL(address)
assert.match(origin.origin, /^http:\/\/127\.0\.0\.1:\d+$/, 'Use the local dev origin')
assert.equal(origin.href, origin.origin + '/')
const key = await devKey(process.cwd())
const business = { name: 'Fernleaf Field Services', timezone: 'America/Los_Angeles' }
const theme = {
  primary: '#245840', accent: '#355c33', signinHeading: 'Fernleaf crew training',
  signinText: 'Sign in to find your crew checklists and refreshers.', senderName: business.name,
}
const crews = ['North Grounds', 'River Properties', 'East Enhancements']
const staff = [
  { name: 'Avery Chen', email: 'avery@fernleaf.example', crew: 'River Properties' },
  { name: 'Jordan Bell', email: 'jordan@fernleaf.example', crew: 'North Grounds' },
]
const title = 'Irrigation controller handoff'
const otherTitle = 'Dispatch handover'
const tag = 'irrigation'
const roleName = 'River training reports'
const pathName = 'River irrigation refresher'
const procedure = await readFile(new URL('controller-handoff.txt', import.meta.url))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

async function login(as) {
  const session = await enter(origin.origin, key, as)
  assert.equal(session.status, 303, 'Local sign-in must succeed')
  assert.ok(session.cookie, 'Local sign-in must return a session')
  return session.cookie
}

async function request(cookie, path, body, status = 200) {
  const headers = { cookie }
  if (body !== undefined) {
    headers.origin = origin.origin
    if (!(body instanceof FormData || body instanceof URLSearchParams)) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(body)
    }
  }
  const response = await fetch(new URL(path, origin), {
    method: body === undefined ? 'GET' : 'POST', headers, body, redirect: 'manual',
  })
  assert.equal(response.status, status, path)
  return response
}

const owner = await login('owner')
const json = async (path, body, cookie = owner, status = 200) =>
  (await request(cookie, `/api/beam/${path}`, body, status)).json()
const html = async (path, cookie = owner) => (await request(cookie, path)).text()

if (mode !== 'check') {
  const firstRun = await fetch(new URL('/setup', origin), {
    method: 'POST', redirect: 'manual',
    headers: { cookie: owner, origin: origin.origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'confirm=yes',
  })
  assert.ok([200, 303, 409].includes(firstRun.status), 'First-run confirmation must be available or complete')
}

if (mode === 'seed') {
  const me = await json('me')
  assert.equal(me.business, null, 'Seed only in a new, unconfigured test installation')
  await json('business.configure', business)
  await json('theme.save', theme)
  const teams = new Map()
  for (const name of crews) teams.set(name, (await json('team.create', { name })).id)
  const members = []
  for (const { name, email, crew } of staff) {
    members.push(await json('person.invite', { name, email, roles: ['learner'], teams: [teams.get(crew)] }))
  }
  const role = await json('role.save', { name: roleName, permissions: ['reports'], teams: [teams.get(staff[0].crew)] })
  await json('role.grant', { role: role.id, member: members[0].id })

  const upload = new FormData()
  for (const [field, value] of Object.entries({
    title, licence: 'owned', licenceEvidence: 'Written for this fictional training exercise.',
    reviewer: me.id, provenance: 'Fernleaf example procedure',
  })) upload.set(field, value)
  upload.set('file', new Blob([procedure], { type: 'text/plain' }), 'controller-handoff.txt')
  const { versionId } = await json('source.create', upload)
  const course = await json('course.create', { title, reviewer: me.id })
  const tagged = await json('course.catalog', { course: course.id, tags: tag })
  assert.deepEqual(tagged.tags, [tag])
  await json('course.create', { title: otherTitle, reviewer: me.id })
  const lesson = await json('course.lesson', {
    course: course.id, draftVersion: course.draftVersion, title: 'Record the handoff',
    body: procedure.toString('utf8'), sources: [versionId],
  })
  const revision = await json('course.submit', { course: course.id, draftVersion: lesson.draftVersion })
  const published = await request(owner, '/app/do/revision.decide', new URLSearchParams({
    revision: revision.id, decision: 'publish', reassignment: 'none', returnTo: `/app/revisions/${revision.id}`,
  }), 303)
  assert.equal(new URL(published.headers.get('location'), origin).searchParams.get('error'), null)

  const path = await json('path.create', { name: pathName, team: teams.get(staff[0].crew) })
  await json('path.revise', { path: path.id, courses: [course.id], dueAnchors: ['enrollment'], dueDays: ['7'], renewalDays: ['365'] })
  const { dues } = await json('path.preview', { path: path.id })
  assert.equal(dues.length, 1)
  assert.equal(dues[0].timezone, business.timezone)
  const { created: [assignment] } = await json('path.assign', { path: path.id })
  await json('assignment.create', { course: course.id, learners: [members[1].id], dueDate: dues[0].dueDate })
  const avery = await login(staff[0].email)
  const assigned = await json(`assignments/${assignment}`, undefined, avery)
  assert.equal(assigned.assignment.dueAt, dues[0].dueAt)
  const { completion } = await json('lesson.complete', { assignment, lesson: assigned.lessons[0].id }, avery)
  assert.ok(completion?.expiresAt, 'The path completion has a renewal date')
}

const ownerInfo = await json('me')
assert.deepEqual(ownerInfo.business, business)
const portal = await json('theme')
for (const [name, value] of Object.entries(theme)) assert.equal(portal[name], value, name)
const signin = await html('/signin', '')
assert.ok(signin.includes(business.name) && signin.includes(theme.signinHeading) && signin.includes(theme.signinText))
assert.ok(signin.includes('href="/beam-theme.css"'))
const style = await html('/beam-theme.css', '')
assert.ok(style.includes(`--rer-accent:${theme.primary}`))
const list = await json('people')
const crewIds = new Map(list.teams.map(team => [team.name, team.id]))
for (const crew of crews) assert.ok(crewIds.has(crew), crew)
const people = staff.map(({ email }) => {
  const person = list.members.find(member => member.email === email)
  assert.ok(person)
  return person
})
if (mode === 'reconnect') {
  for (const person of people) {
    assert.equal(person.status, null, 'An archive carries the staff record without its account')
    const invited = await json('person.access', { member: person.id, status: 'active' })
    assert.equal(invited.status, 'invited')
  }
}
const avery = await login(staff[0].email)
assert.deepEqual((await json('me', undefined, avery)).permissions, ['reports'])
const reports = await json('report', undefined, avery)
assert.ok(reports.rows.length > 0 && reports.rows.every(row => row.learner === people[0].id))
await json(`report?team=${crewIds.get(staff[1].crew)}`, undefined, avery, 403)
await json(`records/${people[1].id}`, undefined, avery, 404)
await request(avery, '/app/business', undefined, 403)
await request(avery, '/app/data-export.json', undefined, 403)
const csv = await html('/app/reports.csv', avery)
assert.ok(csv.includes(staff[0].name) && !csv.includes(staff[1].name))
assert.ok((await request(avery, '/app/reports.xlsx')).headers.get('content-type').includes('spreadsheet'))
const course = (await json('courses')).find(course => course.title === title)
assert.deepEqual(course.tags, [tag])
const filtered = await html(`/app/courses?tag=${tag}`)
assert.ok(filtered.includes(title) && !filtered.includes(otherTitle))
await json('assignment.create', { course: course.id, learners: [people[0].id] }, avery, 403)
const path = (await json('paths')).find(path => path.name === pathName)
assert.equal(path.requirements[0].dueAnchor, 'enrollment')
assert.equal(path.requirements[0].dueDays, 7)
assert.equal(path.requirements[0].renewalDays, 365)

const manifest = await (await request(owner, '/app/data-export.json')).json()
for (const table of Object.values(manifest.records)) {
  assert.equal(table.count, table.rows.length)
  assert.equal(table.sha256, digest(JSON.stringify(table.rows)))
}
const exportedCourse = manifest.records.beam_courses.rows.find(row => row.id === course.id)
assert.deepEqual(JSON.parse(exportedCourse.tags), [tag])
const completed = manifest.records.beam_completions.rows.find(row => row.learner_id === people[0].id)
assert.equal(completed.course_revision_id, course.publishedRevision)
assert.equal(completed.expires_at - completed.completed_at, 365 * 86_400_000)
const assigned = manifest.records.beam_assignments.rows.find(row => row.id === completed.assignment_id)
const parts = new Intl.DateTimeFormat('en', {
  timeZone: business.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
}).formatToParts(assigned.assigned_at)
const date = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
const due = new Date(Date.UTC(Number(date.year), Number(date.month) - 1, Number(date.day) + 7))
assert.equal(assigned.due_date, due.toISOString().slice(0, 10))
assert.ok(manifest.files.some(file => file.sha256 === digest(procedure)))
assert.ok(manifest.certificates.length, 'The interchange includes a certificate download')
for (const entry of [...manifest.files, ...manifest.certificates, ...manifest.signatures]) {
  assert.ok(entry.href.startsWith('/app/') && !entry.href.startsWith('//'))
  const bytes = Buffer.from(await (await request(owner, entry.href)).arrayBuffer())
  assert.equal(bytes.length, entry.size, entry.href)
  assert.equal(digest(bytes), entry.sha256, entry.href)
}
console.log('Fernleaf business, theme, course tag filter, due and renewal rules, scoped reports, manifest and file digests passed.')
