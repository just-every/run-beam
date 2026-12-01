import { message, t } from './messages'
import type { Language } from './language'
// LEARN-010: policy acknowledgments and electronic signatures on an exact
// source version. The person opens the document first, then acknowledges,
// signs (typing their own name) or declines with a reason. Each decision keeps
// the document's digest, the intent, the signer, the time and the sign-in
// method, and downloads as evidence. A new version of the source asks everyone
// again in a separate requirement. Acknowledgments never write completions:
// signing a policy is not assessed learning.
import type { Bindings } from '../auth.server'
import { isManager, requireRole, type Actor } from './actor'
import { BeamError, all, auditVia, commit, insist, newId, now, one, stmt, type Row } from './core'
import { serve } from './files'
import type { Input } from './input'
import { inScope, requireLearnerScope } from './scope'

const KINDS = ['acknowledgment', 'signature']
const IDENTITY: Record<string, string> = { native: 'emailed sign-in link', oidc: 'single sign-on', password: 'password', dev: 'local development identity', review: 'review session' }

const SELECT = `SELECT k.*, s.title AS source_title, v.number AS version_number, v.filename, v.media_type, v.size, v.sha256, m.name AS learner_name, m.email AS learner_email, rm.name AS requested_by_name,
  (SELECT json_extract(a.detail, '$.locale') FROM beam_audit a WHERE a.subject = k.id AND a.action IN ('acknowledgment.sign', 'acknowledgment.acknowledge') ORDER BY a.at DESC, a.id DESC LIMIT 1) AS intent_locale
  FROM beam_policy_decisions k JOIN beam_sources s ON s.id = k.source_id JOIN beam_source_versions v ON v.id = k.source_version_id JOIN beam_members m ON m.id = k.learner_id JOIN beam_members rm ON rm.id = k.requested_by`

// A program-only request is actionable while its exact policy is required.
// Past decisions remain readable, and independent requests have their own lifecycle.
const VISIBLE = `(k.standalone = 1 OR k.state != 'open' OR EXISTS (
  SELECT 1 FROM beam_privacy_editions e JOIN beam_assignments a ON a.privacy_edition_id = e.id
  JOIN beam_audience_members m ON m.audience_id = e.audience_id AND m.member_id = a.learner_id AND m.left_at IS NULL
  WHERE e.policy_version_id = k.source_version_id AND a.learner_id = k.learner_id AND a.status IN ('open', 'completed')
  AND NOT EXISTS (SELECT 1 FROM beam_privacy_editions next WHERE next.audience_id = e.audience_id AND next.number > e.number)
))`

// Previously issued program assignments may point to the original policy request.
export const PRIVACY_POLICY_DECISION = `ORDER BY k.program_request DESC LIMIT 1`
const decisionTable = (row: Row) => row.program_request ? 'beam_privacy_acknowledgments' : 'beam_acknowledgments'

const intentFor = (row: Row, locale: Language) => message(locale, row.kind === 'signature'
  ? 'I sign “{title}” version {version} electronically and intend this to be my signature.'
  : 'I have read and understood “{title}” version {version}.', { title: row.source_title, version: row.version_number })

function present(row: Row, locale: Language = 'en-US') {
  return {
    id: row.id, kind: row.kind, state: row.state, source: row.source_id, sourceTitle: row.source_title, sourceVersion: row.source_version_id, versionNumber: row.version_number,
    document: { filename: row.filename, mediaType: row.media_type, size: row.size, sha256: row.sha256 },
    learner: row.learner_id, learnerName: row.learner_name, requestedBy: row.requested_by, requestedByName: row.requested_by_name, requestedAt: row.requested_at, previous: row.previous_id,
    viewedAt: row.viewed_at, decidedAt: row.decided_at, intent: row.intent ?? intentFor(row, row.state === 'open' ? locale : 'en-US'), intentLocale: row.state === 'open' ? locale : row.intent_locale ?? null, signature: row.signature, identityMethod: row.identity_method, declineReason: row.decline_reason,
  }
}
export type Acknowledgment = ReturnType<typeof present>

