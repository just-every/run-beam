import { operatorAuth, type Bindings } from '../auth.server'
import { AuthError } from '../modules/operator-auth/index.mjs'
import { insist, now } from './core'
import { frontlineSignIn } from './frontline-auth'
import { Input } from './input'
import { endTabletSession, pairTablet, pairedTablet, tabletCookie, touchTabletSession, TABLET_SCRIPT, TABLET_SIGNIN } from './shared-tablets'
import { card, h, page } from './ui/html'
import { tabletClientResponse } from './ui/tablet-client'
import { viewCookie } from './view-as'

const PAIR = TABLET_SIGNIN + '/pair'
const SIGNOUT = TABLET_SIGNIN + '/signout'
const SESSION = TABLET_SIGNIN + '/session'
const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }
const redirect = (location: string, cookies: string[] = []) => {
  const response = new Response(null, { status: 303, headers: { ...headers, location } })
  for (const cookie of cookies) response.headers.append('set-cookie', cookie)
  return response
}

function tabletPage(pair: boolean, error?: string, status = 200) {
  const title = pair ? 'Pair a shared tablet' : 'Shared tablet sign-in'
  const messages: Record<string, string> = {
    invalid_pairing_code: 'This pairing code could not be used. Ask your owner for a new code.',
    invalid_credentials: 'Check your username and PIN or setup code and try again.',
    new_password_required: 'Enter a new PIN in the first-time sign-in section.',
    weak_password: 'Choose a PIN with at least six digits.',
    method_disabled: 'PIN sign-in is currently unavailable.',
    rate_limited: 'Too many attempts. Wait a few minutes before trying again.',
    already_paired: 'This browser is already paired.',
    tablet_unregistered: 'This browser needs to be paired by your owner.',
  }
  const form = pair
    ? h`<form method="post" action="${PAIR}" autocomplete="off">
        <label>Pairing code<input type="password" name="code" required maxlength="48" autocomplete="off"></label>
        <button type="submit">Pair tablet</button></form>`
    : h`<form method="post" action="${TABLET_SIGNIN}" autocomplete="off">
        <label>Username<input name="username" required maxlength="40" autocapitalize="none" spellcheck="false" autocomplete="off"></label>
        <label>PIN or setup code<input type="password" name="secret" required maxlength="256" autocomplete="off"></label>
        <details${error === 'new_password_required' || error === 'weak_password' ? h` open` : ''}>
          <summary>First time signing in?</summary>
          <p>Use your setup code above and choose a PIN of at least six digits.</p>
          <label>New PIN<input type="password" name="newPassword" inputmode="numeric" pattern="[0-9]{6,256}" maxlength="256" autocomplete="new-password"></label>
        </details>
        <button type="submit">Sign in</button></form>`
  return page(title, null, h`<h1>${title}</h1>
    ${error ? h`<p role="alert" class="flash error">${messages[error] ?? 'The request could not be completed.'}</p>` : ''}
    ${error === 'tablet_unregistered' && !pair ? h`<p><a href="${PAIR}">Pair tablet</a></p>` : card(pair ? 'Owner registration' : 'Sign in with your PIN', form)}
    ${pair ? '' : h`<p>Beam signs you out after five minutes without activity.</p>`}`, { status, brandHref: TABLET_SIGNIN, script: TABLET_SCRIPT })
}

export async function sharedTabletResponse(env: Bindings, request: Request): Promise<Response | null> {
  const { origin, pathname: path } = new URL(request.url)
  const registered = tabletCookie(request, env)
  if (path === TABLET_SCRIPT && request.method === 'GET') return tabletClientResponse()
  if (!path.startsWith(TABLET_SIGNIN + '/') && path !== TABLET_SIGNIN) {
    if (registered && path === '/signin') return redirect(TABLET_SIGNIN)
    if (!path.startsWith('/auth/')) return null
    if (registered) return new Response(null, { status: 403, headers })
    // Some Base account operations authenticate internally, without Beam's session wrapper.
    if (request.headers.has('cookie')) {
      try {
        if (await operatorAuth(env).hasTabletSession(request)) return new Response(null, { status: 401, headers })
      } catch (error) {
        if (!(error instanceof AuthError)) throw error
        return new Response(null, { status: error.status, headers })
      }
    }
    return null
  }
  if (origin !== env.AUTH_ORIGIN) return new Response(null, { status: 403, headers })
  if (![TABLET_SIGNIN, PAIR, SIGNOUT, SESSION].includes(path)) return new Response(null, { status: 404, headers })

  const auth = operatorAuth(env)
  if (path === SESSION) {
    if (!['GET', 'POST'].includes(request.method)) return new Response(null, { status: 405, headers })
    if (request.method === 'POST' && request.headers.get('origin') !== env.AUTH_ORIGIN) return new Response(null, { status: 403, headers })
    const session = await auth.getSession(request)
    if (!session?.tablet || session.id !== request.headers.get('x-beam-tablet-session')) return new Response(null, { status: 401, headers })
    const expiresAt = request.method === 'POST' ? (await touchTabletSession(env, session.id))?.expires_at : session.expiresAt
    return expiresAt && expiresAt > now() ? Response.json({ remainingMs: expiresAt - now() }, { headers }) : new Response(null, { status: 401, headers })
  }

  try {
    if (request.method === 'GET' && path === PAIR) return tabletPage(true)
    if (request.method === 'GET' && path === TABLET_SIGNIN) {
      if ((await auth.getSession(request))?.tablet) return redirect('/app/learning')
      return await pairedTablet(env, request) ? tabletPage(false) : tabletPage(false, 'tablet_unregistered', 403)
    }

    insist(request.method === 'POST', 'method_not_allowed', 405)
    insist(request.headers.get('origin') === env.AUTH_ORIGIN && request.headers.get('sec-fetch-site') !== 'cross-site', 'invalid_origin', 403)
    const input = await Input.from(request)
    if (path === PAIR) {
      insist(!await pairedTablet(env, request), 'already_paired', 409)
      const cookie = await pairTablet(env, input)
      return redirect(TABLET_SIGNIN, [(await auth.signOut(request)).cookie, viewCookie(env, null), cookie])
    }
    const tablet = await pairedTablet(env, request)
    if (path === SIGNOUT) {
      const session = await auth.getSession(request)
      if (tablet && session?.tablet && session.id === input.text('session') && await endTabletSession(env, tablet.id, session.id)) {
        return redirect(TABLET_SIGNIN, [(await auth.signOut(request)).cookie, viewCookie(env, null)])
      }
      return redirect(TABLET_SIGNIN)
    }
    insist(tablet, 'tablet_unregistered', 403)
    const result = await frontlineSignIn(env, request, Input.of({
      username: input.text('username', { max: 40 }),
      secret: input.text('secret', { max: 256 }),
      newPassword: input.text('newPassword', { max: 256, optional: true }) || undefined,
    }), tablet.id)
    return redirect(result.returnTo, [result.cookie, viewCookie(env, null)])
  } catch (error) {
    const { code, status } = error as { code?: string; status?: number }
    return tabletPage(path === PAIR, code ?? 'invalid_credentials', status ?? 401)
  }
}
