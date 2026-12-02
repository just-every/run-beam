// Beam's workforce action runs after the import kit has applied its inert
// workbook data. The same immutable approval identifies the people to provision.
import { canonicalJson, type D1Database, type Json } from '../../modules/import-kit/src/d1/index'
import type { reconcile } from '../../modules/import-kit/src/door/jobs'
import { recordKey } from '../../modules/import-kit/src/door/inventory'
import { DoorError } from '../../modules/import-kit/src/door/protocol'
import { assertion, authorized, loadSnapshot, planRow, snapshotHeld, sql, statement, transact } from '../../modules/import-kit/src/door/store'
import type { DoorRequest, DoorSnapshot } from '../../modules/import-kit/src/door/types'
import { portalUserKind, talentLmsPortalNamespace } from './talentlms-portal'

const batchSize = 100
type Candidate = {id: string; payload: string}
const parameters = (people: Candidate[]) => [portalUserKind, JSON.stringify(people)]
// The approved snapshot supplies both identity and canonical payload. Compare
// them again in each write so a later native correction cannot authorize access.
const candidates = `SELECT id AS member, json_extract(payload,'$.operator') AS operator,
  json_extract(payload,'$.email') AS email, json_extract(payload,'$.name') AS name,
  json_extract(payload,'$.username') AS username, json_extract(payload,'$.status') AS status,
  json_extract(payload,'$.language') AS language, json_extract(payload,'$.timeZone') AS zone
  FROM beam_imported_history WHERE kind=? AND (id,payload) IN (
    SELECT json_extract(value,'$.id'), json_extract(value,'$.payload') FROM json_each(?))`
const unclaimedMember = `NOT EXISTS(SELECT 1 FROM beam_members m
   WHERE m.id=c.member OR lower(m.email)=c.email OR lower(m.username)=c.username)`

async function accountRows(db: D1Database, people: Candidate[]) {
  const {results} = await statement(db, sql(`WITH candidates AS (${candidates})
    SELECT c.member AS id, CASE WHEN m.id IS NULL AND o.id IS NULL THEN 'pending'
      WHEN m.email=c.email AND m.name=c.name AND m.username=c.username
        AND m.language IS c.language AND m.time_zone IS c.zone AND m.erased_at IS NULL AND m.erasure_pending=0
        AND o.email=c.email AND o.id=m.operator_id AND o.role='member' AND o.status=c.status
        AND EXISTS(SELECT 1 FROM beam_member_roles WHERE member_id=m.id AND role='learner')
        AND NOT EXISTS(SELECT 1 FROM beam_member_roles WHERE member_id=m.id AND role<>'learner') THEN 'present'
      ELSE 'changed' END AS status, c.status AS access
    FROM candidates c LEFT JOIN beam_members m ON m.id=c.member LEFT JOIN oa_operators o ON o.id=c.operator
    ORDER BY c.member`, ...parameters(people))).all<{id: string; status: 'pending' | 'present' | 'changed'; access: 'active' | 'inactive'}>()
  return results
}

