// Trainual's Content report → subject → By user → Download .csv.
import type { Bindings } from '../../auth.server'
import { canonicalJson, sha256, type Json, type ParsedRecord } from '../../modules/import-kit/src/d1/index'
import type { ImportDoorRawSource } from '../../modules/import-kit/src/door/types'
import { normalizeEmail } from '../../modules/operator-auth/index.mjs'
import { BeamError, all, insist } from '../core'
import { importIdentityGuard } from './identity'
import { parseDate } from './source'
import { readCsv } from './tables'

const headers = {
  subject: ['subject title', 'subject name', 'subject', 'content title', 'content name', 'content'],
  name: ['user name', 'user', 'name', 'full name', 'employee name'],
  email: ['user email', 'email', 'email address', 'user email address', 'e-mail'],
  score: ['completion score', 'completion percentage', 'completion percent', 'completion %', '% complete', '% completed', 'completion'],
  date: ['date completed', 'completion date', 'completed at', 'completed on'],
  due: ['date due', 'due date', 'due on'],
}

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
function completionTimestamp(value: string) {
  // Trainual displays dates such as "Mar 10, 2023 12:13pm". Keep the
  // reported calendar day, including when an ISO export carries an offset.
  const named = value.match(/^([a-z]{3})\s+(\d{1,2}),\s*(\d{4})(?:,?\s+(.*))?$/i)
  const numeric = value.match(/^(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2}-\d{1,2}-\d{4})(?:[, T]+(.*))?$/)
  let day: string | null = null, clock: string | undefined
  if (named) {
    const month = months.indexOf(named[1].toLowerCase()) + 1
    if (month) day = parseDate(`${named[3]}-${month}-${named[2]}`, 'YMD')
    clock = named[4]
  } else if (numeric) {
    day = parseDate(numeric[1], 'MDY')
    clock = numeric[2]
  }
  if (!day) return null
  if (clock === undefined) return { day, time: '' }
  const time = clock.match(/^(\d{1,2}):([0-5]\d)(?::([0-5]\d)(\.\d+)?)?\s*([ap]m|z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i)
  if (!time) return null
  const [, hours, minutes, seconds = '00', fraction = '', suffix = ''] = time
  const meridiem = suffix.toLowerCase()
  const hour = Number(hours)
  const subsecond = fraction.replace(/0+$/, '').replace(/^\.$/, '')
  if (meridiem === 'am' || meridiem === 'pm') {
    if (hour < 1 || hour > 12) return null
    const hour24 = String(hour % 12 + (meridiem === 'pm' ? 12 : 0)).padStart(2, '0')
    return { day, time: `${hour24}:${minutes}:${seconds}${subsecond}` }
  }
  if (hour > 23) return null
  const zone = meridiem.replace(':', '').replace(/^(?:[+-]0000|z)$/, 'Z')
  return { day, time: `${hours.padStart(2, '0')}:${minutes}:${seconds}${subsecond}${zone}` }
}

type Completion = {
  source: 'Trainual'; sourceCourse: string; sourceCourseName: string; mappedCourse: null
  name: string; email: string; member: string | null; completedOn: string; score: string
  reportedCompletionDate: string; reportedDueDate: string | null; origin: string; historical: true; accepted: null
}
type ReportOutcome = { cells: string[]; rejection: string } | { targetId: string; completion: Completion }
export type TrainualReportRow = ReportOutcome & { extraColumns: { label: string; value: string }[] }

