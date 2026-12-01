import { readFileSync, writeFileSync } from 'node:fs'
import { parseContract } from '../../src/base/seed-contract.mjs'

const [mode, ...args] = process.argv.slice(2)
if (!['write', 'check'].includes(mode) || (args.length && (args.length !== 2 || args[0] !== '--clauses'))) {
  throw Error('Usage: node scripts/beam/agent-contract-docs.mjs write|check [--clauses ID,ID]')
}
const source = readFileSync('CONTRACT.md', 'utf8'), lines = source.split('\n')
const contract = parseContract(source).clauses
const clauses = contract.filter(clause => /^(BASE-AGENT|SURFACE)-\d{3}$/.test(clause.id))
const generated = new Set(['OPS-004', 'LEARN-005', 'REPORT-004', 'LIB-002', 'ORG-008', 'PACK-005'])
const selected = new Set(args[1]?.split(',') ?? [])
const native = contract.filter(clause => !clauses.includes(clause) && (generated.has(clause.id) || selected.has(clause.id)))
if (!clauses.length) throw Error('No agent surface clauses found')
for (const id of args[1]?.split(',') ?? []) {
  if (![...clauses, ...native].some(clause => clause.id === id)) throw Error('Touched clause is outside the generated acceptance view: ' + id)
}
const before = readFileSync('ACCEPTANCE.md', 'utf8'), marker = '## Agent surface adoption\n'
const start = before.indexOf(marker)
if (start < 0 || before.indexOf('\n## ', start + marker.length) !== -1) throw Error('Keep the agent adoption view as the final acceptance section')
const tableCells = row => row.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim())
const cells = clause => tableCells(lines[clause.row - 1])
const rows = clauses.map(clause => {
  const [, title, , status, evidence, gap] = cells(clause)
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
let legacy = before.slice(0, start)
for (const clause of native) {
  const row = new RegExp(`^\\| ${clause.id} \\|.*$`, 'm')
  const existing = row.exec(legacy)?.[0]
  const acceptance = clause.id === 'OPS-004'
    ? lines[clause.line - 1].split('**Acceptance evidence:** ')[1]
    : existing && tableCells(existing)[1]
  if (!row.test(legacy) || !acceptance) throw Error('Missing acceptance row or evidence for ' + clause.id)
  const [, , , status, evidence, gap] = cells(clause)
  legacy = legacy.replace(row, () => `| ${clause.id} | ${acceptance} | ${evidence || 'Target journey; no implementing test yet'} | ${status} | ${gap} |`)
}
const output = legacy + section
if (mode === 'check' && output !== before) throw Error('Acceptance rows are stale; run agent-contract-docs.mjs write')
if (mode === 'write' && output !== before) writeFileSync('ACCEPTANCE.md', output)
console.log(mode === 'check' ? 'Generated acceptance rows are current.' : 'Generated acceptance rows from CONTRACT.md.')
