import type { Bindings } from '../../auth.server'
import { auditVia, BeamError, insist, newId, now, one, stmt, type Row } from '../core'
import { getStatement, sendStatements } from './xapi-client'
import { lrsAuthorization } from './xapi-catalog'
import { normalizeUuid, statementDigest, type XapiStatement } from './xapi-protocol'
import { CMI5, cmi5Context, type Cmi5Session } from './cmi5-runtime'
export const verbs: Record<string, string> = Object.fromEntries(['launched', 'initialized', 'completed', 'passed', 'failed', 'terminated', 'abandoned', 'waived', 'satisfied'].map(name => [name, ['abandoned', 'waived', 'satisfied'].includes(name) ? `https://w3id.org/xapi/adl/verbs/${name}` : `http://adlnet.gov/expapi/verbs/${name}`]))
function contains(actual: any, expected: any): boolean {
  if (!expected || typeof expected !== 'object') return actual === expected
  return !!actual && typeof actual === 'object' && Object.entries(expected).every(([key, value]) => Array.isArray(value) ? Array.isArray(actual[key]) && value.every(item => actual[key].some((a: any) => contains(a, item))) : contains(actual[key], value))
}
export { contains as cmi5Contains }
export async function prepareCmi5(env: Bindings, value: Cmi5Session, original: XapiStatement, verb: string) {
  const id = normalizeUuid(original.id), digest = await statementDigest(original)
  const prior = await one(env, 'SELECT * FROM beam_cmi5_statements WHERE id=? OR id=? ORDER BY id=? DESC LIMIT 1', id, original.id, id)
  insist(!prior || prior.session_id === value.session.id && prior.digest === digest, 'cmi5_statement_conflict', 409)
  return { id: prior?.id ?? id, digest, original, verb, accepted: prior?.status === 'accepted' }
}

type Cmi5Entry = Awaited<ReturnType<typeof prepareCmi5>>

export async function retainCmi5(env: Bindings, value: Cmi5Session, entries: Cmi5Entry[], confirmAccess?: () => Promise<void>) {
  if (!entries.length) return
  const session = value.session.id, receivedAt = now()
  await env.DB.batch(entries.map(({ id, digest, original, verb }) => stmt(env,
    "INSERT OR IGNORE INTO beam_cmi5_statements(id,session_id,digest,original_json,verb,status,received_at) VALUES(?,?,?,?,?,'pending',?)",
    id, session, digest, JSON.stringify(original), verb, receivedAt)))
  const originals = await Promise.all(entries.map(async ({ id, digest }) => {
    const retained = await one(env, 'SELECT * FROM beam_cmi5_statements WHERE id=?', id)
    insist(retained?.digest === digest && retained.session_id === session, 'cmi5_statement_conflict', 409)
    return JSON.parse(retained.original_json) as XapiStatement
  }))
  try {
    const connection = await lrsAuthorization(env, value.session.connection_id)
    await sendStatements(connection.endpoint, connection.authorization, originals)
    const receipts = await Promise.all(originals.map(async original => {
      const { statement } = await getStatement(connection.endpoint, connection.authorization, original.id)
      insist(contains(statement, original), 'cmi5_lrs_readback_mismatch', 502)
      return statement
    }))
    await confirmAccess?.()
    // Make every verified result visible together, with the existing audit event for each original.
    const acceptedAt = now()
    await env.DB.batch(entries.flatMap(({ id, digest, verb }, index) => [
      stmt(env, "UPDATE beam_cmi5_statements SET status='accepted',accepted_at=?,lrs_stored=?,failure=NULL WHERE id=? AND session_id=? AND digest=? AND status='pending'",
        acceptedAt, receipts[index].stored ?? null, id, session, digest),
      stmt(env, "INSERT INTO beam_audit(at,actor,action,subject,detail,via) SELECT ?,?,'cmi5.statement',?,?,? WHERE changes()=1",
        acceptedAt, value.actor.id, id, JSON.stringify({ session: value.session.session_uuid, verb }), auditVia(value.actor)),
    ]))
  } catch (error) {
    const failure = error instanceof BeamError ? error.code : 'cmi5_lrs_unavailable'
    await env.DB.batch(entries.map(({ id, digest }) => stmt(env, "UPDATE beam_cmi5_statements SET failure=? WHERE id=? AND session_id=? AND digest=? AND status='pending'", failure, id, session, digest)))
    throw error
  }
}
export async function recordCmi5(env: Bindings, value: Cmi5Session, verb: string) {
  const prior = await one(env, 'SELECT original_json FROM beam_cmi5_statements WHERE session_id=? AND verb=? ORDER BY rowid LIMIT 1', value.session.id, verb)
  const context: Row = cmi5Context(value)
  if (verb === 'launched') context.extensions = { ...context.extensions, [`${CMI5}context/extensions/launchmode`]: value.session.preview ? 'Browse' : 'Normal', [`${CMI5}context/extensions/moveon`]: value.sco.moveOn, ...(value.sco.masteryScore === null ? {} : { [`${CMI5}context/extensions/masteryscore`]: value.sco.masteryScore }) }
  const original = prior ? JSON.parse(prior.original_json) : { id: newId(), actor: value.identity, verb: { id: verbs[verb] }, object: { objectType: 'Activity', id: verb === 'satisfied' ? value.pkg.manifest.courseIri : value.sco.id, ...(verb === 'satisfied' ? { definition: { type: `${CMI5}activitytype/course` } } : {}) }, context, timestamp: new Date().toISOString() }
  const entry = await prepareCmi5(env, value, original, verb)
  if (!entry.accepted) await retainCmi5(env, value, [entry])
}
