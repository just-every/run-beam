import assert from 'node:assert/strict'

/** An ordinary owner can delegate a scoped grant, then tighten the standalone policy. */
export async function standalonePolicy({ fetch, origin }, cookie) {
  const headers = { origin, cookie, 'content-type': 'application/json' }
  const issued = await fetch('/api/beam/agent.issue', { method: 'POST', headers, body: '{}' })
  assert.equal(issued.status, 200, 'The signed-in owner issues a preparation grant')
  const { token } = await issued.json()
  assert.ok(Boolean(token), 'Grant issued')

  let sequence = 0
  const call = () => fetch('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method: 'tools/call', params: { name: 'beam.identity.read', arguments: {} } }),
  })
  const before = await call()
  assert.equal(before.status, 200)
  assert.equal((await before.json()).result?.isError, false, 'A scoped grant can use the initial standalone policy')

  const document = {
    schema: 'rer-agent-policy/1', catalogue: 'rer-agent-classes/1',
    rules: [{ id: 'block-agent-tools', class: '*', do: 'blocked' }], spend: { none: true },
  }
  assert.equal((await fetch('/agents/api/policy', { method: 'PUT', headers, body: JSON.stringify({ document }) })).status, 200)
  const refused = await call()
  const answer = await refused.json()
  const code = answer.result?._meta?.['com.runeditrun/error']?.code ?? answer.error?.data?.code
  assert.equal(code, 'policy_blocked', 'The same grant follows the owner restriction on its next call')
  console.log('Standalone MCP policy passed: an approved scoped grant can act under revision zero, then respects the owner block.')
}
