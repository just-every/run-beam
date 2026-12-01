import type { Bindings } from '../../auth.server'
import { canonicalJson, sha256, type ParsedRecord } from '../../modules/import-kit/src/d1/index'
import type { ImportDoorRawSource } from '../../modules/import-kit/src/door/types'
import { all, BeamError } from '../core'
import { parseDate } from './source'
import { readCsv } from './tables'

export const doceboNamespace = 'docebo'

const required = ['Username', 'User unique ID', 'Email', 'Course title', 'Course unique ID', 'Course enrollment status', 'Completion date']

type Completion = {
  source: 'Docebo'; sourceCourse: string; sourceCourseName: string; mappedCourse: null
  name: string; email: string; member: string | null; sourceUser: string; username: string
  completedOn: string; sourceCompletionDate: string; score: string
  origin: 'Users - Courses'; historical: true; accepted: null
}

type ReportRecord = ParsedRecord & { payload: { issue: string | null; completion: Completion | null } }

const reportIssue = (issue: string): ReportRecord => ({
  kind: 'report', sourceId: 'Users - Courses CSV', payload: { issue, completion: null },
})

function completionDate(value: string) {
  const parts = /^(\d{4}-\d{2}-\d{2})(?:[ T]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?Z?)?$/.exec(value)
  if (!parts || !parseDate(parts[1], 'YMD')) return null
  return { day: parts[1], key: parts[2] ? `${parts[1]} ${parts[2]}:${parts[3]}:${parts[4] ?? '00'}` : parts[1] }
}

export function doceboSource(env: Bindings): ImportDoorRawSource {
  return {
    format: 'raw',
    mapping: {
      version: 'docebo-users-courses-1',
      map(record) {
        const { issue, completion } = record.payload as ReportRecord['payload']
        if (issue || !completion?.member) {
          return { effects: [], rejection: `${record.location.pointer?.slice(1) ?? 'Report'}: ${issue ?? 'Missing Beam person.'}` }
        }
        // Catch-up can update evidence for the same learner. A changed match
        // changes the target set, which the reviewed door holds as a conflict.
        const targetId = sha256(canonicalJson([record.sourceId, completion.member]))
        return { effects: [{ targetKind: 'completion', targetId, value: completion }] }
      },
    },
    async readRaw({ bytes, name }) {
      if (!/\.csv$/i.test(name) || bytes.byteLength > 10_000_000) {
        return [reportIssue('Upload the original Docebo CSV, up to 10 MB.')]
      }
      let rows: string[][]
      try {
        rows = readCsv(bytes, name, { keepBlankRows: true }).rows
      } catch (error) {
        if (!(error instanceof BeamError)) throw error
        return [reportIssue(`The CSV could not be read (${error.code}). Download it again from Docebo.`)]
      }
      const headerIndex = rows.findIndex(row => row.some(cell => cell.trim()))
      if (headerIndex === -1) return [reportIssue('The CSV is empty.')]
      const header = rows[headerIndex]
      const columns = new Map<string, number>()
      for (const [index, label] of header.entries()) {
        const key = label.trim().toLowerCase()
        if (!key) continue
        if (columns.has(key)) return [reportIssue('Repeated column names make this report ambiguous.')]
        columns.set(key, index)
      }
      const missing = required.filter(label => !columns.has(label.toLowerCase()))
      if (missing.length) return [reportIssue(`Missing Docebo columns: ${missing.join(', ')}.`)]

      const people = await all<{ id: string; email: string }>(env, `SELECT id, email FROM beam_members
        WHERE email IS NOT NULL AND erasure_pending=0 AND erased_at IS NULL`)
      const memberByEmail = new Map(people.map(person => [person.email.trim().toLowerCase(), person.id]))
      const reports: ReportRecord[] = []
      const seen = new Map<string, { first: ReportRecord; email: string; row: number }>()
      rows.slice(headerIndex + 1).forEach((cells, index) => {
        if (!cells.some(cell => cell.trim())) return
        const number = headerIndex + index + 2
        const report: ReportRecord = {
          kind: 'enrollment', sourceId: `row-${number}`, pointer: `/CSV row ${number}`,
          payload: { issue: null, completion: null },
        }
        reports.push(report)
        const skip = (reason: string) => { report.payload.issue = reason }
        if (cells.length !== header.length) return skip('Column count does not match the report header.')
        const cell = (label: string) => cells[columns.get(label) ?? -1]?.trim() ?? ''
        const username = cell('username'), sourceUser = cell('user unique id')
        const sourceCourseName = cell('course title'), sourceCourse = cell('course unique id')
        const status = cell('course enrollment status')
        const sourceCompletionDate = cell('completion date')
        const email = cell('email').toLowerCase()
        if (!status) return skip('Missing course enrollment status.')
        if (status.toLowerCase() !== 'completed') return skip(`Enrollment status is ${status}. Only completed courses carry over.`)
        if (!sourceUser || !username || !sourceCourse || !sourceCourseName) return skip('Missing user or course ID, username or course title.')
        const completed = completionDate(sourceCompletionDate)
        if (!completed) return skip('Missing or invalid completion date. Expected YYYY-MM-DD with an optional 24-hour time.')
        const member = memberByEmail.get(email) ?? null
        const name = cell('full name') || [cell('first name'), cell('last name')].filter(Boolean).join(' ') || username
        report.payload.completion = { source: 'Docebo', sourceCourse, sourceCourseName, mappedCourse: null,
          name, email, member, sourceUser, username, completedOn: completed.day, sourceCompletionDate, score: cell('final score'),
          origin: 'Users - Courses', historical: true, accepted: null }

        const id = sha256(canonicalJson([doceboNamespace, 'completion', sourceUser, sourceCourse, completed.key]))
        const earlier = seen.get(id)
        if (earlier) {
          if (earlier.email === email) return skip(`Duplicate completion from CSV row ${earlier.row}.`)
          earlier.first.payload.issue = 'Repeated completion has conflicting work emails.'
          return skip('Repeated completion has conflicting work emails.')
        }
        seen.set(id, { first: report, email, row: number })
        report.sourceId = id
        if (!email) return skip('Missing work email.')
        if (!member) return skip('No Beam person in this installation matches the work email.')
      })
      return reports.length ? reports : [reportIssue('The CSV has no enrollment rows.')]
    },
  }
}
