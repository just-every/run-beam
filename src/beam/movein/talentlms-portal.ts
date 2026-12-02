// TalentLMS Account & Settings → Import - Export → Excel.
import type { Bindings } from '../../auth.server'
import { normalizeEmail } from '../../modules/operator-auth/index.mjs'
import { canonicalJson, sha256, type Json, type ParsedRecord } from '../../modules/import-kit/src/d1/index'
import type { ImportDoorRawSource } from '../../modules/import-kit/src/door/types'
import { all, BeamError, insist } from '../core'
import { supportedLanguage } from '../language'
import { validTimezone } from '../time'
import { importIdentityGuard } from './identity'
import { parseDate } from './source'
import { readXlsx } from './tables'

export const talentLmsPortalNamespace = 'talentlms-portal'
export const portalMaxBytes = 10_000_000
export const portalUserKind = 'portal-user'
export const portalEnrollmentKind = 'portal-enrollment'
export const portalCourseKind = 'portal-course'

const headings = new Map([
  ['login', 'user'], ['course', 'course'], ['usertocourses', 'enrollment'],
  ['group', 'group'], ['branch', 'branch'], ['category', 'category'],
  ['usertogroups', 'user-to-group'], ['usertobranches', 'user-to-branch'],
  ['coursetogroups', 'course-to-group'], ['coursetobranches', 'course-to-branch'],
  ['learningpath', 'learning-path'], ['coursetolearningpaths', 'course-to-learning-path'],
  ['usertolearningpaths', 'user-to-learning-path'], ['learningpathtobranches', 'learning-path-to-branch'],
  ['skill', 'skill'], ['usertoskills', 'user-to-skill'], ['coursetoskills', 'course-to-skill'], ['skillstobranches', 'skill-to-branch'],
])
const key = (text: string) => text.toLowerCase().replace(/[\s_-]+/g, '')
const digest = (...parts: string[]) => sha256(canonicalJson([talentLmsPortalNamespace, ...parts]))
const folded = (text: string) => text.trim().normalize('NFC').toLowerCase()
const pointerPart = (text: string) => text.replaceAll('~', '~0').replaceAll('/', '~1')

type Fields = { label: string; value: string }[]
type Row = { kind: string; pointer: string; fields: Fields; get: (name: string) => string; malformed: boolean }
type Outcome = { rejection: string } | { targetKind: string; targetId: string; value: Json; notes?: string[] }
type PortalUser = { member: string; operator: string; email: string; name: string; username: string; status: 'active' | 'inactive'; language: string | null; timeZone: string | null }
type PortalEnrollment = { source: string; sourceCourse: string; sourceCourseName: string; member: string; name: string; email: string; score: string; reportedStatus: string; reportedEnrolledOn: string; reportedCompletionDate: string; completedOn: string | null; origin: string; historical: true; mappedCourse: null; accepted: null }

function date(value: string, date1904 = false) {
  // The export uses portal locale. Accept numeric Excel dates and unambiguous
  // text dates. Preserve the original local timestamp separately in all cases.
  if (date1904 && /^\d+(\.\d+)?$/.test(value)) value = String(Number(value) + 1462)
  const dmy = parseDate(value, 'DMY'), mdy = parseDate(value, 'MDY')
  return dmy && mdy && dmy !== mdy ? null : dmy ?? mdy
}

