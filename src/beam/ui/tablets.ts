import type { Bindings } from '../../auth.server'
import { requireOwner, type Actor } from '../actor'
import { all, now } from '../core'
import { frontlinePolicy, issueFrontline } from '../frontline-auth'
import { Input } from '../input'
import { listTablets, registerTablet, TABLET_SIGNIN } from '../shared-tablets'
import { backLink, card, field, form, h, hidden, page, rows, select } from './html'
import { clearFormResult, readFormResult, redirectWithResult } from './form-result'

const SETTINGS = '/app/tablets'
const REGISTERED = SETTINGS + '/registered'
const ISSUED = SETTINGS + '/pin-issued'

export async function registerTabletForm(env: Bindings, actor: Actor, input: Input) {
  return redirectWithResult(env, actor, REGISTERED, await registerTablet(env, actor, input))
}

export async function issueTabletPinForm(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  const member = input.text('member'), username = input.text('username', { optional: true })
  return redirectWithResult(env, actor, ISSUED, await issueFrontline(env, actor, Input.of({ member, username, mode: 'pin' })))
}

export async function tabletSettingsPage(env: Bindings, actor: Actor, request: Request, url: URL) {
  requireOwner(actor)
  if (url.pathname === REGISTERED) {
    const result = await readFormResult<{ code: string }>(env, actor, request)
    if (!result) return Response.redirect(env.AUTH_ORIGIN + SETTINGS, 303)
    return clearFormResult(env, REGISTERED, page('Pair your tablet', actor, h`
      ${backLink(SETTINGS, 'Shared tablets')}<h1>Pair your tablet</h1>
      ${card('One-time pairing code', h`<p>On the tablet, open <strong>${env.AUTH_ORIGIN}${TABLET_SIGNIN}/pair</strong> and enter this code within 15 minutes.</p>
        <p><code data-pairing-code>${result.code}</code></p>`)}`))
  }
  if (url.pathname === ISSUED) {
    const result = await readFormResult<{ username: string; initialSecret: string }>(env, actor, request)
    if (!result) return Response.redirect(env.AUTH_ORIGIN + SETTINGS, 303)
    return clearFormResult(env, ISSUED, page('PIN setup code', actor, h`
      ${backLink(SETTINGS, 'Shared tablets')}<h1>PIN setup code</h1>
      ${card('Give this to the learner directly', h`<p>Username <strong>${result.username}</strong></p>
        <p>One-time setup code <code data-pin-setup-code>${result.initialSecret}</code></p>`)}`))
  }
  const [tablets, policy, learners] = await Promise.all([
    listTablets(env, actor),
    frontlinePolicy(env),
    all<{ id: string; name: string; employee_id: string }>(env, `SELECT id,name,employee_id FROM beam_members
      WHERE email IS NULL AND employee_id IS NOT NULL AND employment<>'terminated' AND erased_at IS NULL AND erasure_pending=0 ORDER BY name,id`),
  ])
  const choices = [{ value: 'no', label: 'Off' }, { value: 'yes', label: 'On' }]
  const setting = (label: string, key: string, value: boolean) => select(label, key, choices, value ? 'yes' : 'no')
  return page('Shared tablets', actor, h`
    ${backLink('/app/access', 'Access')}<h1>Shared tablets</h1>
    ${card('Register a tablet', h`<p>Pair a dedicated browser on the tablet.</p>
      <form action="${SETTINGS}/register" method="post">${field('Tablet name', 'name', { required: true })}<button type="submit">Register tablet</button></form>`)}
    ${card('Registered tablets', tablets.length ? rows(tablets.map(tablet => ({
      title: tablet.name,
      meta: tablet.revoked_at !== null ? 'Revoked' : tablet.paired_at !== null ? 'Paired' : tablet.pair_expires_at > now() ? 'Waiting for pairing' : 'Pairing expired',
      aside: tablet.revoked_at === null ? form('tablet.revoke', SETTINGS, hidden('tablet', tablet.id), 'Revoke', { secondary: true }) : undefined,
    }))) : h`<p>No tablets registered.</p>`)}
    ${card('Frontline sign-in methods', form('frontline.policy', SETTINGS, h`
      ${setting('Frontline sign-in', 'enabled', !!policy?.enabled)}
      ${setting('PIN sign-in', 'pinEnabled', policy?.pin_enabled !== 0)}
      ${setting('Password sign-in', 'passwordEnabled', policy?.password_enabled !== 0)}`, 'Save sign-in methods'))}
    ${card('Set up a learner’s PIN', learners.length ? h`<p>Issuing a new setup code ends this learner’s existing sign-ins.</p>
      <form action="${SETTINGS}/issue-pin" method="post">
        ${select('Learner without work email', 'member', learners.map(learner => ({ value: learner.id, label: `${learner.name} (${learner.employee_id})` })))}
        ${field('Username', 'username', { required: false, hint: 'Leave blank to reuse the saved username.' })}
        <button type="submit">Issue PIN setup code</button>
      </form>` : h`<p>Add learners without work email from People before issuing their setup codes.</p>`)}`, { url })
}
