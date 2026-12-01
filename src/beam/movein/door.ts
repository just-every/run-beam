// Both the owner screen and RER enter the same retained, reviewed import pipeline.
import { operatorAuth, runtimeBindings, type Bindings } from '../../auth.server'
import { createImportDoorHandler } from '../../modules/import-kit/src/door/index'
import { createImportOperatorHandler, readImportDoorHistory, writeImportDoorSettings } from '../../modules/import-kit/src/door/operator'
import type { D1Database, D1Sql } from '../../modules/import-kit/src/d1/index'
import { readD1ImportUndoReport } from '../../modules/import-kit/src/d1/index'
import { requestDatabase } from '../../modules/import-kit/src/d1/budget'
import { DoorError } from '../../modules/import-kit/src/door/protocol'
import type { DoorRequest } from '../../modules/import-kit/src/door/types'
import { requireOwner, type Actor } from '../actor'
import { BeamError, all, insist, one } from '../core'
import type { Input } from '../input'
import { talentLmsSource, mappingVersion } from './source'
import { trainualSource } from './trainual'
import { doceboMaxBytes, doceboNamespace, doceboSource } from './docebo'
import { historyTargets } from './target'
import { legacyHistory, undoLegacyImport } from './legacy'
import { authorized, doorFence, erasures, loadSnapshot, planRow, sql, transact } from '../../modules/import-kit/src/door/store'

// A fixed seed key survives later claim configuration and remains the door's
// permanent settings/history key. Grants still bind to the configured claim id.
export const importInstallationId = 'beam-history'
export const importNamespace = 'talentlms'
export const trainualNamespace = 'trainual'
const destination = 'history'
const database = (env: Bindings) => env.DB as unknown as D1Database

export function ownerPredicate(actor: Pick<Actor, 'sessionId' | 'id' | 'email'>): D1Sql {
  return { sql: `EXISTS(SELECT 1 FROM oa_sessions s JOIN oa_operators o ON o.id=s.operator_id
    JOIN beam_members m ON m.operator_id=o.id WHERE s.id=? AND m.id=? AND lower(o.email)=?
    AND s.revoked_at IS NULL AND s.expires_at>unixepoch()*1000 AND o.version=s.operator_version
    AND o.status='active' AND o.role='owner'
    AND (s.kind!='oidc' OR EXISTS(SELECT 1 FROM oa_provider_sessions p JOIN oa_auth_settings a
      ON a.singleton=1 AND a.idp_sign_in=1 AND a.generation=p.generation WHERE p.session_id=s.id))
    AND NOT EXISTS(SELECT 1 FROM oa_provider_session_pins pin WHERE pin.session_id=s.id AND NOT EXISTS(
      SELECT 1 FROM oa_identity_providers provider WHERE provider.provider_id=pin.provider_id AND provider.status='linked'
      AND provider.issuer=pin.issuer AND provider.client_id=pin.client_id AND provider.linked_at=pin.linked_at)))`, params: [actor.sessionId, actor.id, actor.email] }
}

