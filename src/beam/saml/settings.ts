import type { Bindings } from '../../auth.server'
import { requireOwner, type Actor } from '../actor'
import { all, commit, insist, now, one, stmt } from '../core'
import type { Input } from '../input'
import { idpMetadata } from './protocol'
import { maxXmlBytes } from './xml'

type Connection = {
  issuer: string; sso_url: string; certificates: string; employee_attribute: string;
  valid_until: number | null; enabled: number; revision: number
}

export const connection = (env: Bindings) => one<Connection>(env, 'SELECT * FROM beam_saml_connection WHERE singleton=1')
export async function enabledConnection(env: Bindings) {
  const current = await connection(env)
  return current?.enabled && (current.valid_until === null || current.valid_until > now()) ? current : null
}

// Share the eligibility predicate between explicit linking and session issuance.
export const linkedLearner = `m.employment<>'terminated' AND m.erased_at IS NULL AND m.erasure_pending=0
  AND o.role='member' AND o.status='active'
  AND EXISTS(SELECT 1 FROM beam_member_roles r WHERE r.member_id=m.id AND r.role='learner')`

function requireSettingsOwner(actor: Actor) {
  requireOwner(actor)
  insist(!actor.agent && !actor.viewAs && ['native', 'oidc'].includes(actor.sessionKind), 'ordinary_owner_required', 403)
}

export async function samlView(env: Bindings, actor: Actor) {
  requireSettingsOwner(actor)
  const current = await connection(env)
  const links = await all<{ id: string; name: string; employeeId: string }>(env,
    'SELECT m.id,m.name,l.employee_id AS employeeId FROM beam_saml_links l JOIN beam_members m ON m.id=l.member_id ORDER BY m.name,m.id')
  return { current, links }
}

export async function configureSaml(env: Bindings, actor: Actor, input: Input) {
  requireSettingsOwner(actor)
  const employeeAttribute = input.text('employeeAttribute', { max: 255 })
  const file = await input.file('metadata', { maxBytes: maxXmlBytes })
  insist(file, 'missing_metadata')
  const at = now()
  const metadata = (() => {
    try { return idpMetadata(file.bytes, at) }
    catch { insist(false, 'invalid_saml_metadata') }
  })()
  await commit(env, [stmt(env, `INSERT INTO beam_saml_connection
    (singleton,issuer,sso_url,certificates,employee_attribute,valid_until,enabled,revision) VALUES(1,?,?,?,?,?,1,1)
    ON CONFLICT(singleton) DO UPDATE SET issuer=excluded.issuer,sso_url=excluded.sso_url,certificates=excluded.certificates,
      employee_attribute=excluded.employee_attribute,valid_until=excluded.valid_until,enabled=1,revision=revision+1`,
    metadata.issuer, metadata.ssoUrl, JSON.stringify(metadata.certificates), employeeAttribute, metadata.validUntil)],
  { actor, action: 'saml.configure', subject: 'saml' })
  return { enabled: true }
}

export async function disableSaml(env: Bindings, actor: Actor) {
  requireSettingsOwner(actor)
  await commit(env, [stmt(env, 'UPDATE beam_saml_connection SET enabled=0,revision=revision+1 WHERE singleton=1 AND enabled=1')],
    { actor, action: 'saml.disable', subject: 'saml' })
  return { enabled: false }
}

export async function linkSamlLearner(env: Bindings, actor: Actor, input: Input) {
  requireSettingsOwner(actor)
  const current = await enabledConnection(env)
  insist(current, 'saml_not_enabled', 409)
  const employeeId = input.text('employeeId', { max: 100 })
  const member = await one<{ id: string; operator_id: string }>(env, `SELECT m.id,m.operator_id FROM beam_members m
    JOIN oa_operators o ON o.id=m.operator_id WHERE m.employee_id=? AND ${linkedLearner}`, employeeId)
  insist(member, 'saml_learner_not_found', 404)
  // After a concurrent roster or trust change, refuse both the link and its audit.
  try {
    await commit(env, [
      stmt(env, `INSERT INTO beam_saml_links(member_id,operator_id,employee_id)
        SELECT m.id,m.operator_id,m.employee_id FROM beam_members m JOIN oa_operators o ON o.id=m.operator_id
        JOIN beam_saml_connection c ON c.singleton=1
        WHERE m.id=? AND m.operator_id=? AND m.employee_id=? AND c.enabled=1 AND c.revision=? AND ${linkedLearner}
        ON CONFLICT(member_id) DO NOTHING`, member.id, member.operator_id, employeeId, current.revision),
      stmt(env, `SELECT CASE WHEN EXISTS(SELECT 1 FROM beam_saml_links l JOIN beam_saml_connection c ON c.singleton=1
        WHERE l.member_id=? AND l.operator_id=? AND l.employee_id=? AND c.enabled=1 AND c.revision=?)
        THEN 1 ELSE json_extract('[]', '$[saml_link_changed') END`, member.id, member.operator_id, employeeId, current.revision),
    ], { actor, action: 'saml.link', subject: member.id })
  } catch (error) {
    if (String(error).includes('saml_link_changed')) insist(false, 'saml_link_changed', 409)
    throw error
  }
  return { id: member.id }
}

export async function unlinkSamlLearner(env: Bindings, actor: Actor, input: Input) {
  requireSettingsOwner(actor)
  const member = input.text('member')
  insist(await one(env, 'SELECT 1 FROM beam_saml_links WHERE member_id=?', member), 'saml_learner_not_found', 404)
  await commit(env, [stmt(env, 'DELETE FROM beam_saml_links WHERE member_id=?', member)], { actor, action: 'saml.unlink', subject: member })
  return { id: member }
}
