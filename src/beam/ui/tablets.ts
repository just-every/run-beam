import type { Bindings } from '../../auth.server'
import type { Actor } from '../actor'
import { now } from '../core'
import type { Input } from '../input'
import { listTablets, registerTablet, TABLET_SIGNIN } from '../shared-tablets'
import { backLink, card, field, form, h, hidden, page, rows } from './html'
import { clearFormResult, readFormResult, redirectWithResult } from './form-result'

const SETTINGS = '/app/tablets'
const REGISTERED = SETTINGS + '/registered'

export async function registerTabletForm(env: Bindings, actor: Actor, input: Input) {
  return redirectWithResult(env, actor, REGISTERED, await registerTablet(env, actor, input))
}

export async function tabletSettingsPage(env: Bindings, actor: Actor, request: Request, url: URL) {
  const tablets = await listTablets(env, actor)
  if (url.pathname === REGISTERED) {
    const result = await readFormResult<{ code: string }>(env, actor, request)
    if (!result) return Response.redirect(env.AUTH_ORIGIN + SETTINGS, 303)
    return clearFormResult(env, REGISTERED, page('Pair your tablet', actor, h`
      ${backLink(SETTINGS, 'Shared tablets')}<h1>Pair your tablet</h1>
      ${card('One-time pairing code', h`<p>On the tablet, open <strong>${env.AUTH_ORIGIN}${TABLET_SIGNIN}/pair</strong> and enter this code within 15 minutes.</p>
        <p><code data-pairing-code>${result.code}</code></p>`)}`))
  }
  return page('Shared tablets', actor, h`
    ${backLink('/app/access', 'Access')}<h1>Shared tablets</h1>
    ${card('Register a tablet', h`<p>Use a dedicated browser on the tablet. Enable frontline PIN sign-in and issue a PIN setup code for each learner before they sign in.</p>
      <form action="${SETTINGS}/register" method="post">${field('Tablet name', 'name', { required: true })}<button type="submit">Register tablet</button></form>`)}
    ${card('Registered tablets', tablets.length ? rows(tablets.map(tablet => ({
      title: tablet.name,
      meta: tablet.revoked_at !== null ? 'Revoked' : tablet.paired_at !== null ? 'Paired' : tablet.pair_expires_at > now() ? 'Waiting for pairing' : 'Pairing expired',
      aside: tablet.revoked_at === null ? form('tablet.revoke', SETTINGS, hidden('tablet', tablet.id), 'Revoke', { secondary: true }) : undefined,
    }))) : h`<p>No tablets registered.</p>`)}`, { url })
}
