import { readFileSync, writeFileSync } from 'node:fs'
import { parseContract } from '../../src/base/seed-contract.mjs'

const [mode, ...args] = process.argv.slice(2)
if (!['write', 'check'].includes(mode) || (args.length && (args.length !== 2 || args[0] !== '--clauses'))) {
  throw Error('Usage: node scripts/beam/agent-contract-docs.mjs write|check [--clauses ID,ID]')
}
const source = readFileSync('CONTRACT.md', 'utf8'), lines = source.split('\n')
const contract = parseContract(source).clauses
const clauses = contract.filter(clause => /^(BASE-AGENT|SURFACE)-\d{3}$/.test(clause.id))
if (!clauses.length) throw Error('No agent surface clauses found')
for (const id of args[1]?.split(',') ?? []) {
  if (id !== 'REPORT-004' && !clauses.some(clause => clause.id === id)) throw Error('Touched clause is outside the generated acceptance view: ' + id)
}
const before = readFileSync('ACCEPTANCE.md', 'utf8'), marker = '## Agent surface adoption\n'
const start = before.indexOf(marker)
if (start < 0 || before.indexOf('\n## ', start + marker.length) !== -1) throw Error('Keep the agent adoption view as the final acceptance section')
const clauseCells = clause => lines[clause.row - 1].trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim())
const rows = clauses.map(clause => {
  const cells = clauseCells(clause)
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
// Preserve the legacy acceptance journey while projecting its judgment and proof from CONTRACT.md.
const report = contract.find(clause => clause.id === 'REPORT-004')
const reportRow = /^\| REPORT-004 \| ([^|]+) \|.*$/m
const legacy = before.slice(0, start)
if (!report || !reportRow.test(legacy)) throw Error('Missing REPORT-004 contract or acceptance row')
const reportCells = clauseCells(report)
const output = legacy.replace(reportRow, (_, acceptance) => `| REPORT-004 | ${acceptance} | ${reportCells[4]} | ${report.status} | ${reportCells[5]} |`) + section
if (mode === 'check' && output !== before) throw Error('Generated acceptance rows are stale; run agent-contract-docs.mjs write')
if (mode === 'write' && output !== before) writeFileSync('ACCEPTANCE.md', output)
console.log(mode === 'check' ? 'Generated acceptance rows are current.' : 'Generated acceptance rows from CONTRACT.md.')
