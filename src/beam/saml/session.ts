import { authConfig, type Bindings } from '../../auth.server'
// @ts-expect-error Base's copied configuration helpers are internal JavaScript.
import { configure } from '../../modules/operator-auth/config.mjs'
// @ts-expect-error Base's copied token helpers are internal JavaScript.
import { hashToken, opaqueToken } from '../../modules/operator-auth/crypto.mjs'
// @ts-expect-error Base's copied HTTP helpers are internal JavaScript.
import { sessionCookie } from '../../modules/operator-auth/http.mjs'
import { insist, newId, now, one, stmt } from '../core'
import type { verifyResponse } from './protocol'
import { linkedLearner } from './settings'

export const browserNonce = (): string => opaqueToken()
export const browserHash = (env: Bindings, nonce: string): Promise<string> => hashToken(env.SESSION_SECRET, 'beam-saml-browser', nonce)

export async function issueSamlSession(env: Bindings, pin: { id: string; browserHash: string; revision: number }, verified: ReturnType<typeof verifyResponse>) {
  const token: string = opaqueToken()
  const [hash, responseHash, assertionHash]: string[] = await Promise.all([
    hashToken(env.SESSION_SECRET, 'session', token),
    hashToken(env.SESSION_SECRET, 'beam-saml-response', verified.responseId),
    hashToken(env.SESSION_SECRET, 'beam-saml-assertion', verified.assertionId),
  ])
  const id = newId(), at = now()
  const expiry = Math.min(at + 86400_000, verified.sessionExpiry ?? Infinity)
  insist(expiry > at, 'saml_sign_in_refused', 401)
  // One D1 transaction claims both signed IDs, consumes the browser request,
  // and issues the ordinary operator session under the current learner link.
  const wrote = await env.DB.batch([
    stmt(env, `INSERT INTO beam_saml_replays(response_hash,assertion_hash,session_id,expires_at)
      SELECT ?,?,?,? FROM beam_saml_requests r JOIN beam_saml_connection c ON c.singleton=1
      WHERE r.id=? AND r.browser_hash=? AND r.expires_at>? AND r.revision=? AND r.revision=c.revision AND c.enabled=1
        AND (c.valid_until IS NULL OR c.valid_until>?) AND ?>?
      ON CONFLICT DO NOTHING`, responseHash, assertionHash, id, verified.expiresAt,
      pin.id, pin.browserHash, at, pin.revision, at, verified.acceptedUntil, at),
    stmt(env, `DELETE FROM beam_saml_requests WHERE id=?
      AND EXISTS(SELECT 1 FROM beam_saml_replays WHERE session_id=?)`, pin.id, id),
    stmt(env, `INSERT INTO oa_sessions(id,token_hash,operator_id,operator_version,kind,created_at,expires_at)
      SELECT ?,?,o.id,o.version,'native',?,? FROM beam_saml_links l JOIN beam_members m ON m.id=l.member_id
      JOIN oa_operators o ON o.id=m.operator_id
      WHERE l.employee_id=? AND l.employee_id=m.employee_id AND l.operator_id=o.id AND ${linkedLearner}
        AND NOT EXISTS(SELECT 1 FROM oa_domain_rules d WHERE d.domain=substr(o.email,instr(o.email,'@')+1))
        AND EXISTS(SELECT 1 FROM beam_saml_replays WHERE session_id=?)
      RETURNING id`, id, hash, at, expiry, verified.employeeId, id),
    stmt(env, `INSERT INTO beam_saml_sessions(id,member_id)
      SELECT s.id,l.member_id FROM oa_sessions s JOIN beam_saml_links l ON l.operator_id=s.operator_id
      WHERE s.id=? AND l.employee_id=?`, id, verified.employeeId),
  ])
  insist(wrote[2].results.length === 1, 'saml_sign_in_refused', 401)
  return sessionCookie(token, configure(authConfig(env)), Math.floor((expiry - at) / 1000)) as string
}

export async function isSamlSession(env: Bindings, id: string) {
  return !!await one(env, 'SELECT 1 FROM beam_saml_sessions WHERE id=?', id)
}
