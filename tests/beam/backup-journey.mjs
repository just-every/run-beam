// Populate a local installation through its public doors and run the same
// recovery checks as the browser journey, without its unrelated screen steps.
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { command, devKey, enter, serving } from './cli.mjs'
import { procedureV1 } from './fixtures.mjs'
import { restoreJourney } from './restore.mjs'

assert.equal(process.env.BEAM_TEST_CHECKOUT, '1', 'Use a disposable fresh git clone for this test')
const root = process.cwd()
await assert.rejects(access(join(root, '.dev.vars')), { code: 'ENOENT' }, 'The test needs an unconfigured clone')
const scratch = await mkdtemp(join(tmpdir(), 'beam-backup-journey-'))
const socket = createServer()
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
const port = socket.address().port
await new Promise(resolve => socket.close(resolve))
const origin = `http://127.0.0.1:${port}`
let server

async function form(path, cookie, fields) {
  const response = await fetch(origin + path, {
    method: 'POST', redirect: 'manual', headers: { cookie, origin }, body: new URLSearchParams(fields),
  })
  assert.equal(response.status, 303, path)
  assert.equal(new URL(response.headers.get('location'), origin).searchParams.get('error'), null, path)
}

async function api(cookie, path, body) {
  const response = await fetch(`${origin}/api/beam/${path}`, body === undefined ? { headers: { cookie } } : {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`)
  return response.json()
}

try {
  await mkdir(join(root, 'exports'), { recursive: true })
  await writeFile(join(root, 'exports/answers.json'), JSON.stringify({ OWNER_EMAIL: 'owner@example.test' }), { mode: 0o600 })
  await command(root, ['setup', '--answers', 'exports/answers.json', '--non-interactive', '--port', String(port)])
  server = await serving(root, 'dev', port)
  const key = await devKey(root)
  async function signIn(persona) {
    const session = await enter(origin, key, persona)
    assert.equal(session.status, 303, persona)
    return session.cookie
  }
  const owner = await signIn('owner')
  await form('/setup', owner, { confirm: 'yes' })
  const reviewer = (await api(owner, 'me')).id
  await api(owner, 'business.configure', { name: 'Harbour Physio', timezone: 'Australia/Sydney' })
  const source = await api(owner, 'source.create', {
    title: 'Opening procedure', licence: 'owned', licenceEvidence: 'Written by the employer',
    reviewer, provenance: 'Recovery test fixture', file: { filename: 'opening.txt', base64: Buffer.from(procedureV1).toString('base64') },
  })
  for (const persona of ['learner', 'author']) {
    const learner = await signIn(persona)
    const learnerId = (await api(learner, 'me')).id
    const course = await api(owner, 'course.create', { title: `Opening the clinic (${persona})`, reviewer })
    const lesson = await api(owner, 'course.lesson', {
      course: course.id, draftVersion: course.draftVersion, title: 'Opening steps', body: procedureV1, sources: [source.versionId],
    })
    const revision = await api(owner, 'course.submit', { course: course.id, draftVersion: lesson.draftVersion })
    await form('/app/do/revision.decide', owner, { revision: revision.id, decision: 'publish', returnTo: '/app/courses' })
    const { created: [assignment] } = await api(owner, 'assignment.create', { course: course.id, learners: [learnerId], dueDate: '2030-10-01' })
    const { lessons: [assignedLesson] } = await api(learner, `assignments/${assignment}`)
    await api(learner, 'lesson.complete', { assignment, lesson: assignedLesson.id })
    assert.equal((await api(learner, 'records/me')).completions.length, 1)
  }
  await server.stop()
  server = null
  await restoreJourney({ root, target: join(scratch, 'target'), port })
} finally {
  await server?.stop()
  await rm(scratch, { recursive: true, force: true })
}