const notFound = () => Response.json({error: 'not_found'}, {status: 404, headers: {'cache-control': 'no-store'}})
async function discardErasedUpload(env: Bindings, namespace: string, digest: string) {
  // The raw reader runs after Base verifies authority and the uploaded bytes.
  const scope = 'installation_id=? AND namespace=? AND bundle_sha256=?'
  const keys = [importInstallationId, namespace, digest]
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM ik_door_chunks WHERE upload_id IN (SELECT id FROM ik_door_uploads WHERE ${scope})`).bind(...keys),
    env.DB.prepare(`DELETE FROM ik_door_uploads WHERE ${scope}`).bind(...keys),
  ])
}

export async function beamImportDoor(request: Request, original: Bindings): Promise<Response | null> {
  const path = new URL(request.url).pathname
  if (!path.startsWith('/api/rer/import/') && !path.startsWith('/api/operator/import/')) return null
  const env = runtimeBindings(original)
  const owner = await one<{id: string}>(env, `SELECT m.id FROM beam_members m JOIN oa_operators o ON o.id=m.operator_id
    WHERE o.role='owner' AND o.status='active' AND lower(o.email)=?`, env.OWNER_EMAIL.toLowerCase())
  if (!owner) return notFound()
  let erasedUpload = false
  const discardErasedUploadFor = (namespace: string) => async (digest: string) => {
    await discardErasedUpload(env, namespace, digest)
    erasedUpload = true
  }
  const result = async (response: Promise<Response | null>) => {
    const handled = await response
    return erasedUpload ? Response.json({error: 'source_erased'}, {status: 409, headers: {'cache-control': 'no-store'}}) : handled
  }
  // Both authorities use this allow-list with request-local parser state.
  const source = (name: string) => {
    if (name === importNamespace) return talentLmsSource(env, owner.id)
    if (name === trainualNamespace) return trainualSource(env, owner.id, discardErasedUploadFor(trainualNamespace))
    if (name === doceboNamespace) return doceboSource(env, discardErasedUploadFor(doceboNamespace))
    return null
  }
  const runtime = {database: database(env), targets: historyTargets, ownerPrincipalId: owner.id,
    destination, format: 'json' as const, reversalPolicy: 'preserve-conflicts' as const,
    limits: {maxBytes: 64 * 1024 * 1024, maxRecords: 100_000, maxRecordBytes: 64 * 1024 * 1024}}
  if (path.startsWith('/api/rer/import/')) {
    if (!env.RER_OWNER_CLAIM_PUBLIC_KEYS || !env.RER_OWNER_CLAIM_ISSUER || !env.RER_OWNER_CLAIM_INSTALLATION_ID) return notFound()
    let publicKeys: Record<string, JsonWebKey>
    try { publicKeys = JSON.parse(env.RER_OWNER_CLAIM_PUBLIC_KEYS) } catch { return notFound() }
    return result(createImportDoorHandler({...runtime, source, installationId: importInstallationId,
      claim: {issuer: env.RER_OWNER_CLAIM_ISSUER, installationId: env.RER_OWNER_CLAIM_INSTALLATION_ID,
        appOrigin: env.RER_OWNER_CLAIM_APP_ORIGIN ?? env.AUTH_ORIGIN, expectedEmail: env.OWNER_EMAIL, publicKeys}})(request))
  }
  if (request.headers.has('authorization')) return Response.json({error: 'owner_required'}, {status: 401})
  const namespace = request.headers.get('X-Import-Source') ?? ''
  const listed = await source(namespace)
  if (!listed) return Response.json({error: 'unknown_import_source'}, {status: 400})
  return result(createImportOperatorHandler({...runtime, ...listed, namespace,
    limits: {...runtime.limits, maxBytes: namespace === trainualNamespace ? 10_000_000
      : namespace === doceboNamespace ? doceboMaxBytes : runtime.limits.maxBytes},
    installationId: importInstallationId, appOrigin: env.AUTH_ORIGIN, ownerEmail: env.OWNER_EMAIL,
    async authorize(incoming) {
      // Beam's CSRF policy is the exact app Origin. Never trust a caller's
      // owner id, a delegated bearer credential, or a view-as cookie.
      if (incoming.headers.get('Origin') !== env.AUTH_ORIGIN || incoming.headers.has('authorization')) return null
      const session = await operatorAuth(env).getSession(incoming)
      if (!session || session.operator.role !== 'owner' || session.operator.email.toLowerCase() !== env.OWNER_EMAIL.toLowerCase()) return null
      const predicate = ownerPredicate({id: owner.id, sessionId: session.id, email: env.OWNER_EMAIL.toLowerCase()})
      // A viewer may never mutate as the underlying owner.
      if (incoming.headers.get('cookie')?.split(/;\s*/).some(part => part.startsWith('beam_view=') && part !== 'beam_view=')) return null
      return predicate
    },
  })(request))
}

export async function trainualReview(env: Bindings, actor: Actor, planId: string, fingerprint: string) {
  requireOwner(actor)
  const db = requestDatabase(database(env))
  const epoch = await erasures(db, destination)
  const owner = ownerPredicate(actor)
  const fence = doorFence(importInstallationId, trainualNamespace, destination, epoch)
  const context: DoorRequest = {
    options: { ...trainualSource(env, actor.id), ownerPrincipalId: actor.id, database: db, targets: historyTargets, destination },
    authority: sql(`(${owner.sql}) AND (${fence.sql})`, ...owner.params ?? [], ...fence.params ?? []),
    via: 'operator', epoch,
    access: { action: 'plan', installationId: importInstallationId, namespace: trainualNamespace,
      email: actor.email, maxBytes: 10_000_000, maxChunks: 1024, maxRecords: 100_000 },
  }
  try {
    await authorized(context)
    const row = await planRow(context, planId)
    insist(row.fingerprint === fingerprint, 'plan_custody_mismatch', 409)
    const snapshot = await loadSnapshot(context, row)
    await authorized(context)
    return snapshot.plan.entries
  } catch (error) {
    if (error instanceof DoorError) throw new BeamError(error.code, error.status, error.details)
    throw error
  }
}

export async function doceboReviewEntries(env: Bindings, actor: Actor, id: string, fingerprint: string) {
  requireOwner(actor)
  const db = requestDatabase(database(env))
  const epoch = await erasures(db, destination)
  const owner = ownerPredicate(actor), fence = doorFence(importInstallationId, doceboNamespace, destination, epoch)
  const context: DoorRequest = {
    options: { ...doceboSource(env, digest => discardErasedUpload(env, doceboNamespace, digest)), ownerPrincipalId: actor.id, database: db, targets: historyTargets, destination },
    authority: sql(`(${owner.sql}) AND (${fence.sql})`, ...owner.params ?? [], ...fence.params ?? []),
    via: 'operator', epoch,
    access: { action: 'plan', installationId: importInstallationId, namespace: doceboNamespace,
      email: actor.email, maxBytes: doceboMaxBytes, maxChunks: 1024, maxRecords: 100_000 },
  }
  try {
    await authorized(context)
    const row = await planRow(context, id)
    insist(row.fingerprint === fingerprint, 'plan_custody_mismatch', 409)
    const snapshot = await loadSnapshot(context, row)
    await authorized(context)
    return snapshot.plan.entries
  } catch (error) {
    if (error instanceof DoorError) throw new BeamError(error.code, error.status, error.details)
    throw error
  }
}

export async function importSettings(env: Bindings, actor: Actor) {
  requireOwner(actor)
  // Seed initialization never overwrites a concurrent explicit enable action.
  // Keep authority stable before and after INSERT OR IGNORE; absence is not an
  // authority predicate because the insert itself changes it.
  await transact(database(env), ownerPredicate(actor), [
    sql('INSERT OR IGNORE INTO ik_door_settings(installation_id,enabled) VALUES(?,0)', importInstallationId),
  ])
  const row = await one<{enabled: number}>(env, 'SELECT enabled FROM ik_door_settings WHERE installation_id=?', importInstallationId)
  insist(row, 'import_settings_not_found', 503)
  const revokedKeys = (await all<{kid: string}>(env, 'SELECT kid FROM ik_door_revoked_keys WHERE installation_id=? ORDER BY kid', importInstallationId)).map(row => row.kid)
  return {enabled: row.enabled === 1, revokedKeys, configured: !!(env.RER_OWNER_CLAIM_PUBLIC_KEYS && env.RER_OWNER_CLAIM_ISSUER && env.RER_OWNER_CLAIM_INSTALLATION_ID)}
}
export async function saveImportSettings(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  const revoke = input.text('revokeKey', {optional: true, max: 64})
  await writeImportDoorSettings(database(env), importInstallationId, {enabled: input.flag('enabled'), revokedKids: revoke ? [revoke] : []}, ownerPredicate(actor))
  return importSettings(env, actor)
}

export async function importJobs(env: Bindings, actor: Actor) {
  requireOwner(actor)
  const [rows, legacy] = await Promise.all([
    readImportDoorHistory(database(env), importInstallationId, ownerPredicate(actor)),
    legacyHistory(env, actor, ownerPredicate(actor)),
  ])
  const current = await Promise.all(rows.map(async row => {
    const job = await one<{namespace: string; mapping_version: string; total: number}>(env, 'SELECT namespace,mapping_version,total FROM ik_jobs WHERE id=?', row.jobId)
    insist(job, 'import_job_not_found', 404)
    const report = row.state === 'undone' ? await readD1ImportUndoReport(row.jobId, {
      destination: 'history', namespace: job.namespace, mappingVersion: job.mapping_version || mappingVersion,
      storage: {database: database(env), targets: historyTargets}, authorization: {principalId: actor.id, predicate: () => ownerPredicate(actor)},
    }) : null
    return {...row, legacy: false as const, id: row.jobId, appliedAt: Date.parse(row.approvedAt), effects: job.total,
      retained: report?.dispositions.filter(item => item.disposition === 'retained').map(item => ({target: item.targetId, reason: item.reason})) ?? []}
  }))
  return [...current, ...legacy].sort((a, b) => (b.appliedAt ?? 0) - (a.appliedAt ?? 0) || a.id.localeCompare(b.id))
}

export async function legacyUndo(env: Bindings, actor: Actor, legacyJobId: string) {
  return undoLegacyImport(env, actor, legacyJobId, ownerPredicate(actor))
}
