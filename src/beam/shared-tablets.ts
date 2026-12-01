import type { Bindings } from '../auth.server'
import { requireOwner, type Actor } from './actor'
import { all, commit, insist, newId, now, one, sha256Hex, stmt } from './core'
import type { Input } from './input'
import type { Session } from '../modules/operator-auth/index.mjs'

export const TABLET_IDLE_MS = 5 * 60_000
export const TABLET_SIGNIN = '/auth/tablet'
export const TABLET_SCRIPT = '/auth/tablet/client.js'
const PAIR_MS = 15 * 60_000
function nameFor(env: Bindings) {
  if (env.AUTH_LOCAL !== 'true') return '__Host-beam_tablet'
  const origin = new URL(env.AUTH_ORIGIN)
  return `beam_tablet_${origin.port || (origin.protocol === 'https:' ? '443' : '80')}`
}
const opaque = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), value => value.toString(16).padStart(2, '0')).join('')
const hash = (value: string) => sha256Hex(new TextEncoder().encode(value))

export function tabletCookie(request: Request, env: Bindings): string | undefined {
  const prefix = nameFor(env) + '='
  const entries = (request.headers.get('cookie') ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(prefix))
  const value = entries[0]?.slice(prefix.length)
  return entries.length === 1 && value && /^[a-f0-9]{48}$/.test(value) ? value : undefined
}

export async function registerTablet(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  insist(!actor.agent, 'human_required', 403)
  const id = newId(), name = input.text('name', { max: 80 }), code = opaque(), expiresAt = now() + PAIR_MS
  await commit(env, [stmt(env, 'INSERT INTO beam_shared_tablets(id,name,pair_hash,pair_expires_at) VALUES(?,?,?,?)', id, name, await hash(code), expiresAt)],
    { actor, action: 'tablet.register', subject: id, detail: { name } })
  return { id, code, expiresAt }
}

export async function revokeTablet(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  insist(!actor.agent, 'human_required', 403)
  const id = input.text('tablet')
  insist(await one(env, 'SELECT 1 FROM beam_shared_tablets WHERE id=?', id), 'tablet_not_found', 404)
  const time = now()
  await commit(env, [stmt(env, 'UPDATE beam_shared_tablets SET revoked_at=COALESCE(revoked_at,?),pair_hash=NULL,session_id=NULL,switched_at=? WHERE id=?', time, time, id)],
    { actor, action: 'tablet.revoke', subject: id })
}

export function listTablets(env: Bindings, actor: Actor) {
  requireOwner(actor)
  return all<{ id: string; name: string; paired_at: number | null; revoked_at: number | null; pair_expires_at: number }>(
    env, 'SELECT id,name,paired_at,revoked_at,pair_expires_at FROM beam_shared_tablets ORDER BY pair_expires_at DESC')
}

export async function pairTablet(env: Bindings, input: Input) {
  const code = input.text('code', { max: 48 })
  insist(/^[a-f0-9]{48}$/.test(code), 'invalid_pairing_code', 403)
  const secret = opaque(), codeHash = await hash(code), browserHash = await hash(secret), time = now()
  insist(await one(env, `UPDATE beam_shared_tablets SET browser_hash=?,pair_hash=NULL,paired_at=?
    WHERE pair_hash=? AND pair_expires_at>? AND revoked_at IS NULL RETURNING id`, browserHash, time, codeHash, time), 'invalid_pairing_code', 403)
  return `${nameFor(env)}=${secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${new URL(env.AUTH_ORIGIN).protocol === 'https:' ? '; Secure' : ''}`
}

export async function pairedTablet(env: Bindings, request: Request) {
  const secret = tabletCookie(request, env)
  return secret ? one<{ id: string; session_id: string | null }>(env,
    'SELECT id,session_id FROM beam_shared_tablets WHERE browser_hash=? AND revoked_at IS NULL', await hash(secret)) : null
}

export async function hasTabletSession(env: Bindings, session: string) {
  return !!await one(env, 'SELECT 1 FROM beam_shared_tablets WHERE session_id=?', session)
}

export async function tabletSession(env: Bindings, request: Request, session: Session): Promise<(Session & { tablet?: true }) | null> {
  // A paired browser can only use its current tablet session. A replay of
  // that session on another browser must also prove the tablet registration.
  const secret = tabletCookie(request, env)
  if (secret) return (await pairedTablet(env, request))?.session_id === session.id ? { ...session, tablet: true } : null
  if (session.kind !== 'password') return session
  const ordinary = await one(env, `SELECT 1 FROM oa_sessions s WHERE s.id=? AND s.revoked_at IS NULL AND s.expires_at>?
    AND NOT EXISTS(SELECT 1 FROM beam_shared_tablets WHERE session_id=s.id)`, session.id, now())
  return ordinary ? session : null
}

export async function startTabletSession(env: Bindings, tablet: string, session: string) {
  const time = now()
  const [linked] = await env.DB.batch([
    stmt(env, `UPDATE beam_shared_tablets SET session_id=?,switched_at=? WHERE id=? AND revoked_at IS NULL AND
      EXISTS (SELECT 1 FROM oa_sessions WHERE id=? AND revoked_at IS NULL AND expires_at>?) RETURNING id`, session, time, tablet, session, time),
    stmt(env, `UPDATE oa_sessions SET expires_at=MIN(expires_at,?) WHERE id=? AND
      EXISTS (SELECT 1 FROM beam_shared_tablets WHERE id=? AND session_id=?)`, time + TABLET_IDLE_MS, session, tablet, session),
  ])
  insist(linked.results.length === 1, 'invalid_credentials', 401)
}

export async function touchTabletSession(env: Bindings, session: string) {
  const time = now()
  return one<{ expires_at: number }>(env, `UPDATE oa_sessions SET expires_at=? WHERE id=? AND revoked_at IS NULL AND expires_at>?
    AND EXISTS(SELECT 1 FROM beam_shared_tablets WHERE session_id=? AND revoked_at IS NULL) RETURNING expires_at`,
    time + TABLET_IDLE_MS, session, time, session)
}

export async function endTabletSession(env: Bindings, tablet: string, session: string) {
  return one(env, `UPDATE beam_shared_tablets SET session_id=NULL,switched_at=?
    WHERE id=? AND session_id=? RETURNING id`, now(), tablet, session)
}
