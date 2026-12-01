import type { Bindings } from '../../auth.server'
import { canonicalJson, sha256, type ParsedRecord } from '../../modules/import-kit/src/d1/index'
import type { ImportDoorRawSource } from '../../modules/import-kit/src/door/types'
import { assertNoCredentials } from '../../modules/import-kit/src/provenance/identity'
import { all, BeamError } from '../core'
import { parseDate } from './source'
import { readCsv } from './tables'

export const doceboNamespace = 'docebo'
export const doceboMaxBytes = 10_000_000

const required = ['Username', 'User unique ID', 'Email', 'Course title', 'Course unique ID', 'Course enrollment status', 'Completion date']
const supported = new Set([...required, 'Full name', 'First name', 'Last name', 'Final score'].map(label => label.toLowerCase()))

export type DoceboCompletion = {
  source: 'Docebo'; sourceCourse: string; sourceCourseName: string; mappedCourse: null
  name: string; email: string; member: string | null; sourceUser: string; username: string
  completedOn: string; sourceCompletionDate: string; score: string
  enrollmentStatus: string; fullName: string; firstName: string; lastName: string
  origin: 'Users - Courses'; historical: true; accepted: null
}

type ReportRecord = ParsedRecord & { payload: { issue: string | null; completion: DoceboCompletion | null; sourceEmail?: string } }

const reportIssue = (issue: string): ReportRecord => ({
  kind: 'report', sourceId: 'Users - Courses CSV', payload: { issue, completion: null },
})

function completionDate(value: string) {
  const parts = /^(\d{4}-\d{2}-\d{2})(?:[ T]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(\.\d{1,9})?)?Z?)?$/.exec(value)
  if (!parts || !parseDate(parts[1], 'YMD')) return null
  const fraction = parts[5]?.replace(/0+$/, '').replace(/\.$/, '') ?? ''
  return { day: parts[1], key: parts[2] ? `${parts[1]} ${parts[2]}:${parts[3]}:${parts[4] ?? '00'}${fraction}` : parts[1] }
}