export function trainualSource(env: Bindings, ownerPrincipalId: string, discardErasedUpload?: (digest: string) => Promise<void>): ImportDoorRawSource {
  return {
    format: 'raw',
    ownerPrincipalId,
    async readRaw({ bytes, name, sha256: bundleDigest }) {
      insist(bytes.length > 0 && bytes.length <= 10_000_000, 'file_size')
      const table = readCsv(bytes, name, {keepBlankRows: true})
      const [people, refuse] = await Promise.all([
        all<{id: string; email: string}>(env, 'SELECT id, lower(email) AS email FROM beam_members WHERE email IS NOT NULL AND erased_at IS NULL AND erasure_pending=0'),
        importIdentityGuard(env),
      ])
      // Row and column rejections also carry original data in import custody.
      try { refuse(table.rows) }
      catch (error) {
        if (error instanceof BeamError && error.code === 'erased_identity') await discardErasedUpload?.(bundleDigest)
        throw error
      }

      const [header, ...rows] = table.rows
      insist(header, 'trainual_report_empty')
      const normalized = header.map(cell => cell.trim().toLowerCase())
      const column = (names: string[]) => normalized.reduce<number[]>((found, cell, index) => {
        if (names.includes(cell)) found.push(index)
        return found
      }, [])
      const subject = column(headers.subject), email = column(headers.email)
      const score = column(headers.score), date = column(headers.date), userName = column(headers.name), due = column(headers.due)
      insist([subject, email, score, date].every(matches => matches.length === 1) && [userName, due].every(matches => matches.length <= 1), 'trainual_report_headers')
      const used = new Set([...subject, ...email, ...score, ...date, ...userName, ...due])
      const extraColumns = header.flatMap((cell, index) => used.has(index) ? [] : [{ index, label: cell.trim() || `Column ${index + 1} (unnamed)` }])

      // Each Beam installation has its own D1 database. Email is the only match key.
      const members = new Map(people.map(person => [person.email, person.id]))
      const seen = new Map<string, number>()
      const records: ParsedRecord[] = []
      rows.forEach((cells, index) => {
        if (cells.every(cell => !cell.trim())) return
        const row = index + 2
        const field = (columns: number[]) => cells[columns[0]]?.trim() ?? ''
        const title = field(subject)
        const rawScore = field(score), rawDate = field(date), name = field(userName)
        const add = (sourceId: string, payload: ReportOutcome) => records.push({
          kind: 'subject-user', sourceId, pointer: `/rows/${row}`, payload: {
            ...payload, extraColumns: extraColumns.map(({index, label}) => ({label, value: cells[index] ?? ''})),
          } as Json,
        })
        const reject = (rejection: string) => add(`row-${row}`, { cells, rejection })
        if (cells.length !== header.length) return reject('Column count differs from the report header.')
        if (!title) return reject('Missing subject title.')
        let address: string
        try { address = normalizeEmail(field(email)) } catch { return reject('Missing or invalid user email.') }
        const percentage = /^\d{1,3}(?:\.\d+)?\s*%?$/.test(rawScore) ? Number(rawScore.replace('%', '')) : NaN
        if (!Number.isFinite(percentage) || percentage > 100) return reject('Invalid completion score. Expected 0 to 100 percent.')
        if (!/^100(?:\.0+)?\s*%?$/.test(rawScore)) return reject('Subject incomplete. Progress stays in the original report.')
        if (!rawDate) return reject('No completion date. No dated history can be created.')
        const completed = completionTimestamp(rawDate)
        if (!completed) return reject('Unreadable completion date.')
        const sourceCourse = sha256(canonicalJson(['trainual', 'subject', title.normalize('NFC')]))
        const targetId = sha256(canonicalJson(['trainual', 'completion', sourceCourse, address, completed.day, completed.time]))
        const first = seen.get(targetId)
        if (first) return reject(`Duplicate of report row ${first}.`)
        seen.set(targetId, row)
        add(targetId, { targetId, completion: {
          source: 'Trainual', sourceCourse, sourceCourseName: title, mappedCourse: null,
          name, email: address, member: members.get(address) ?? null, completedOn: completed.day,
          score: rawScore, reportedCompletionDate: rawDate, reportedDueDate: field(due) || null,
          origin: 'content report: by user', historical: true, accepted: null,
        } })
      })
      insist(records.length, 'trainual_report_empty')
      return records
    },
    mapping: {
      version: 'trainual-content-users-1',
      map(record) {
        const payload = record.payload as unknown as TrainualReportRow
        if ('rejection' in payload) return { effects: [], rejection: payload.rejection }
        return {
          effects: [{ targetKind: 'completion', targetId: payload.targetId, value: payload.completion }],
          unmapped: payload.completion.member ? [] : [{ reason: 'No Beam member with this work email. Kept as unresolved history.' }],
        }
      },
    },
  }
}