export async function activatePortalPeople(request: DoorRequest, input: unknown) {
  if (request.access.namespace !== talentLmsPortalNamespace) throw new DoorError('unknown_import_source', 400)
  if (!input || typeof input !== 'object') throw new DoorError('invalid_input', 400)
  const {planId, reviewedFingerprint, offset = 0} = input as {planId?: string; reviewedFingerprint?: string; offset?: number}
  if (typeof planId !== 'string' || !/^[a-f0-9-]{36}$/.test(planId) || typeof reviewedFingerprint !== 'string'
    || !/^[a-f0-9]{64}$/.test(reviewedFingerprint) || !Number.isSafeInteger(offset) || offset < 0 || offset % batchSize) {
    throw new DoorError('invalid_portal_access_input', 400)
  }
  const grant = request.access, db = request.options.database
  if (request.via === 'grant' && grant.fingerprint !== reviewedFingerprint) throw new DoorError('fingerprint_mismatch', 403)
  await authorized(request)
  const row = await planRow(request, planId)
  if (row.fingerprint !== reviewedFingerprint) throw new DoorError('fingerprint_mismatch', 403)
  const held = snapshotHeld(planId)
  const approval = sql(`EXISTS(SELECT 1 FROM ik_door_namespaces n
    JOIN ik_door_plans p ON p.id=n.head_id JOIN ik_jobs j ON j.id=p.job_id
    JOIN ik_door_approvals a ON a.plan_id=p.id
    WHERE n.installation_id=? AND n.namespace=? AND n.pending_id IS NULL AND p.id=?
      AND j.state='completed' AND a.fingerprint=? AND a.owner=?
      AND (? IS NULL OR (a.approval_id=? AND a.approved_at=?)))`,
    grant.installationId, grant.namespace, planId, reviewedFingerprint, grant.email,
    grant.approvalRecordId ?? null, grant.approvalRecordId ?? null, grant.approvedAt ?? null)
  const check = async () => {
    await authorized(request)
    const ready = await statement(db, sql(`SELECT (${approval.sql}) AS approved, (${held.sql}) AS held`, ...approval.params ?? [], ...held.params ?? [])).first()
    if (!ready?.held) throw new DoorError('snapshot_withdrawn', 410)
    if (!ready.approved) throw new DoorError('portal_access_requires_current_approved_import', 409)
  }
  await check()
  const snapshot = await loadSnapshot(request, row)
  if (request.via === 'grant' && Boolean(snapshot.standingApproval) !== (grant.catchup === 'bounded')) {
    throw new DoorError('standing_approval_mismatch')
  }
  if (snapshot.sourceCount > grant.maxRecords || snapshot.plan.source.artifacts.some(file => file.size > grant.maxBytes)) {
    throw new DoorError('plan_exceeds_grant_quota')
  }
  const users = reviewedPeople(snapshot)
  const people = users.slice(offset, offset + batchSize)
  if (offset && !people.length) throw new DoorError('invalid_portal_access_offset', 400)
  const predicate = sql(`(${request.authority.sql}) AND (${approval.sql}) AND (${held.sql})`,
    ...request.authority.params ?? [], ...approval.params ?? [], ...held.params ?? [])
  const eligible = `WITH candidates AS (${candidates}) SELECT c.member AS id FROM candidates c
    WHERE ${unclaimedMember}
      AND NOT EXISTS(SELECT 1 FROM oa_operators o WHERE o.id=c.operator OR lower(o.email)=c.email)`
  const selected = (await statement(db, sql(eligible, ...parameters(people))).all<{id: string}>()).results.map(person => person.id)
  if (selected.length) {
    const selectedIds = new Set(selected)
    const bindings = parameters(people.filter(person => selectedIds.has(person.id)))
    try {
      // Recheck the selected idle identities inside the same transaction as
      // the account, directory row and learner role. Never grant an existing
      // identity a role or change its active status during replay.
      await transact(db, predicate, [
        assertion(sql(`SELECT (SELECT count(*) FROM (${eligible}))=?`, ...bindings, selected.length)),
        sql(`WITH candidates AS (${candidates})
          INSERT INTO oa_operators(id,email,display_name,role,status,created_at)
          SELECT operator,email,name,'member',status,unixepoch()*1000 FROM candidates`, ...bindings),
        sql(`WITH candidates AS (${candidates})
          INSERT INTO beam_members(id,email,name,created_at,operator_id,username,language,time_zone)
          SELECT member,email,name,unixepoch()*1000,operator,username,language,zone FROM candidates`, ...bindings),
        sql(`WITH candidates AS (${candidates})
          INSERT INTO beam_member_roles(member_id,role) SELECT member,'learner' FROM candidates`, ...bindings),
        sql(`INSERT INTO beam_audit(at,actor,action,subject,detail) VALUES
          (unixepoch()*1000,?,'person.portal-import',?,json_object('count',?))`, request.options.ownerPrincipalId, planId, selected.length),
      ])
    } catch (error) { await check(); throw error }
  }
  const observed = new Map((await accountRows(db, people)).map(result => [result.id, result]))
  await check()
  return {
    planId, reviewedFingerprint, nextOffset: offset + batchSize < users.length ? offset + batchSize : null,
    people: people.map(({id}) => observed.get(id)?.status === 'present'
      ? {id, status: 'present', access: observed.get(id)!.access}
      : {id, status: 'held', reason: 'The reviewed learner identity conflicts with current Beam people or access.'}),
  }
}