/** The person asked, or a manager. Everyone else gets 404. */
async function load(env: Bindings, actor: Actor, id: string) {
  const row = await one(env, `${SELECT} WHERE k.id = ? AND ${VISIBLE}`, id)
  if (!row || !(row.learner_id === actor.id || (isManager(actor) && inScope(actor, row.learner_id)))) throw new BeamError('not_found', 404)
  return row
}

export async function requestAcknowledgments(env: Bindings, actor: Actor, input: Input) {
  requireRole(actor, 'manager')
  const source = input.text('source')
  const version = await one(env, 'SELECT id FROM beam_source_versions WHERE source_id = ? ORDER BY number DESC LIMIT 1', source)
  insist(version, 'source_not_found', 404)
  const kind = input.text('kind')
  insist(KINDS.includes(kind), 'invalid_kind')
  const learners = new Set(input.list('learners'))
  for (const team of input.list('teams')) for (const row of await all<{ member_id: string }>(env, 'SELECT member_id FROM beam_team_members WHERE team_id = ?', team)) learners.add(row.member_id)
  insist(learners.size > 0, 'learners_required')
  for (const learner of learners) insist(await one(env, 'SELECT 1 FROM beam_members WHERE id = ?', learner), 'person_not_found', 404)
  for (const learner of learners) requireLearnerScope(actor, learner)
  const existing = await all<{ learner_id: string; standalone: number }>(env, 'SELECT learner_id, standalone FROM beam_acknowledgments WHERE source_version_id = ?', version.id)
  const held = new Set(existing.map(row => row.learner_id))
  const created = [...learners].filter(learner => !held.has(learner)).map(learner => ({ id: newId(), learner }))
  const shared = existing.filter(row => !row.standalone && learners.has(row.learner_id)).map(row => row.learner_id)
  const at = now()
  const statements = created.map(item => stmt(env, "INSERT INTO beam_acknowledgments (id, source_id, source_version_id, learner_id, kind, requested_by, requested_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'open') ON CONFLICT(source_version_id, learner_id) DO UPDATE SET standalone = 1", item.id, source, version.id, item.learner, kind, actor.id, at))
  if (shared.length) statements.push(stmt(env, 'UPDATE beam_acknowledgments SET standalone = 1 WHERE source_version_id = ? AND learner_id IN (SELECT value FROM json_each(?))', version.id, JSON.stringify(shared)))
  if (statements.length) await commit(env, statements, { actor, action: 'acknowledgment.request', subject: version.id, detail: { kind, learners: [...created.map(item => item.learner), ...shared] } })
  const assignedIds = new Set(created.length ? (await all<{ id: string }>(env, 'SELECT id FROM beam_acknowledgments WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(created.map(item => item.id)))).map(row => row.id) : [])
  const assigned = created.filter(item => {
    const inserted = assignedIds.has(item.id)
    if (!inserted) held.add(item.learner)
    return inserted
  })
  return { sourceVersion: version.id, created: assigned.map(item => item.id), kept: [...held].filter(learner => learners.has(learner)) }
}

/** Issue the policy in the same batch as its course assignment. */
export const privacyAcknowledgment = (env: Bindings, assignment: string, at: number) => stmt(env, `
  INSERT INTO beam_privacy_acknowledgments (id, source_id, source_version_id, learner_id, kind, previous_id, requested_by, requested_at, state, standalone)
  SELECT lower(hex(randomblob(16))), v.source_id, v.id, a.learner_id, 'acknowledgment',
    (SELECT k.id FROM beam_policy_decisions k JOIN beam_source_versions prior ON prior.id = k.source_version_id
      WHERE k.learner_id = a.learner_id AND k.source_id = v.source_id AND prior.number < v.number
      AND (k.program_request = 1 OR k.standalone = 0 OR EXISTS (
        SELECT 1 FROM beam_assignments older JOIN beam_privacy_editions old ON old.id = older.privacy_edition_id
        WHERE older.learner_id = a.learner_id AND old.audience_id = e.audience_id AND old.policy_version_id = k.source_version_id
          AND older.assigned_at >= k.requested_at))
      ORDER BY prior.number DESC, k.program_request DESC LIMIT 1),
    a.assigned_by, ?, 'open', 0
  FROM beam_assignments a JOIN beam_privacy_editions e ON e.id = a.privacy_edition_id JOIN beam_source_versions v ON v.id = e.policy_version_id
  WHERE a.id = ? AND a.status = 'open'
  ON CONFLICT(source_version_id, learner_id) DO NOTHING`, at, assignment)

/** On a new source version: one new requirement per person who was asked about an earlier one. */
export const askAgainStatements = (env: Bindings, actor: Actor, sourceId: string, versionId: string, at: number) => [
  stmt(env, `INSERT OR IGNORE INTO beam_acknowledgments (id, source_id, source_version_id, learner_id, kind, previous_id, requested_by, requested_at, state)
    SELECT lower(hex(randomblob(16))), k.source_id, ?, k.learner_id, k.kind, k.id, ?, ?, 'open' FROM beam_acknowledgments k JOIN beam_source_versions v ON v.id = k.source_version_id
    WHERE k.source_id = ? AND k.standalone = 1 AND v.number = (SELECT MAX(v2.number) FROM beam_acknowledgments k2 JOIN beam_source_versions v2 ON v2.id = k2.source_version_id WHERE k2.source_id = k.source_id AND k2.learner_id = k.learner_id AND k2.standalone = 1)`, versionId, actor.id, at, sourceId),
]

/** Opening the document through its requirement records that the person viewed it. */
export async function acknowledgmentDocument(env: Bindings, actor: Actor, id: string, download: boolean) {
  const row = await load(env, actor, id)
  insist(!await one(env, 'SELECT 1 FROM beam_unavailable_source_refs WHERE version_id = ?', row.source_version_id), 'not_found', 404)
  if (row.learner_id === actor.id && !row.viewed_at) await commit(env, [stmt(env, `UPDATE ${decisionTable(row)} SET viewed_at = ? WHERE id = ? AND viewed_at IS NULL`, now(), id)], { actor, action: 'acknowledgment.view', subject: id, detail: { sourceVersion: row.source_version_id, sha256: row.sha256 } })
  return serve(env, { filename: row.filename, mediaType: row.media_type, size: row.size, sha256: row.sha256 }, { download })
}

export async function decideAcknowledgment(env: Bindings, actor: Actor, input: Input) {
  const row = await load(env, actor, input.text('acknowledgment'))
  insist(row.learner_id === actor.id, 'not_found', 404)
  insist(!actor.agent, 'forbidden', 403)
  insist(row.state === 'open', 'acknowledgment_decided', 409)
  const decision = input.text('decision')
  insist(decision === 'sign' || decision === 'decline', 'invalid_decision')
  const identity = IDENTITY[actor.sessionKind] ?? actor.sessionKind
  const at = now()
  const save = async (state: 'signed' | 'declined', action: string, detail: unknown, intent: string | null, signature: string | null, reason: string | null) => {
    const [updated] = await env.DB.batch([
      stmt(env, `UPDATE ${decisionTable(row)} AS k SET state = ?, decided_at = ?, identity_method = ?, intent = ?, signature = ?, decline_reason = ?
        WHERE id = ? AND state = 'open' AND ${VISIBLE}
        AND NOT EXISTS (SELECT 1 FROM beam_unavailable_source_refs WHERE version_id = k.source_version_id)`,
        state, at, identity, intent, signature, reason, row.id),
      stmt(env, 'INSERT INTO beam_audit (at, actor, action, subject, detail, via) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1',
        at, actor.id, action, row.id, JSON.stringify(detail), auditVia(actor)),
    ])
    if (updated.meta.changes !== 1) {
      await load(env, actor, row.id)
      throw new BeamError('acknowledgment_decided', 409)
    }
    return { id: row.id, state }
  }
  if (decision === 'decline') {
    const reason = input.text('reason', { max: 2000 })
    return save('declined', 'acknowledgment.decline', { reason, identity }, null, null, reason)
  }
  insist(row.viewed_at, 'document_not_viewed', 409)
  insist(input.text('agree', { optional: true }) === 'yes', 'intent_required')
  const signature = row.kind === 'signature' ? input.text('signature', { max: 160 }) : null
  insist(signature === null || signature.trim().toLowerCase() === actor.name.trim().toLowerCase(), 'signature_must_match_name')
  const locale = actor.locale ?? 'en-US'
  insist(!input.has('intentLocale') || input.text('intentLocale') === locale, 'acknowledgment_language_changed', 409)
  const intent = intentFor(row, locale)
  insist(!input.has('intent') || input.text('intent', { max: 2000 }) === intent, 'acknowledgment_intent_changed', 409)
  return save('signed', `acknowledgment.${row.kind === 'signature' ? 'sign' : 'acknowledge'}`,
    { sourceVersion: row.source_version_id, sha256: row.sha256, intent, locale, signature, identity }, intent, signature, null)
}

export async function acknowledgmentView(env: Bindings, actor: Actor, id: string) {
  return present(await load(env, actor, id), actor.locale)
}

export async function assignmentPrivacyPolicy(env: Bindings, learner: string, assignment: string) {
  return one<{ program: string; title: string; number: number; acknowledgment: string | null }>(env, `
    SELECT s.name AS program, p.title, v.number,
      (SELECT k.id FROM beam_policy_decisions k WHERE k.source_version_id = v.id AND k.learner_id = a.learner_id
        AND k.requested_at <= a.assigned_at AND ${VISIBLE} ${PRIVACY_POLICY_DECISION}) AS acknowledgment
    FROM beam_assignments a JOIN beam_privacy_editions e ON e.id = a.privacy_edition_id
    JOIN beam_audiences s ON s.id = e.audience_id JOIN beam_source_versions v ON v.id = e.policy_version_id
    JOIN beam_sources p ON p.id = v.source_id WHERE a.id = ? AND a.learner_id = ?`, assignment, learner)
}

/** My requirements (every state, every version), and for managers their teams' (ORG-004). */
export async function acknowledgmentList(env: Bindings, actor: Actor) {
  const mine = (await all(env, `${SELECT} WHERE k.learner_id = ? AND ${VISIBLE} ORDER BY k.requested_at DESC, v.number DESC`, actor.id)).map(row => present(row, actor.locale))
  const managed = isManager(actor) ? (await all(env, `${SELECT} WHERE ${VISIBLE} ORDER BY s.title, v.number DESC, m.name`)).filter(row => inScope(actor, row.learner_id)).map(row => present(row, actor.locale)) : []
  return { mine, managed }
}

/** A decided requirement as a plain-text evidence record. */
export async function acknowledgmentEvidence(env: Bindings, actor: Actor, id: string) {
  const item = present(await load(env, actor, id), actor.locale)
  insist(item.state !== 'open', 'acknowledgment_open', 409)
  const tr = (key: string, values = {}) => t(actor, key, values)
  const iso = (value: number | null) => value ? new Date(value).toISOString() : tr('not recorded')
  const text = [
    tr('Beam {kind} evidence {id}', { kind: tr(item.kind), id: item.id }),
    tr('Document: {title}, version {version} ({filename}, {size} bytes)', { title: item.sourceTitle, version: item.versionNumber, filename: item.document.filename, size: item.document.size }),
    tr('Document SHA-256: {hash}', { hash: item.document.sha256 }),
    tr('Person: {name} <{email}>', { name: item.learnerName, email: (await one(env, 'SELECT email FROM beam_members WHERE id = ?', item.learner))!.email ?? '' }),
    tr('Requested by {name} at {date}', { name: item.requestedByName, date: iso(item.requestedAt) }),
    tr('Document opened at {date}', { date: iso(item.viewedAt) }),
    tr('Decision: {decision} at {date}', { decision: tr(item.state === 'signed' ? (item.kind === 'signature' ? 'signed' : 'acknowledged') : 'declined'), date: iso(item.decidedAt) }),
    item.state === 'signed' ? tr('Intent: {intent}', { intent: item.intent }) : tr('Reason: {reason}', { reason: item.declineReason ?? '' }),
    ...(item.state === 'signed' ? [tr('Intent language: {locale}', { locale: item.intentLocale ?? tr('not recorded') })] : []),
    ...(item.signature ? [tr('Typed signature: {signature}', { signature: item.signature })] : []),
    tr('Identity method: {method}', { method: tr(item.identityMethod ?? '') }),
    tr('This records a policy acknowledgment, not a course completion or an assessment of competence.'),
    '',
  ].join('\n')
  return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': `attachment; filename="acknowledgment-${item.id}.txt"`, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } })
}