export function doceboSource(env: Bindings, discardErasedUpload: (digest: string) => Promise<void>): ImportDoorRawSource {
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
    async readRaw({ bytes, name, sha256: digest }) {
      if (!/\.csv$/i.test(name) || bytes.byteLength > doceboMaxBytes) {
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
      let repeatedColumn = false
      for (const [index, label] of header.entries()) {
        const key = label.trim().toLowerCase()
        if (!key) continue
        if (columns.has(key)) repeatedColumn = true
        columns.set(key, index)
      }
      const [people, erased, portability, previous] = await Promise.all([
        all<{ id: string; email: string }>(env, `SELECT id, email FROM beam_members
          WHERE email IS NOT NULL AND erasure_pending=0 AND erased_at IS NULL`),
        all<{ digest: string }>(env, 'SELECT digest FROM beam_erasure_tombstones'),
        all<{ source_identity: string }>(env, 'SELECT source_identity FROM rer_portability_state WHERE id=1'),
        all<{ user: string; member: string }>(env, `SELECT DISTINCT json_extract(payload,'$.sourceUser') AS user,
          json_extract(payload,'$.member') AS member FROM beam_imported_history
          WHERE kind='completion' AND json_extract(payload,'$.source')='Docebo' AND json_extract(payload,'$.member') IS NOT NULL`),
      ])
      const tombstones = new Set(erased.map(row => row.digest))
      const sourceRows = rows.slice(headerIndex + 1)
      for (const cells of sourceRows) {
        // Include ignored columns in Base's credential check before retaining the original.
        const fields = cells.map((value, index) => ({ [header[index]?.trim() || `column ${index + 1}`]: value }))
        try { assertNoCredentials(fields) } catch {
          // The raw collector refuses this payload and the door discards the upload.
          return [{ kind: 'report', sourceId: 'Users - Courses CSV', payload: fields }]
        }
        if (tombstones.size && cells.some(value => value.trim()
          && tombstones.has(sha256(`${portability[0]?.source_identity}\0identity\0${value.trim().toLowerCase()}`)))) {
          await discardErasedUpload(digest)
          throw new BeamError('source_erased', 409)
        }
      }
      if (repeatedColumn) return [reportIssue('Repeated column names make this report ambiguous.')]
      const missing = required.filter(label => !columns.has(label.toLowerCase()))
      if (missing.length) return [reportIssue(`Missing Docebo columns: ${missing.join(', ')}.`)]

      const cell = (cells: string[], label: string) => cells[columns.get(label) ?? -1]?.trim() ?? ''
      const usersByEmail = new Map<string, Set<string>>()
      const emailsByUser = new Map<string, Set<string>>()
      for (const cells of sourceRows) {
        if (cells.length !== header.length) continue
        const email = cell(cells, 'email').toLowerCase(), user = cell(cells, 'user unique id')
        if (!email || !user) continue
        if (!usersByEmail.has(email)) usersByEmail.set(email, new Set())
        if (!emailsByUser.has(user)) emailsByUser.set(user, new Set())
        usersByEmail.get(email)!.add(user)
        emailsByUser.get(user)!.add(email)
      }
      const memberByEmail = new Map(people.map(person => [person.email.trim().toLowerCase(), person.id]))
      const priorMembers = new Map<string, Set<string>>()
      for (const { user, member } of previous) {
        if (!priorMembers.has(user)) priorMembers.set(user, new Set())
        priorMembers.get(user)!.add(member)
      }
      const reports: ReportRecord[] = []
      const seen = new Map<string, { first: ReportRecord; evidence: string; row: number }>()
      sourceRows.forEach((cells, index) => {
        if (!cells.some(cell => cell.trim())) return
        const number = headerIndex + index + 2
        const report: ReportRecord = {
          kind: 'enrollment', sourceId: `row-${number}`, pointer: `/CSV row ${number}`,
          payload: { issue: null, completion: null },
        }
        reports.push(report)
        const skip = (reason: string) => { report.payload.issue = reason }
        if (cells.length !== header.length) return skip('Column count does not match the report header.')
        const get = (label: string) => cell(cells, label)
        const username = get('username'), sourceUser = get('user unique id')
        const sourceCourseName = get('course title'), sourceCourse = get('course unique id')
        const status = get('course enrollment status')
        const sourceCompletionDate = get('completion date')
        const email = get('email').toLowerCase()
        if (email) report.payload.sourceEmail = email
        if (!status) return skip('Missing course enrollment status.')
        if (status.toLowerCase() !== 'completed') return skip(`Enrollment status is ${status}. Only completed courses carry over.`)
        if (!sourceUser || !username || !sourceCourse || !sourceCourseName) return skip('Missing user or course ID, username or course title.')
        const completed = completionDate(sourceCompletionDate)
        if (!completed) return skip('Missing or invalid completion date. Expected YYYY-MM-DD with an optional 24-hour time.')
        const member = memberByEmail.get(email) ?? null
        const fullName = get('full name'), firstName = get('first name'), lastName = get('last name')
        const name = fullName || [firstName, lastName].filter(Boolean).join(' ') || username
        report.payload.completion = { source: 'Docebo', sourceCourse, sourceCourseName, mappedCourse: null,
          name, email, member, sourceUser, username, completedOn: completed.day, sourceCompletionDate, score: get('final score'),
          enrollmentStatus: status, fullName, firstName, lastName,
          origin: 'Users - Courses', historical: true, accepted: null }

        const id = sha256(canonicalJson([doceboNamespace, 'completion', sourceUser, sourceCourse, completed.key]))
        if ((emailsByUser.get(sourceUser)?.size ?? 0) > 1 || (usersByEmail.get(email)?.size ?? 0) > 1) {
          return skip('Docebo user IDs and work emails give conflicting identities in this report.')
        }
        const evidence = canonicalJson({ ...report.payload.completion, enrollmentStatus: 'completed', sourceCompletionDate: completed.key })
        const earlier = seen.get(id)
        if (earlier) {
          if (earlier.evidence === evidence) return skip(`Duplicate completion from CSV row ${earlier.row}.`)
          earlier.first.payload.issue = 'Repeated completion has conflicting evidence.'
          return skip(`Repeated completion has conflicting evidence with CSV row ${earlier.row}.`)
        }
        seen.set(id, { first: report, evidence, row: number })
        report.sourceId = id
        if (!email) return skip('Missing work email.')
        if (!member) return skip('No Beam person in this installation matches the work email.')
        const prior = priorMembers.get(sourceUser)
        if (prior && (prior.size !== 1 || !prior.has(member))) {
          return skip('This Docebo user was previously matched to a different Beam person.')
        }
      })
      if (!reports.length) return [reportIssue('The CSV has no enrollment rows.')]
      const omitted = header.flatMap((label, index) => supported.has(label.trim().toLowerCase()) ? [] : [label.trim() || `Unnamed column ${index + 1}`])
      if (omitted.length) {
        reports.push(reportIssue(`Columns kept in the original CSV only: ${omitted.join(', ')}.`))
      }
      return reports
    },
  }
}
