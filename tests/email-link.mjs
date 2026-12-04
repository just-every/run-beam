import {queuedEntrypoint} from '@runeditrun/rer/queued-entry';
const queued=await queuedEntrypoint(import.meta.url,'verify:email-link');if(queued!==null)process.exit(queued);
// The foundation's one end-to-end email-link test: the emitted Worker claims
// the owner, mails a sign-in link through Resend (captured at the network
// edge), and the link signs in through confirmation. Dev identity never
// replaces this path.
import assert from 'node:assert/strict'
import { emittedWorker } from './runtime.mjs'
import { configurationCheck } from './configuration.mjs'
import { standalonePolicy } from './beam/door/local-policy.mjs'

const clock = Date.now()
const worker = await emittedWorker(process.env.BEAM_WORKER_CHECKOUT ? undefined : { clock })
const { origin, vars } = worker
const post = (path, body, cookie) => worker.fetch(path, { method: 'POST', headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) })
try {
  configurationCheck(vars)
  assert.equal((await post('/auth/bootstrap', { token: vars.SETUP_TOKEN, displayName: 'Owner' })).status, 303, 'owner claimed')
  assert.equal((await post('/auth/magic-link', { email: vars.OWNER_EMAIL })).status, 202, 'sign-in link mailed')
  assert.equal(worker.mails.length, 1, 'one message reached the mail provider')
  assert.equal((await worker.fetch('/__dev/outbox')).status, 404, 'a hosted installation has no local mail route')
  const link = worker.linkFor(vars.OWNER_EMAIL)
  assert.ok(link, 'the message carries the sign-in link')
  assert.equal(link.origin, origin)
  assert.equal((await worker.fetch(link)).status, 200, 'confirmation page')
  const confirmed = await post('/auth/confirm', { token: link.searchParams.get('token') })
  assert.equal(confirmed.status, 303)
  const cookie = confirmed.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
  const session = await worker.fetch('/auth/session', { headers: { cookie } })
  assert.equal(session.status, 200)
  assert.equal((await session.json()).operator.email, vars.OWNER_EMAIL)

  // OPS-007 partial qualification: provider refusal, safe recovery and isolated session revocation.
  const attemptsBefore = worker.edge.attempts.length, acceptedBefore = worker.mails.length
  worker.edge.refuse = true
  const refused = await post('/auth/magic-link', { email: vars.OWNER_EMAIL })
  assert.equal(refused.status, 503, 'OPS-007: provider refusal is unavailable')
  const errorText = await refused.text()
  let error
  try { error = JSON.parse(errorText) } catch { assert.fail('OPS-007: refusal returns structured JSON') }
  assert.ok(error?.error === 'mail_unavailable', 'OPS-007: refusal identifies mail_unavailable')
  assert.equal(worker.edge.attempts.length - attemptsBefore, 1, 'OPS-007: exactly one provider attempt, without automatic retry')
  assert.equal(worker.mails.length - acceptedBefore, 0, 'OPS-007: refused mail is never accepted')
  const secrets = [vars.SESSION_SECRET, vars.SETUP_TOKEN, vars.MAIL_API_KEY]
  assert.ok(secrets.every(value => !errorText.includes(value)), 'OPS-007: error JSON keeps installation secrets private')

  const rejectedMail = worker.edge.attempts.at(-1)
  const rejectedHref = `${rejectedMail.text ?? ''} ${rejectedMail.html ?? ''}`.match(/https:\/\/[^\s"<>]*\/auth\/confirm\?token=[^\s"<>]+/)?.[0]
  assert.ok(!!rejectedHref, 'OPS-007: the rejected provider attempt contains the confirmation link')
  const rejectedLink = new URL(rejectedHref.replaceAll('&amp;', '&'))
  const rejectedConfirmation = await post('/auth/confirm', { token: rejectedLink.searchParams.get('token') })
  assert.equal(rejectedConfirmation.status, 400, 'OPS-007: the rejected mail link cannot confirm')
  const rejectedCookie = rejectedConfirmation.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
  assert.ok(!rejectedCookie, 'OPS-007: rejected confirmation creates no session cookie')
  assert.equal((await worker.fetch('/auth/session', { headers: { cookie: rejectedCookie } })).status, 401, 'OPS-007: rejected confirmation grants no session')

  const errorPage = await worker.fetch('/signin?notice=mail_unavailable')
  assert.equal(errorPage.status, 200, 'OPS-007: public sign-in recovery page is available')
  const errorHtml = await errorPage.text()
  const alert = errorHtml.match(/<([a-z][\w:-]*)\b([^>]*\brole=["']alert["'][^>]*)>([\s\S]*?)<\/\1\s*>/i)
  assert.ok(!!alert && !/\bhidden(?:\s|=|$)|\baria-hidden=["']true["']/i.test(alert[2]) && alert[3].replace(/<[^>]*>/g, '').trim().length > 0, 'OPS-007: the recovery page exposes a nonempty accessible alert')
  assert.ok(secrets.every(value => !errorHtml.includes(value)), 'OPS-007: the recovery page keeps installation secrets private')

  worker.edge.refuse = false
  assert.equal((await post('/auth/magic-link', { email: vars.OWNER_EMAIL })).status, 202, 'OPS-007: an explicit fresh request succeeds after provider correction')
  assert.equal(worker.edge.attempts.length - attemptsBefore, 2, 'OPS-007: recovery makes one fresh provider attempt')
  assert.equal(worker.mails.length - acceptedBefore, 1, 'OPS-007: the fresh message is accepted')
  const freshLink = worker.linkFor(vars.OWNER_EMAIL)
  assert.ok(!!freshLink && freshLink.href !== rejectedLink.href && freshLink.href !== link.href, 'OPS-007: recovery issues a fresh link')
  const freshConfirmation = await post('/auth/confirm', { token: freshLink.searchParams.get('token') })
  assert.equal(freshConfirmation.status, 303, 'OPS-007: the fresh link confirms')
  const freshCookie = freshConfirmation.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
  assert.ok(!!freshCookie && freshCookie !== cookie, 'OPS-007: fresh confirmation creates a separate session')
  assert.equal((await worker.fetch('/auth/session', { headers: { cookie: freshCookie } })).status, 200, 'OPS-007: the fresh session is live')
  assert.equal((await post('/auth/signout', {}, cookie)).status, 204, 'OPS-007: the old session signs out')
  assert.equal((await worker.fetch('/auth/session', { headers: { cookie } })).status, 401, 'OPS-007: replaying the old cookie is refused')
  assert.equal((await worker.fetch('/auth/session', { headers: { cookie: freshCookie } })).status, 200, 'OPS-007: signing out the old session leaves the fresh session live')
  console.log('Email-link sign-in passed against the emitted Worker: claim, mailed link, confirmation, session; OPS-007 partial qualification: mail refusal, safe fresh-link recovery, isolated session revocation')
  if (!process.env.BEAM_WORKER_CHECKOUT) {
    await standalonePolicy(worker, freshCookie)
    await languageCheck(freshCookie)
  }
} finally {
  await worker.close()
}

async function languageCheck(ownerCookie) {
  const email = 'learner@example.test'
  const invited = await post('/api/beam/person.invite', { email, name: 'Learner', roles: ['learner'] }, ownerCookie)
  assert.equal(invited.status, 200, 'LEARN-017: owner invites a learner')
  const invitation = worker.linkFor(email)
  assert.ok(invitation, 'LEARN-017: learner receives their invitation')
  assert.equal((await post('/auth/confirm', { token: invitation.searchParams.get('token') })).status, 303)

  const form = (path, fields) => worker.fetch(path, {
    method: 'POST', headers: { origin }, body: new URLSearchParams(fields),
  })
  const hidden = (html, name) => {
    const value = html.match(new RegExp(`<input[^>]+name="${name}"[^>]+value="([^"]*)"`))?.[1]
    assert.ok(value, `LEARN-017: form carries ${name}`)
    return value
  }
  const action = (html, path) => {
    const target = [...html.matchAll(/<form[^>]+action="([^"]+)"/g)]
      .map(([, href]) => new URL(href.replaceAll('&amp;', '&'), origin))
      .find(url => url.origin === origin && url.pathname === path)
    assert.ok(target, `LEARN-017: page offers ${path}`)
    return target
  }
  const page = async (path, lang, status = 200) => {
    const result = await worker.fetch(path)
    assert.equal(result.status, status, 'LEARN-017: public page responds')
    const html = await result.text()
    assert.ok(html.includes(`<html lang="${lang}"`), `LEARN-017: page language is ${lang}`)
    return html
  }
  async function requestLink(html, lang, copy) {
    const before = worker.mails.length
    const sent = await form(action(html, '/auth/magic-link'), { email, returnTo: hidden(html, 'returnTo') })
    assert.equal(sent.status, 303)
    const receipt = await page(sent.headers.get('location'), lang)
    assert.match(receipt, /role="status"/)
    assert.match(receipt.match(/role="status">([^<]+)/)?.[1] ?? '', copy)
    assert.equal(worker.mails.length, before + 1)
    const mail = worker.mails.at(-1)
    assert.deepEqual(mail.to, [email])
    assert.match(mail.subject, copy)
    assert.ok(copy.test(mail.text), `LEARN-017: plain-text email is in ${lang}`)
    assert.ok(mail.html.includes(`<html lang="${lang}"`) && copy.test(mail.html), `LEARN-017: HTML email is in ${lang}`)
    const link = worker.linkFor(email)
    assert.ok(link && link.origin === origin, 'LEARN-017: email links to this installation')
    assert.ok(mail.html.includes(`href="${link.href.replaceAll('&', '&amp;')}"`), 'LEARN-017: both mail alternatives carry the same confirmation destination')
    return link
  }
  async function confirmation(link, lang, copy) {
    const html = await page(link, lang)
    assert.ok(copy.test(html), `LEARN-017: confirmation is in ${lang}`)
    return { target: action(html, '/auth/confirm'), fields: { token: hidden(html, 'token') } }
  }
  async function signInAndRefuseReplay({ target, fields }, returnTo) {
    const confirmed = await form(target, fields)
    assert.equal(confirmed.status, 303)
    assert.equal(confirmed.headers.get('location'), returnTo)
    const cookie = confirmed.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
    const session = await worker.fetch('/auth/session', { headers: { cookie } })
    assert.equal(session.status, 200)
    assert.equal((await session.json()).operator.email, email)
    const preference = await worker.fetch('/api/beam/language', { headers: { cookie } })
    assert.equal(preference.status, 200)
    assert.deepEqual(await preference.json(), { language: 'en-US', source: 'installation' }, 'LEARN-017: sign-in leaves the saved language alone')
    const replay = await post('/auth/confirm', { token: fields.token })
    assert.equal(replay.status, 400, 'LEARN-017: a used link cannot sign in again')
    assert.equal(replay.headers.getSetCookie().length, 0)
  }

  const english = await page('/signin?returnTo=%2Fapp%2Fcatalog', 'en-US')
  assert.match(english, /sign.in/i)
  const choice = english.match(/href="([^"]+)" lang="es-US"/)?.[1]
  assert.ok(choice, 'LEARN-017: sign-in offers US Spanish')
  const englishLink = await requestLink(english, 'en-US', /sign.in/i)
  await signInAndRefuseReplay(await confirmation(englishLink, 'en-US', /sign.in/i), '/app/catalog')

  const spanish = await page(new URL(choice.replaceAll('&amp;', '&'), `${origin}/signin`), 'es-US')
  assert.equal(hidden(spanish, 'returnTo'), '/app/catalog')
  assert.match(spanish, /sesión/i)
  const spanishLink = await requestLink(spanish, 'es-US', /sesión/i)
  const expiredForm = await confirmation(spanishLink, 'es-US', /confirmar/i)
  assert.equal((await post('/auth/magic-link', { email })).status, 202)
  const legacyLink = worker.linkFor(email)
  assert.ok(legacyLink && !legacyLink.searchParams.has('lang'), 'the existing API issues links without a language')
  const legacyPage = await worker.fetch(legacyLink)
  assert.equal(legacyPage.status, 200)
  const legacyHtml = await legacyPage.text()
  const legacyTarget = action(legacyHtml, '/auth/confirm')
  const legacyFields = { token: hidden(legacyHtml, 'token') }
  await worker.setClock(clock + 24 * 60 * 60 * 1000)
  const legacyExpired = await form(legacyTarget, legacyFields)
  assert.equal(legacyExpired.status, 400)
  assert.equal(legacyExpired.headers.getSetCookie().length, 0)
  const legacyRecovery = (await legacyExpired.text()).match(/<a class="action" href="([^"]+)"/)?.[1]
  assert.ok(legacyRecovery, 'LEARN-017: an expired English confirmation opened from an older link offers recovery')
  await page(legacyRecovery, 'en-US')
  const expiredPost = await form(expiredForm.target, expiredForm.fields)
  assert.equal(expiredPost.status, 400, 'LEARN-017: a form left open past expiry refuses to sign in')
  assert.equal(expiredPost.headers.getSetCookie().length, 0)
  assert.match(await expiredPost.text(), /<html lang="es-US"/)

  const expired = await page(spanishLink, 'es-US', 400)
  assert.match(expired, /venc/i)
  assert.doesNotMatch(expired, /<form[^>]+action="\/auth\/confirm[?"]/)
  const recovery = expired.match(/<a class="action" href="([^"]+)"/)?.[1]
  assert.ok(recovery?.startsWith('/signin'), 'LEARN-017: the expired page offers a fresh link')
  const recovered = await page(recovery, 'es-US')
  const freshLink = await requestLink(recovered, 'es-US', /sesión/i)
  await signInAndRefuseReplay(await confirmation(freshLink, 'es-US', /confirmar/i), hidden(recovered, 'returnTo'))
  console.log('LEARN-017 passed: English and Spanish learner sign-in, expired-link recovery, and one-time confirmation')
}

if (!process.env.BEAM_WORKER_CHECKOUT) {
  const mailOff = await emittedWorker({ bindings: { MAIL_PROVIDER: 'none', MAIL_FROM: undefined, MAIL_API_KEY: undefined } })
  try {
    const post = (path, body) => mailOff.fetch(path, {
      method: 'POST', headers: { origin: mailOff.origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal((await post('/auth/bootstrap', { token: mailOff.vars.SETUP_TOKEN, displayName: 'Owner' })).status, 303)
    const refused = await post('/auth/magic-link', { email: mailOff.vars.OWNER_EMAIL })
    assert.equal(refused.status, 503)
    assert.deepEqual(await refused.json(), { error: 'mail_off' })
    assert.equal(mailOff.edge.attempts.length, 0)
    const signIn = await mailOff.fetch('/signin')
    assert.equal(signIn.status, 200)
    assert.doesNotMatch(await signIn.text(), /<form[^>]+action="\/auth\/magic-link"/)
    console.log('Mail-off sign-in refused without contacting a provider')
  } finally {
    await mailOff.close()
  }
}
