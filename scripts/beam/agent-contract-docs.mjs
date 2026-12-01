import { readFileSync, writeFileSync } from 'node:fs'
import { parseContract } from '../../src/base/seed-contract.mjs'

const [mode, ...args] = process.argv.slice(2)
if (!['write', 'check'].includes(mode) || (args.length && (args.length !== 2 || args[0] !== '--clauses'))) {
  throw Error('Usage: node scripts/beam/agent-contract-docs.mjs write|check [--clauses ID,ID]')
}
const source = readFileSync('CONTRACT.md', 'utf8'), lines = source.split('\n')
const ledger = parseContract(source).clauses
const clauses = ledger.filter(clause => /^(BASE-AGENT|SURFACE)-\d{3}$/.test(clause.id))
if (!clauses.length) throw Error('No agent surface clauses found')
const touched = (args[1]?.split(',') ?? []).map(id => {
  const clause = ledger.find(entry => entry.id === id)
  if (!clause) throw Error('No contract clause: ' + id)
  return clause
})
const before = readFileSync('ACCEPTANCE.md', 'utf8'), marker = '## Agent surface adoption\n'
const start = before.indexOf(marker)
if (start < 0 || before.indexOf('\n## ', start + marker.length) !== -1) throw Error('Keep the agent adoption view as the final acceptance section')
const tableCells = row => row.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim())
const rows = clauses.map(clause => {
  const cells = tableCells(lines[clause.row - 1])
  return `| ${clause.id} | ${cells[1]}: every numbered acceptance point in CONTRACT.md. | ${clause.status} | ${cells[4]} | ${cells[5]} |`
})
const section = [
  marker.trimEnd(),
  '<!-- Generated from CONTRACT.md by scripts/beam/agent-contract-docs.mjs. -->',
  'The declared Core preparation surface has the evidence and remaining work below. Native clause judgments elsewhere do not prove omitted MCP adapters. CONTRACT.md owns each status, evidence line and gap; this view never promotes a clause.',
  '| Clause | Required acceptance | Status | Evidence | Remaining work |',
  '| --- | --- | --- | --- | --- |',
  ...rows,
].join('\n\n').replaceAll('|\n\n|', '|\n|') + '\n'
const native = touched.filter(clause => !clauses.includes(clause))
const body = before.slice(0, start).split('\n')
for (const clause of native) {
  const index = body.findIndex(row => row.startsWith(`| ${clause.id} | `))
  if (index === -1) throw Error('No native acceptance row: ' + clause.id)
  const [, journey] = tableCells(body[index])
  const [, , , status, evidence, gap] = tableCells(lines[clause.row - 1])
  body[index] = `| ${clause.id} | ${journey} | ${evidence || 'Target journey; no implementing test yet'} | ${status} | ${gap} |`
}
const output = body.join('\n') + section
if (mode === 'check' && output !== before) throw Error('Acceptance rows are stale; run agent-contract-docs.mjs write with the same clauses')
if (mode === 'write' && output !== before) writeFileSync('ACCEPTANCE.md', output)
console.log(mode === 'check' ? 'Acceptance rows are current.' : 'Generated acceptance rows from CONTRACT.md.')
