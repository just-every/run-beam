// Trainual's Content report → subject → By user → Download .csv.
import type { Bindings } from '../../auth.server'
import { canonicalJson, sha256, type Json, type ParsedRecord } from '../../modules/import-kit/src/d1/index'
import type { ImportDoorRawSource } from '../../modules/import-kit/src/door/types'
import { all, insist } from '../core'
import { importIdentityGuard } from './identity'
import { parseDate } from './source'
import { readCsv } from './tables'

const headers = {
  subject: ['subject title', 'subject name', 'subject', 'content title', 'content name', 'content'],
  name: ['user name', 'user', 'name', 'full name', 'employee name'],
  email: ['user email', 'email', 'email address', 'user email address', 'e-mail'],
  score: ['completion score', 'completion percentage', 'completion percent', 'completion %', '% complete', '% completed', 'completion'],
  date: ['date completed', 'completion date', 'completed at', 'completed on'],
}

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
function completionDate(value: string) {
  // Trainual displays dates such as "Mar 10, 2023 12:13pm". Keep the
  // reported calendar day, including when an ISO export carries an offset.
  const named = value.match(/^([a-z]{3})\s+(\d{1,2}),\s*(\d{4})(?:,?\s+\d{1,2}:\d{2}(?::\d{2})?\s*[ap]m)?$/i)
  if (named) {
    const month = months.indexOf(named[1].toLowerCase()) + 1
    return month ? parseDate(`${named[3]}-${month}-${named[2]}`, 'YMD') : null
  }
  if (/^\d{4}-\d{1,2}-\d{1,2}(?:$|[ T]\d{1,2}:\d{2})/.test(value)) return parseDate(value, 'YMD')
  if (/^\d{1,2}[-/]\d{1,2}[-/]\d{4}(?:$|[ ,T]\d{1,2}:\d{2})/.test(value)) return parseDate(value, 'MDY')
  return null
}

type Completion = {
  source: 'Trainual'; sourceCourse: string; sourceCourseName: string; mappedCourse: null
  name: string; email: string; member: string | null; completedOn: string; score: string
  reportedCompletionDate: string; origin: string; historical: true; accepted: null
}
type ReportRow = { cells: string[]; rejection: string } | { targetId: string; completion: Completion }

export function trainualSource(env: Bindings, ownerPrincipalId: string): ImportDoorRawSource {
  return {
    format: 'raw',
    ownerPrincipalId,
    async readRaw({ bytes, name }) {
      insist(bytes.length > 0 && bytes.length <= 10_000_000, 'file_size')
      const [header, ...rows] = readCsv(bytes, name, {keepBlankRows: true}).rows
      insist(header, 'trainual_report_empty')
      const normalized = header.map(cell => cell.trim().toLowerCase())
      const column = (names: string[]) => normalized.reduce<number[]>((found, cell, index) => {
        if (names.includes(cell)) found.push(index)
        return found
      }, [])
      const subject = column(headers.subject), email = column(headers.email)
      const score = column(headers.score), date = column(headers.date), userName = column(headers.name)
      insist([subject, email, score, date].every(matches => matches.length === 1) && userName.length <= 1, 'trainual_report_headers')

      // Each Beam installation has its own D1 database. Email is the only match key.
      const [people, refuse] = await Promise.all([
        all<{id: string; email: string}>(env, 'SELECT id, lower(email) AS email FROM beam_members WHERE email IS NOT NULL AND erased_at IS NULL AND erasure_pending=0'),
        importIdentityGuard(env),
      ])
      const members = new Map(people.map(person => [person.email, person.id]))
      const seen = new Map<string, number>()
      const records: ParsedRecord[] = []
      rows.forEach((cells, index) => {
        if (cells.every(cell => !cell.trim())) return
        const row = index + 2
        const field = (columns: number[]) => cells[columns[0]]?.trim() ?? ''
        const title = field(subject), address = field(email).toLowerCase()
        const rawScore = field(score), rawDate = field(date), name = field(userName)
        // Check all cells, including those excluded from the native record, since
        // the original CSV remains in import custody.
        refuse(cells)
        const add = (sourceId: string, payload: ReportRow) => records.push({kind: 'subject-user', sourceId, payload: payload as Json, pointer: `/rows/${row}`})
        const reject = (rejection: string) => add(`row-${row}`, { cells, rejection })
        if (cells.length !== header.length) return reject('Column count differs from the report header.')
        if (!title) return reject('Missing subject title.')
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(address)) return reject('Missing or invalid user email.')
        const percentage = /^\d{1,3}(?:\.\d+)?\s*%?$/.test(rawScore) ? Number(rawScore.replace('%', '')) : NaN
        if (!Number.isFinite(percentage) || percentage > 100) return reject('Invalid completion score. Expected 0 to 100 percent.')
        if (percentage < 100) return reject('Subject incomplete. Progress stays in the original report.')
        if (!rawDate) return reject('No completion date. No dated history can be created.')
        const completedOn = completionDate(rawDate)
        if (!completedOn) return reject('Unreadable completion date.')
        const sourceCourse = sha256(canonicalJson(['trainual', 'subject', title.normalize('NFC')]))
        const targetId = sha256(canonicalJson(['trainual', 'completion', sourceCourse, address, completedOn]))
        const first = seen.get(targetId)
        if (first) return reject(`Duplicate of report row ${first}.`)
        seen.set(targetId, row)
        add(targetId, { targetId, completion: {
          source: 'Trainual', sourceCourse, sourceCourseName: title, mappedCourse: null,
          name, email: address, member: members.get(address) ?? null, completedOn,
          score: '100', reportedCompletionDate: rawDate, origin: 'content report: by user', historical: true, accepted: null,
        } })
      })
      insist(records.length, 'trainual_report_empty')
      return records
    },
    mapping: {
      version: 'trainual-content-users-1',
      map(record) {
        const payload = record.payload as unknown as ReportRow
        if ('rejection' in payload) return { effects: [], rejection: payload.rejection }
        return {
          effects: [{ targetKind: 'completion', targetId: payload.targetId, value: payload.completion }],
          unmapped: payload.completion.member ? [] : [{ reason: 'No Beam member with this work email. Kept as unresolved history.' }],
        }
      },
    },
  }
}
