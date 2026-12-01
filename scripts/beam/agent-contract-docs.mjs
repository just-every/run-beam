import { readFileSync, writeFileSync } from 'node:fs'
import { parseContract } from '../../src/base/seed-contract.mjs'

const [mode, ...args] = process.argv.slice(2)
if (!['write', 'check'].includes(mode) || (args.length && (args.length !== 2 || args[0] !== '--clauses'))) {
  throw Error('Usage: node scripts/beam/agent-contract-docs.mjs write|check [--clauses ID,ID]')
}
const source = readFileSync('CONTRACT.md', 'utf8'), lines = source.split('\n')
const clauses = parseContract(source).clauses
const agentClauses = clauses.filter(clause => /^(BASE-AGENT|SURFACE)-\d{3}$/.test(clause.id))
if (!agentClauses.length) throw Error('No agent surface clauses found')

const cells = line => line.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim())
const before = readFileSync('ACCEPTANCE.md', 'utf8'), marker = '## Agent surface adoption\n'
const start = before.indexOf(marker)
if (start < 0 || before.indexOf('\n## ', start + marker.length) !== -1) throw Error('Keep the agent adoption view as the final acceptance section')
const legacy = before.slice(0, start).split('\n')
for (const id of args[1]?.split(',') ?? []) {
  const clause = clauses.find(item => item.id === id)
  if (!clause) throw Error('Touched clause is missing from CONTRACT.md: ' + id)
  if (agentClauses.includes(clause)) continue
  const index = legacy.findIndex(line => line.startsWith(`| ${id} | `))
  if (index < 0 || cells(legacy[index]).length !== 5) throw Error('Touched clause has no legacy acceptance row: ' + id)
  const [, journey] = cells(legacy[index])
  const [, , , status, evidence, gap] = cells(lines[clause.row - 1])
  legacy[index] = `| ${id} | ${journey} | ${evidence} | ${status} | ${gap} |`
}
const rows = agentClauses.map(clause => {
  const [, title, , status, evidence, gap] = cells(lines[clause.row - 1])
  return `| ${clause.id} | ${title}: every numbered acceptance point in CONTRACT.md. | ${status} | ${evidence} | ${gap} |`
})
const section = [
  marker.trimEnd(),
  '<!-- Generated from CONTRACT.md by scripts/beam/agent-contract-docs.mjs. -->',
  'The declared Core preparation surface has the evidence and remaining work below. Native clause judgments elsewhere do not prove omitted MCP adapters. CONTRACT.md owns each status, evidence line and gap; this view never promotes a clause.',
  '| Clause | Required acceptance | Status | Evidence | Remaining work |',
  '| --- | --- | --- | --- | --- |',
  ...rows,
].join('\n\n').replaceAll('|\n\n|', '|\n|') + '\n'
const output = legacy.join('\n') + section
if (mode === 'check' && output !== before) throw Error('Acceptance rows are stale; run agent-contract-docs.mjs write with the same clause selection')
if (mode === 'write' && output !== before) writeFileSync('ACCEPTANCE.md', output)
console.log(mode === 'check' ? 'Selected acceptance rows are current.' : 'Generated selected acceptance rows from CONTRACT.md.')
