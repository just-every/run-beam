// Beam's workforce action runs after the import kit has applied its inert
// workbook data. The same immutable approval identifies the people to provision.
import type { D1Database } from '../../modules/import-kit/src/d1/index'
import { DoorError } from '../../modules/import-kit/src/door/protocol'
import { assertion, authorized, loadSnapshot, planRow, snapshotHeld, sql, statement, transact } from '../../modules/import-kit/src/door/store'
import type { DoorRequest } from '../../modules/import-kit/src/door/types'
import { portalUserKind, talentLmsPortalNamespace } from './talentlms-portal'

const batchSize = 100
const parameters = (ids: string[]) => [portalUserKind, JSON.stringify(ids)]
const candidates = `SELECT id AS member, json_extract(payload,'$.operator') AS operator,
  json_extract(payload,'$.email') AS email, json_extract(payload,'$.name') AS name,
  json_extract(payload,'$.username') AS username, json_extract(payload,'$.status') AS status,
  json_extract(payload,'$.language') AS language, json_extract(payload,'$.timeZone') AS zone
  FROM beam_imported_history WHERE kind=? AND id IN (SELECT value FROM json_each(?))`
const unclaimedMember = `NOT EXISTS(SELECT 1 FROM beam_members m
   WHERE m.id=c.member OR lower(m.email)=c.email OR lower(m.username)=c.username)`

async function accountRows(db: D1Database, ids: string[]) {
  const {results} = await statement(db, sql(`WITH candidates AS (${candidates})
    SELECT c.member AS id, CASE WHEN m.id IS NULL AND o.id IS NULL THEN 'pending'
      WHEN m.email=c.email AND m.name=c.name AND m.username=c.username
        AND m.language IS c.language AND m.time_zone IS c.zone AND m.erased_at IS NULL AND m.erasure_pending=0
        AND o.email=c.email AND o.id=m.operator_id AND o.role='member' AND o.status=c.status
        AND EXISTS(SELECT 1 FROM beam_member_roles WHERE member_id=m.id AND role='learner') THEN 'present'
      ELSE 'changed' END AS status, c.status AS access
    FROM candidates c LEFT JOIN beam_members m ON m.id=c.member LEFT JOIN oa_operators o ON o.id=c.operator
    ORDER BY c.member`, ...parameters(ids))).all<{id: string; status: 'pending' | 'present' | 'changed'; access: 'active' | 'inactive'}>()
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
  // Catch-up can retain a prior marker for a missing or rejected row. It must
  // never act as fresh approval to make that absent or changed person's account.
  const reviewed = new Set(snapshot.plan.entries.filter(entry => entry.source.kind === 'user' && !entry.rejection)
    .map(entry => entry.source.sourceId))
  const users = snapshot.records.filter(record => reviewed.has(record.sourceId))
    .flatMap(record => record.targets.filter(target => target.kind === portalUserKind).map(target => target.id)).sort()
  const ids = users.slice(offset, offset + batchSize)
  if (offset && !ids.length) throw new DoorError('invalid_portal_access_offset', 400)
  const predicate = sql(`(${request.authority.sql}) AND (${approval.sql}) AND (${held.sql})`,
    ...request.authority.params ?? [], ...approval.params ?? [], ...held.params ?? [])
  const eligible = `WITH candidates AS (${candidates}) SELECT c.member AS id FROM candidates c
    WHERE ${unclaimedMember}
      AND NOT EXISTS(SELECT 1 FROM oa_operators o WHERE o.id=c.operator OR lower(o.email)=c.email)`
  const selected = (await statement(db, sql(eligible, ...parameters(ids))).all<{id: string}>()).results.map(person => person.id)
  if (selected.length) {
    const bindings = parameters(selected)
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
  const observed = new Map((await accountRows(db, ids)).map(result => [result.id, result]))
  await check()
  return {
    planId, reviewedFingerprint, nextOffset: offset + batchSize < users.length ? offset + batchSize : null,
    people: ids.map(id => observed.get(id)?.status === 'present'
      ? {id, status: 'present', access: observed.get(id)!.access}
      : {id, status: 'held', reason: 'The reviewed learner identity conflicts with current Beam people or access.'}),
  }
}

export async function portalReconciliation(db: D1Database, sourceIds: {kind: string; sourceId: string; status: string; reason?: string}[]) {
  const ids = sourceIds.filter(record => record.kind === 'user' && record.status !== 'mismatched').map(record => record.sourceId)
  const accounts = {active: 0, inactive: 0, pending: 0, changed: 0}
  const problems = new Map<string, string>()
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    for (const result of await accountRows(db, ids.slice(offset, offset + batchSize))) {
      accounts[result.status === 'present' ? result.access : result.status]++
      if (result.status !== 'present') problems.set(result.id, result.status === 'pending'
        ? 'Learner access is pending or held by an existing Beam identity.'
        : 'The Beam account or directory has changed since the reviewed plan.')
    }
  }
  return {accounts, problems}
}
