import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const name = 'beam://courses/{id}/revisions/{revision}'
const linkUris = result => result.content.filter(item => item.type === 'resource_link').map(item => item.uri)

export async function courseRevisionResources({ h, people, ids, publish }) {
  const course = await h.api('course.create', people.author, { title: 'Dispatch checks', reviewer: ids.reviewer })
  const lesson = await h.api('course.lesson', people.author, {
    course: course.id, draftVersion: course.draftVersion, title: 'Check the log', body: 'Check the dispatch log before loading.', sources: [],
  })
  const assessment = await h.api('course.assessment', people.author, {
    course: course.id, draftVersion: lesson.draftVersion, practicalInstructions: 'Demonstrate the dispatch check.', assessor: ids.manager,
  })
  const first = await h.api('course.submit', people.author, { course: course.id, draftVersion: assessment.draftVersion })
  const resourceUri = (revision, courseId = course.id) => `beam://courses/${courseId}/revisions/${revision}`
  const uri = resourceUri(first.id)
  const missing = resourceUri(randomUUID())

  async function client(cookie, version, path) {
    const { token } = await h.api('agent.issue', cookie, {})
    return async (method, params = {}, status = 200) => {
      const modern = version === '2026-07-28'
      const resourceName = params.uri ?? params.name
      const response = await h.fetch(path, { method: 'POST', headers: {
        accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`,
        'content-type': 'application/json', 'mcp-protocol-version': version,
        ...(modern ? { 'mcp-method': method, ...(resourceName ? { 'mcp-name': resourceName } : {}) } : {}),
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 'course-revision', method,
        params: modern ? { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version } } : params }) })
      assert.equal(response.status, status, method)
      return response.json()
    }
  }

  const author = await client(people.author, '2026-07-28', '/mcp')
  const reviewer = await client(people.reviewer, '2025-11-25', '/api/beam/mcp')
  const discovery = await author('server/discover')
  assert.ok(discovery.result.capabilities.resources)
  const templates = await author('resources/templates/list')
  assert.ok(templates.result.resourceTemplates.some(template => template.uriTemplate === name))
  const absent = await author('resources/read', { uri: missing })
  assert.equal(absent.error.data.code, 'resource_unavailable')
  assert.deepEqual(await author('resources/read', { uri }), absent)

  await publish(first.id)
  const list = await author('tools/call', { name: 'beam.courses.list', arguments: {} })
  assert.ok(linkUris(list.result).includes(uri))

  const changed = await h.api('course.details', people.author, {
    course: course.id, draftVersion: assessment.draftVersion, title: 'Updated dispatch checks',
  })
  const next = await h.api('course.submit', people.author, { course: course.id, draftVersion: changed.draftVersion })
  const courseDetail = () => author('tools/call', { name: 'beam.course.read', arguments: { id: course.id } })
  assert.deepEqual(linkUris((await courseDetail()).result), [uri])
  await publish(next.id)
  assert.deepEqual(linkUris((await courseDetail()).result).sort(), [resourceUri(next.id), uri].sort())

  const exact = await reviewer('tools/call', { name: 'beam.revision.read', arguments: { id: first.id } })
  assert.deepEqual(linkUris(exact.result), [uri])
  for (const [rpc, cookie] of [[author, people.author], [reviewer, people.reviewer]]) {
    const { result } = await rpc('resources/read', { uri })
    assert.equal(result.contents.length, 1)
    const [content] = result.contents
    assert.equal(content.uri, uri)
    assert.equal(content.mimeType, 'application/json')
    assert.equal(content._meta['com.runeditrun/untrusted'], true)
    const record = JSON.parse(content.text)
    assert.equal(record.revision.title, 'Dispatch checks')
    assert.equal(record.revision.state, 'superseded')
    assert.deepEqual(record, await h.api(`revisions/${first.id}`, cookie))
  }
  const listed = (await h.api('courses', people.author)).find(item => item.id !== course.id)
  assert.ok(listed)
  assert.deepEqual(await author('resources/read', { uri: resourceUri(first.id, listed.id) }), absent)

  const { roles } = await h.api('me', people.reviewer)
  await h.api('person.roles', people.owner, { member: ids.reviewer, roles: ['learner'] })
  try {
    await h.api(`revisions/${first.id}`, people.reviewer, undefined, 403)
    assert.deepEqual(await reviewer('resources/read', { uri }), await reviewer('resources/read', { uri: missing }))
    assert.deepEqual(await reviewer('resources/read', { uri }), absent)
  } finally {
    await h.api('person.roles', people.owner, { member: ids.reviewer, roles })
  }
}
