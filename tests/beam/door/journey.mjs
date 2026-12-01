import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { installation, nativeHttp } from './native.mjs'
import { refreshReviewer } from './reviewer.mjs'

const code = answer => answer.result?._meta?.['com.runeditrun/error']?.code ?? answer.body?.error?.data?.code
function completed(answer) {
  assert.equal(answer.status, 200)
  assert.equal(answer.result?.isError, false)
  assert.ok(answer.result?.structuredContent)
  return answer.result.structuredContent
}

/** Native revisions and local grants stay authoritative alongside Business policy. */
export default async function nativeJourney(context) {
  const { request, origin, tool } = context, http = nativeHttp(context)
  const person = await http.api('me')
  const args = { title: 'Sierra Lakes revised dispatch preparation', reviewer: person.id, folder: 'Dispatch operations', idempotency_key: randomUUID() }
  const created = completed(await tool('beam.course.create', args))
  assert.deepEqual(completed(await tool('beam.course.create', args)), created)
  assert.equal(code(await tool('beam.course.create', { ...args, title: 'Changed retained preparation' })), 'idempotency_conflict')
  assert.equal(code(await tool('beam.course.create', { ...args, folder: 'Different folder' })), 'idempotency_conflict')
  const before = completed(await tool('beam.course.read', { id: created.id }))
  assert.equal(before.catalog.folder, args.folder)
  const edit = { course: created.id, draftVersion: before.draftVersion, title: 'Sierra Lakes dispatch handover', expected_revision: before.draftVersion, idempotency_key: randomUUID() }
  assert.equal(code(await tool('beam.course.save_details', { ...edit, expected_revision: before.draftVersion - 1 })), 'revision_conflict')
  assert.deepEqual(completed(await tool('beam.course.read', { id: created.id })), before)
  const changed = completed(await tool('beam.course.save_details', edit))
  assert.equal(changed.draftVersion, before.draftVersion + 1)
  assert.equal(code(await tool('beam.revision.publish', { revision: created.id })), 'tool_not_found')
  assert.equal(completed(await tool('beam.course.read', { id: created.id })).publishedRevision, null)

  const grant = await http.api('app.issue', { name: 'Sierra Lakes permitted material reader', audience: 'mcp', tools: ['search_material'] })
  let sequence = 0
  const call = async (method, params) => {
    const response = await request(new URL('/mcp', origin).href, { method: 'POST', headers: {
      authorization: `Bearer ${grant.token}`, 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }) })
    return { status: response.status, body: await response.json() }
  }
  const scoped = await call('tools/call', { name: 'beam.material.search', arguments: { query: 'Sierra Lakes' } })
  assert.equal(scoped.status, 200)
  assert.equal(scoped.body.result.isError, false)
  const refused = await call('tools/call', { name: 'beam.report.read', arguments: {} })
  assert.equal(refused.status, 403)
  assert.equal(refused.body.error.data.code, 'insufficient_scope')
  await http.api('app.revoke', { credential: grant.id })
  assert.equal((await call('tools/list', {})).status, 401)
  assert.equal(completed(await tool('beam.course.read', { id: created.id })).draftVersion, changed.draftVersion)

  // A separate sponsor is natively inadmissible while terminated. Explicit
  // access removal then revokes their old credential even after reactivation.
  const state = installation(origin)
  const reviewer = nativeHttp({ ...context, cookie: state.reviewer.cookie })
  const credential = await reviewer.api('agent.issue', {})
  const reviewerCall = () => request(new URL('/mcp', origin).href, { method: 'POST', headers: {
    authorization: `Bearer ${credential.token}`, 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 'reviewer-admission', method: 'tools/call', params: { name: 'beam.identity.read', arguments: {} } }) })
  const admitted = await reviewerCall()
  assert.equal(admitted.status, 200)
  assert.equal((await admitted.json()).result.isError, false)
  await http.api('person.directory', { member: state.reviewer.id, employment: 'terminated' })
  try {
    const inactive = await reviewerCall()
    assert.equal(inactive.status, 401)
    await inactive.body?.cancel()
    assert.equal((await http.api(`courses/${created.id}`)).draftVersion, changed.draftVersion)
  } finally {
    await http.api('person.directory', { member: state.reviewer.id, employment: 'active' })
  }
  await http.api('person.access', { member: state.reviewer.id, status: 'inactive' })
  const revoked = await reviewerCall()
  assert.equal(revoked.status, 401)
  await revoked.body?.cancel()
  await http.api('person.access', { member: state.reviewer.id, status: 'active' })
  const old = await reviewerCall()
  assert.equal(old.status, 401)
  await old.body?.cancel()
  state.reviewer.cookie = await refreshReviewer(origin)
}