function reviewedPeople(snapshot: DoorSnapshot): Candidate[] {
  // A retained target for an absent or rejected row cannot authorize an account.
  const payloads = new Map<string, string>()
  for (const entry of snapshot.plan.entries) {
    if (entry.source.kind !== 'user' || entry.rejection) continue
    const outcome = entry.source.payload as {targetKind?: string; value?: Json}
    if (outcome.targetKind === portalUserKind && outcome.value) {
      payloads.set(entry.source.sourceId, canonicalJson(outcome.value))
    }
  }
  return snapshot.records.flatMap(record => {
    const payload = payloads.get(record.sourceId)
    return record.kind === 'user' && payload && record.targets.some(target => target.kind === portalUserKind && target.id === record.sourceId)
      ? [{id: record.sourceId, payload}] : []
  }).sort((a, b) => a.id.localeCompare(b.id))
}

export async function portalReconciliation(request: DoorRequest, receipt: Awaited<ReturnType<typeof reconcile>>) {
  const row = await planRow(request, receipt.planId)
  const snapshot = await loadSnapshot(request, row)
  const entries = new Map(snapshot.plan.entries.map(entry => [recordKey(entry.source), entry]))
  const sourceIds = receipt.sourceIds.filter(record => entries.has(recordKey(record)))
  const retainedFromPrevious = receipt.sourceIds.filter(record => !entries.has(recordKey(record)))
  const checked = new Map(sourceIds.map(record => [recordKey(record), record]))
  const accounts = {active: 0, inactive: 0, pending: 0, changed: 0}
  const users = reviewedPeople(snapshot)
  for (let offset = 0; offset < users.length; offset += batchSize) {
    const batch = users.slice(offset, offset + batchSize)
    const observed = new Map((await accountRows(request.options.database, batch)).map(result => [result.id, result]))
    for (const {id} of batch) {
      const record = checked.get(recordKey({kind: 'user', sourceId: id}))!
      const person = observed.get(id)
      if (record.status !== 'mismatched' && person?.status === 'present') { accounts[person.access]++; continue }
      const pending = record.status !== 'mismatched' && person?.status === 'pending'
      accounts[pending ? 'pending' : 'changed']++
      record.status = 'mismatched'
      record.reason = pending ? 'Learner access is pending or held by an existing Beam identity.'
        : 'The staged learner, Beam account or directory differs from the reviewed plan.'
    }
  }
  const counts = {sourceRecords: sourceIds.length, present: 0, explained: 0, mismatched: 0,
    nativeTargets: 0, byKind: {} as Record<string, number>}
  for (const record of snapshot.records) {
    const key = recordKey(record), result = checked.get(key)
    if (!result) continue
    if (result.status === 'mismatched') { counts.mismatched++; continue }
    if (result.status === 'explained') counts.explained++
    else counts.present++
    const entry = entries.get(key)!
    if (entry.rejection || 'rejection' in (entry.source.payload as object)) continue
    for (const target of record.targets) {
      counts.nativeTargets++
      counts.byKind[target.kind] = (counts.byKind[target.kind] ?? 0) + 1
    }
  }
  await authorized(request)
  return {...receipt, ok: receipt.ok && !counts.mismatched, counts, accounts, sourceIds, retainedFromPrevious}
}