export function talentLmsPortalSource(env: Bindings, ownerPrincipalId: string, discardErasedUpload: (digest: string) => Promise<void>): ImportDoorRawSource {
  return {
    format: 'raw',
    ownerPrincipalId,
    async readRaw({bytes, name, sha256: uploadDigest}) {
      insist(/\.xlsx$/i.test(name) && bytes.length <= portalMaxBytes, 'talentlms_portal_workbook_required')
      const sheets = readXlsx(bytes, {includeLocations: true})
      const [people, accounts, imported, refuse] = await Promise.all([
        all<{id: string; email: string | null; username: string | null; operator_id: string | null}>(env, 'SELECT id,lower(email) AS email,lower(username) AS username,operator_id FROM beam_members'),
        all<{id: string; email: string}>(env, 'SELECT id,lower(email) AS email FROM oa_operators'),
        all<{id: string; payload: string}>(env, 'SELECT id,payload FROM beam_imported_history WHERE kind=?', portalUserKind),
        importIdentityGuard(env),
      ])
      try { refuse(sheets.flatMap(sheet => sheet.rows)) }
      catch (error) {
        if (error instanceof BeamError && error.code === 'erased_identity') await discardErasedUpload(uploadDigest)
        throw error
      }
      // Workbook certifications or materials may be external Excel links. They
      // are never fetched or exposed as links in Beam.
      const records: ParsedRecord[] = []
      const add = (kind: string, pointer: string, fields: Fields, outcome: Outcome, id = digest(kind, pointer)) => {
        records.push({kind, pointer, sourceId: id, payload: {fields, ...outcome} as Json})
      }
      const rows: Row[] = []
      for (const sheet of sheets) {
        const [header, ...data] = sheet.rows
        if (!header) continue
        const keys = header.map(key)
        const kind = headings.get(keys[0]) ?? 'unsupported-sheet'
        const prefix = '/sheets/' + pointerPart(sheet.name)
        // Name the sensitive field so the kit refuses and removes the whole
        // upload. Return it even when every Users row has a credential.
        const credentialColumns = keys.flatMap((column, index) => column === 'password' || (kind === 'group' && column === 'key') ? [index] : [])
        for (const column of credentialColumns) {
          const credential = data.find(cells => cells[column]?.trim())?.[column]
          if (credential) return [{kind, pointer: prefix, sourceId: digest(kind, prefix), payload: {password: credential}}]
        }
        data.forEach((cells, index) => {
          const fields = Array.from({length: Math.max(header.length, cells.length)}, (_, column) => ({
            label: header[column] || `Column ${column + 1}`, value: cells[column] ?? '',
          }))
          rows.push({kind, pointer: `${prefix}/${sheet.rowNumbers?.[index + 1] ?? index + 2}`, fields,
            get: column => cells[keys.indexOf(column)]?.trim() ?? '',
            malformed: cells.length > header.length || keys.some((column, i) => !!column && keys.indexOf(column) !== i)})
        })
        for (const link of sheet.hyperlinks ?? []) {
          add('workbook-link', `${prefix}/links/${pointerPart(link.reference)}`, [{label: 'Target', value: link.target}], {
            rejection: 'Excel hyperlink: the workbook provides a reference, and Beam has no attachment bytes to import.',
          })
        }
      }
      insist(sheets.some(sheet => headings.has(key(sheet.rows[0]?.[0] ?? ''))), 'talentlms_portal_sheet_required')
      const byEmail = new Map(people.filter(person => person.email).map(person => [person.email, person.id]))
      const byUsername = new Map(people.filter(person => person.username).map(person => [person.username, person.id]))
      const peopleById = new Map(people.map(person => [person.id, person]))
      const accountsById = new Map(accounts.map(account => [account.id, account]))
      const accountByEmail = new Map(accounts.map(account => [account.email, account.id]))
      const priorUsers = new Map(imported.map(row => [row.id, JSON.parse(row.payload) as PortalUser]))
      const emailLogins = new Map<string, Set<string>>()
      const registries = new Map<string, Row[]>()
      // Relationships may use the plain title or TalentLMS's "Title (Code)".
      // A label shared by two courses cannot identify an enrollment.
      const courseTitles = new Map<string, Set<string>>()
      for (const row of rows.filter(row => row.kind === 'course')) {
        const title = row.get('course'), code = row.get('code')
        for (const label of code ? [title, `${title} (${code})`] : [title]) {
          const titles = courseTitles.get(label) ?? new Set<string>()
          titles.add(title)
          courseTitles.set(label, titles)
        }
      }
      const enrollmentTitle = (row: Row) => {
        const titles = courseTitles.get(row.get('course'))
        return titles?.size === 1 ? [...titles][0] : undefined
      }
      for (const row of rows) {
        if (!['user', 'course', 'enrollment'].includes(row.kind)) continue
        const login = folded(row.get(row.kind === 'enrollment' ? 'usertocourses' : 'login'))
        const title = (row.kind === 'enrollment' && enrollmentTitle(row)) || row.get('course')
        const id = row.kind === 'user' ? digest('user', login) : row.kind === 'course' ? digest('course', title) : digest('enrollment', login, title)
        const siblings = registries.get(id) ?? []
        siblings.push(row)
        registries.set(id, siblings)
        if (row.kind === 'user' && row.get('email')) {
          const email = folded(row.get('email'))
          const logins = emailLogins.get(email) ?? new Set<string>()
          logins.add(login)
          emailLogins.set(email, logins)
        }
      }
      const users = new Map<string, PortalUser>()
      const courses = new Map<string, string>()
      const enrollments = new Map<string, Row>()
      // Resolve the people and catalog before processing relationship tabs.
      for (const [id, siblings] of registries) {
        const [row, ...duplicates] = siblings
        const conflict = duplicates.some(other => canonicalJson(other.fields as Json) !== canonicalJson(row.fields as Json))
        if (conflict) {
          for (const item of siblings) add(item.kind, item.pointer, item.fields, {rejection: 'Conflicting rows share the same TalentLMS identity; all are held.'})
          continue
        }
        for (const item of duplicates) add(item.kind, item.pointer, item.fields, {rejection: `Duplicate of ${row.pointer}.`})
        const reject = (rejection: string) => add(row.kind, row.pointer, row.fields, {rejection}, id)
        if (row.malformed) { reject('The row or sheet has ambiguous column headings.'); continue }
        if (row.kind === 'enrollment') { enrollments.set(id, row); continue }
        if (row.kind === 'course') {
          const name = row.get('course')
          if (!name) { reject('Missing TalentLMS course title.'); continue }
          courses.set(name, id)
          add(row.kind, row.pointer, row.fields, {targetKind: portalCourseKind, targetId: id, value: {
            source: 'TalentLMS', sourceId: id, name, code: row.get('code'), category: row.get('category'),
            description: row.get('description'), active: row.get('active'), fields: row.fields, historical: true,
          }}, id)
          continue
        }
        const username = folded(row.get('login')), name = [row.get('firstname'), row.get('lastname')].filter(Boolean).join(' ')
        const active = row.get('active').toLowerCase(), role = row.get('usertype').toLowerCase()
        let email: string
        try { email = normalizeEmail(row.get('email')) } catch { reject('A valid work email is required for a Beam sign-in account.'); continue }
        if (!username || !name || !['yes', 'no', 'true', 'false', '1', '0'].includes(active)) {
          reject('Missing login, name, or explicit TalentLMS Active value.'); continue
        }
        if (role !== 'learner-type' && role !== 'learner') {
          reject('TalentLMS user type requires owner role mapping before provisioning.'); continue
        }
        const user: PortalUser = {member: id, operator: digest('account', username), username, email, name,
          status: ['yes', 'true', '1'].includes(active) ? 'active' : 'inactive', language: row.get('language') || null,
          timeZone: validTimezone(row.get('timezone')) ? row.get('timezone') : null}
        if (user.status === 'active' && row.get('deactivationdate')) {
          reject('Scheduled TalentLMS deactivation requires owner review before granting Beam access.'); continue
        }
        const member = peopleById.get(id), account = accountsById.get(user.operator)
        if ((member || account) && (member?.operator_id !== user.operator || member.email !== email
          || member.username !== username || account?.email !== email)) {
          reject('The TalentLMS login belongs to a different existing Beam identity.'); continue
        }
        const saved = priorUsers.get(id)
        if (emailLogins.get(folded(email))!.size > 1 || (byEmail.has(email) && byEmail.get(email) !== id)
          || (byUsername.has(username) && byUsername.get(username) !== id)
          || (accountByEmail.has(email) && accountByEmail.get(email) !== user.operator)) {
          reject('Work email or login has another owner in the workbook or Beam.'); continue
        }
        if (saved && Object.entries(user).some(([field, value]) => saved[field as keyof PortalUser] !== value)) {
          reject('An imported account changed in TalentLMS. Review the access or directory change in People.'); continue
        }
        users.set(username, user)
        const installed = new Set(['login', 'firstname', 'lastname', 'email', 'active', 'usertype', 'language', ...(user.timeZone ? ['timezone'] : [])])
        const extra = row.fields.filter(field => field.value.trim() && !installed.has(key(field.label))).map(field => field.label)
        const notes = [
          ...(extra.length ? [`Retained workbook fields with no automatic Beam mapping: ${extra.join(', ')}.`] : []),
          ...(row.get('excludefromemails').toLowerCase() === 'yes' ? ['This learner was excluded from TalentLMS emails. Beam has no equivalent notification preference.'] : []),
          ...(user.language && !supportedLanguage(user.language) ? ['Preferred language is stored; Beam does not offer that interface language.'] : []),
        ]
        add(row.kind, row.pointer, row.fields, {targetKind: portalUserKind, targetId: id, value: {source: 'TalentLMS', ...user}, notes}, id)
      }
      for (const [id, row] of enrollments) {
        const user = users.get(folded(row.get('usertocourses'))), title = enrollmentTitle(row), course = title && courses.get(title)
        if (!user || !title || !course) {
          add(row.kind, row.pointer, row.fields, {rejection: 'Enrollment lacks a carried user or an unambiguous carried course.'}, id)
          continue
        }
        const reportedStatus = row.get('status'), reportedCompletionDate = row.get('completiondate')
        const complete = /^completed$/i.test(reportedStatus), completedOn = complete ? date(reportedCompletionDate, sheets[0]?.date1904) : null
        const value: PortalEnrollment = {source: 'TalentLMS', sourceCourse: course, sourceCourseName: title, member: user.member, name: user.name,
          email: user.email, score: row.get('score'), reportedStatus, reportedCompletionDate, reportedEnrolledOn: row.get('enrolledondate'),
          completedOn, origin: 'portal workbook: user to courses', historical: true, mappedCourse: null, accepted: null}
        const notes = complete && !completedOn ? ['Completion date absent, invalid or ambiguous. Stored as historical enrollment with the reported date.'] : []
        const extra = row.fields.filter(field => field.value.trim() && !['usertocourses', 'course', 'status', 'completiondate', 'enrolledondate', 'score'].includes(key(field.label))).map(field => field.label)
        if (extra.length) notes.push(`Retained workbook fields with no automatic Beam mapping: ${extra.join(', ')}.`)
        add(row.kind, row.pointer, row.fields, {targetKind: completedOn ? 'completion' : portalEnrollmentKind, targetId: id, value, notes}, id)
      }
      for (const row of rows.filter(row => !['user', 'course', 'enrollment'].includes(row.kind))) {
        add(row.kind, row.pointer, row.fields, {rejection: row.kind === 'unsupported-sheet'
          ? 'Unrecognized portal export sheet. Row is retained with the workbook.'
          : 'No automatic Beam mapping for this TalentLMS structure or relationship. Owner mapping is required.'})
      }
      return records
    },
    mapping: {
      version: 'talentlms-portal-1',
      map(record) {
        const outcome = record.payload as unknown as Outcome
        if ('rejection' in outcome) return {effects: [], rejection: `${record.location.pointer}: ${outcome.rejection}`}
        return {effects: [{targetKind: outcome.targetKind, targetId: outcome.targetId, value: outcome.value}],
          unmapped: (outcome.notes ?? []).map(note => ({reason: `${record.location.pointer}: ${note}`}))}
      },
    },
  }
}
