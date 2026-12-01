import type { Bindings } from '../../auth.server'
import { insist, newId, now, one, stmt } from '../core'
import { h, page } from '../ui/html'
import { acsPath, authnRequest, entryPath, metadataPath, requestLifetime, serviceProviderMetadata, startPath, verifyResponse } from './protocol'
import { browserHash, browserNonce, issueSamlSession } from './session'
import { enabledConnection } from './settings'
import { maxXmlBytes } from './xml'

export { configureSaml, disableSaml, linkSamlLearner, unlinkSamlLearner, samlView } from './settings'
export { isSamlSession } from './session'
export { acsPath, metadataPath } from './protocol'

const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' }
const cookieName = (env: Bindings) => env.AUTH_LOCAL === 'true' ? `__Host-beam_saml_${new URL(env.AUTH_ORIGIN).port || '80'}` : '__Host-beam_saml'
const stateCookie = (env: Bindings, value: string, age: number) =>
  `${cookieName(env)}=${value}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${age}`

export async function samlSignInLinks(env: Bindings) {
  return await enabledConnection(env) ? [{ href: entryPath, label: 'Continue with workplace SAML' }] : []
}

function signInPage(ssoOrigin: string, refused = false) {
  const form = refused ? h`<p role="alert">Beam could not verify this workplace sign-in. Start again or ask your administrator to check your employee link.</p><p><a href="${entryPath}">Start again</a></p>`
    : h`<form method="post" action="${startPath}"><button type="submit">Continue to your identity provider</button></form>`
  const response = page('Workplace sign-in', null, h`<h1>Workplace sign-in</h1><section class="card">${form}<p><a href="/signin">Other sign-in methods</a></p></section>`, { status: refused ? 401 : 200 })
  const policy = response.headers.get('content-security-policy')!
  response.headers.set('content-security-policy', policy.replace("form-action 'self'", `form-action 'self' ${ssoOrigin}`))
  response.headers.set('referrer-policy', 'no-referrer')
  return response
}

async function start(env: Bindings, destination: string, revision: number) {
  const id = '_' + newId(), nonce = browserNonce(), at = now()
  const hash = await browserHash(env, nonce)
  await env.DB.batch([
    stmt(env, 'DELETE FROM beam_saml_requests WHERE expires_at<=?', at),
    stmt(env, 'DELETE FROM beam_saml_replays WHERE expires_at<=?', at),
    stmt(env, 'INSERT INTO beam_saml_requests(id,browser_hash,revision,expires_at) VALUES(?,?,?,?)', id, hash, revision, at + requestLifetime),
  ])
  return new Response(null, { status: 303, headers: { ...headers,
    location: authnRequest(env.AUTH_ORIGIN, destination, id, at),
    'set-cookie': stateCookie(env, nonce, requestLifetime / 1000),
  } })
}

async function responseXml(request: Request) {
  const limit = maxXmlBytes * 4
  insist(/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers.get('content-type') ?? '') && request.body, 'invalid_saml_response')
  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let form = '', size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      insist(false, 'invalid_saml_response')
    }
    form += decoder.decode(value, { stream: true })
  }
  const response = new URLSearchParams(form + decoder.decode()).getAll('SAMLResponse')
  insist(response.length === 1 && /^[A-Za-z0-9+/]+={0,2}$/.test(response[0]), 'invalid_saml_response')
  const bytes = Uint8Array.from(atob(response[0]), character => character.charCodeAt(0))
  insist(bytes.length <= maxXmlBytes, 'invalid_saml_response')
  return decoder.decode(bytes)
}

export async function samlResponse(env: Bindings, request: Request): Promise<Response | null> {
  const url = new URL(request.url), path = url.pathname
  if (![entryPath, startPath, metadataPath, acsPath].includes(path)) return null
  const host = request.headers.get('host')
  if (url.origin !== env.AUTH_ORIGIN || host && host.toLowerCase() !== url.host.toLowerCase()) {
    return Response.json({ error: 'invalid_origin' }, { status: 403, headers })
  }
  const method = path === entryPath || path === metadataPath ? 'GET' : 'POST'
  if (request.method !== method) return Response.json({ error: 'method_not_allowed' }, { status: 405, headers })
  if (path === metadataPath) return new Response(serviceProviderMetadata(env.AUTH_ORIGIN),
    { headers: { ...headers, 'content-type': 'application/samlmetadata+xml; charset=utf-8' } })

  const current = await enabledConnection(env)
  if (!current) return page('Workplace sign-in', null, h`<h1>Workplace sign-in is unavailable</h1><p><a href="/signin">Other sign-in methods</a></p>`, { status: 404 })
  const destination = new URL(current.sso_url)
  if (path === entryPath) return signInPage(destination.origin)
  if (path === startPath) {
    if (request.headers.get('origin') !== env.AUTH_ORIGIN || request.headers.get('sec-fetch-site') === 'cross-site') {
      return Response.json({ error: 'invalid_origin' }, { status: 403, headers })
    }
    return start(env, destination.href, current.revision)
  }
  try {
    const prefix = cookieName(env) + '='
    const cookies = (request.headers.get('cookie') ?? '').split(';').map(cookie => cookie.trim()).filter(cookie => cookie.startsWith(prefix))
    const nonce = cookies[0]?.slice(prefix.length)
    insist(cookies.length === 1 && /^[A-Za-z0-9_-]{43}$/.test(nonce), 'saml_sign_in_refused')
    const hash = await browserHash(env, nonce), at = now()
    const pending = await one<{ id: string }>(env,
      'SELECT id FROM beam_saml_requests WHERE browser_hash=? AND revision=? AND expires_at>?', hash, current.revision, at)
    insist(pending, 'saml_sign_in_refused')
    const verified = verifyResponse({ xml: await responseXml(request), origin: env.AUTH_ORIGIN, issuer: current.issuer,
      certificates: JSON.parse(current.certificates), employeeAttribute: current.employee_attribute, requestId: pending.id, at: now() })
    const session = await issueSamlSession(env, { id: pending.id, browserHash: hash, revision: current.revision }, verified)
    const response = new Response(null, { status: 303, headers: { ...headers, location: '/app/learning' } })
    response.headers.append('set-cookie', session)
    response.headers.append('set-cookie', stateCookie(env, '', 0))
    return response
  } catch {
    return signInPage(destination.origin, true)
  }
}
