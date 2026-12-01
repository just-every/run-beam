import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { futureDay } from './native.mjs'

export async function enrollmentCheck({ api, h, cookies, ids, team, course, nextRevision, publish }) {
  const name = 'beam.enrollment.assign_team'
  const dedicated = await team('MCP enrollment team', [ids.learner])
  const outside = await api('owner', 'team.create', { name: 'Other enrollment team' })
  await api('owner', 'team.members', { team: outside.id, members: [ids.assessor] })
  const training = await course('MCP enrollment procedure')
  const { token } = await api('manager', 'agent.issue', {})
  const args = { team: dedicated, course: training.id, dueDate: futureDay(21), dueTime: '09:15', timezone: 'America/Chicago' }
  let sequence = 0
  const call = async (method, params) => {
    const response = await h.fetch('/mcp', { method: 'POST', headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }) })
    assert.equal(response.status, 200)
    return (await response.json()).result
  }
  const tool = arguments_ => call('tools/call', { name, arguments: arguments_ })
  const error = result => result._meta['com.runeditrun/error']
  const rows = async role => (await api(role, 'records/me')).assignments.filter(row => row.course === training.id)
  const decide = async ({ id, revision, summary_sha256 }, role = 'owner') => {
    const response = await h.raw(`/agents/api/approvals/${id}/approve`, { cookie: cookies[role], body: { revision, summary_sha256 } })
    assert.equal(response.status, role === 'owner' ? 200 : 403)
    return (await response.json()).approval
  }
  const hold = async fields => {
    const request = { ...fields, idempotency_key: randomUUID() }
    const { code, approval: handle } = error(await tool(request))
    assert.equal(code, 'approval_required')
    const response = await h.raw(`/agents/api/approvals/${handle.id}`, { cookie: cookies.owner })
    assert.equal(response.status, 200)
    return { request, handle, ...(await response.json()) }
  }

  const document = { schema: 'rer-agent-policy/1', catalogue: 'rer-agent-classes/1', spend: { none: true },
    rules: [{ id: 'ask-before-enrolling', class: '*', do: 'approval', approver: ['role:owner'], wait: 'P1D' }] }
  const policy = await h.raw('/agents/api/policy', { cookie: cookies.owner, method: 'PUT', body: { document } })
  assert.equal(policy.status, 200)
  try {
    assert.ok((await call('tools/list', {})).tools.some(tool => tool.name === name))
    assert.equal(error(await tool({ ...args, team: outside.id, idempotency_key: randomUUID() })).code, 'learner_outside_your_team')
    const stale = error(await tool({ ...args, expected_revision: randomUUID(), idempotency_key: randomUUID() }))
    assert.deepEqual([stale.code, stale.current_revision], ['revision_conflict', training.revision])

    const first = await hold(args)
    assert.equal(first.approval.classes[0].facts.measure, 1)
    const page = await h.raw(new URL(first.handle.url).pathname, { cookie: cookies.owner })
    assert.equal(page.status, 200)
    const html = await page.text()
    for (const text of [ids.learner, training.revision, args.dueDate, args.dueTime, args.timezone]) assert.ok(html.includes(text))
    assert.deepEqual(await rows('learner'), [])
    await decide(first.approval, 'manager')

    // A replacement with the same headcount needs a new decision.
    await api('owner', 'team.members', { team: dedicated, members: [ids.assessor] })
    const staleRoster = await decide(first.approval)
    assert.deepEqual([staleRoster.state, staleRoster.code], ['refused', 'approval_evidence_changed'])
    assert.deepEqual(await rows('learner'), [])
    assert.deepEqual(await rows('assessor'), [])

    // A new published revision also invalidates an outstanding approval.
    const second = await hold(args)
    const revision = await nextRevision(training)
    await publish(revision)
    const staleRevision = await decide(second.approval)
    assert.deepEqual([staleRevision.state, staleRevision.code], ['refused', 'approval_evidence_changed'])
    assert.deepEqual(await rows('assessor'), [])

    const glossary = await api('author', 'glossary.save', { course: training.id, locale: 'es-US', terms: [{ source: 'procedure', target: 'procedimiento' }] })
    await api('owner', 'glossary.approve', { glossary: glossary.id, confirm: true })
    const { template } = await api('author', `course-locales/${training.id}`)
    template.title = 'Procedimiento de equipo'
    const translation = await api('author', 'locale.prepare', { course: training.id, baseRevision: revision, locale: 'es-US', glossary: glossary.id, draft: template })
    await api('author', 'locale.submit', { translation: translation.id, version: 1 })
    const translationReview = await h.submit('locale.approve', cookies.owner, { translation: translation.id, version: 1, glossaryReviewed: 'yes', correctnessReviewed: 'yes' })
    assert.equal(translationReview.searchParams.get('error'), null)
    const localized = (await api('author', `course-locales/${training.id}`)).translations.find(row => row.id === translation.id).revision_id
    assert.ok(localized)
    const beforeLanguageChange = await hold(args)
    await api('owner', 'language.default', { kind: 'team', scope: dedicated, language: 'es-US' })
    const staleLanguage = await decide(beforeLanguageChange.approval)
    assert.deepEqual([staleLanguage.state, staleLanguage.code], ['refused', 'approval_evidence_changed'])
    assert.deepEqual(await rows('assessor'), [])

    const defaultDeadline = await hold({ team: dedicated, course: training.id, dueDate: args.dueDate })
    await api('owner', 'business.configure', { name: 'Regression training', timezone: 'America/Los_Angeles' })
    const staleDeadline = await decide(defaultDeadline.approval)
    assert.deepEqual([staleDeadline.state, staleDeadline.code], ['refused', 'approval_evidence_changed'])
    assert.deepEqual(await rows('assessor'), [])

    const fresh = await hold({ ...args, expected_revision: revision })
    assert.equal((await decide(fresh.approval)).state, 'executed')
    const { created, kept } = (await tool(fresh.request)).structuredContent
    assert.equal(created.length, 1)
    assert.deepEqual(kept, [])
    const [assignment] = await rows('assessor')
    const detail = (await api('assessor', `assignments/${assignment.id}`)).assignment
    assert.deepEqual([detail.id, detail.learner, detail.assignedBy, detail.revision, detail.dueDate, detail.dueTime, detail.timezone],
      [created[0], ids.assessor, ids.manager, localized, args.dueDate, args.dueTime, args.timezone])
    assert.deepEqual(await rows('learner'), [])
    assert.equal(error(await tool({ ...fresh.request, dueDate: futureDay(22) })).code, 'idempotency_conflict')

    const alreadyOpen = await hold({ ...args, dueDate: futureDay(23) })
    assert.equal((await decide(alreadyOpen.approval)).state, 'executed')
    assert.deepEqual((await tool(alreadyOpen.request)).structuredContent, { created: [], kept: [`${ids.assessor}:${training.id}`] })
    assert.deepEqual((await rows('assessor')).map(row => [row.id, row.dueDate]), [[created[0], args.dueDate]])

    const audit = (await api('owner', `audit?q=${created[0]}`)).events.find(event => event.action === 'assignment.create')
    assert.deepEqual([audit.actor, audit.via.preparedFor.id, audit.via.approvers.map(person => person.id)], [ids.manager, ids.manager, [ids.owner]])
    await api('manager', 'assignment.cancel', { assignment: created[0], reason: 'Training postponed' })
    assert.deepEqual((await tool(fresh.request)).structuredContent, { created, kept })
    assert.deepEqual((await rows('assessor')).map(row => [row.id, row.status]), [[created[0], 'cancelled']])
  } finally {
    await h.configureAgentPolicy(cookies.owner)
  }
}
