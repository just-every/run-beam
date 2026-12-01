import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'
import { file } from './harness.mjs'
import { fixture } from './regression-fixture.mjs'

const start = Date.UTC(2030, 0, 15, 12)
const minute = 60_000
const f = await fixture({ clock: start })
try {
  const { h, api, cookies } = f
  const first = { name: 'Rafael Tablet', username: 'tablet-rafael', pin: '742913' }
  const second = { name: 'Gloria Tablet', username: 'tablet-gloria', pin: '628471' }
  for (const [index, learner] of [first, second].entries()) {
    const imported = await api('owner', 'people.import', { file: file('tablet-roster.csv', `Employee ID,Name\ntablet-${index},${learner.name}\n`, 'text/csv') })
    learner.id = imported.created[0]
  }
  await api('manager', 'tablet.register', { name: 'Unauthorized' }, 403)
  assert.equal((await h.raw('/auth/tablet', { form: new URLSearchParams({ username: first.username, secret: first.pin }) })).status, 403)

  const browser = await chromium.launch({
    executablePath: process.env.BEAM_CHROMIUM_EXECUTABLE || undefined,
    ignoreDefaultArgs: ['--disable-back-forward-cache'],
    args: ['--ignore-certificate-errors'],
  })
  try {
    const owner = await browser.newContext({ ignoreHTTPSErrors: true })
    await owner.addCookies(cookies.owner.split('; ').map(cookie => {
      const separator = cookie.indexOf('=')
      return { name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: h.origin }
    }))
    const settings = await owner.newPage()
    await settings.goto(h.origin + '/app/access')
    await settings.getByRole('link', { name: 'Shared tablets' }).click()
    await settings.getByLabel('Frontline sign-in', { exact: true }).selectOption('yes')
    await settings.getByLabel('PIN sign-in', { exact: true }).selectOption('yes')
    await settings.getByLabel('Password sign-in', { exact: true }).selectOption('no')
    await settings.getByRole('button', { name: 'Save sign-in methods' }).click()
    await expect(settings.getByLabel('Frontline sign-in', { exact: true })).toHaveValue('yes')
    for (const learner of [first, second]) {
      await settings.getByLabel('Learner without work email').selectOption(learner.id)
      await settings.getByLabel('Username', { exact: true }).fill(learner.username)
      await settings.getByRole('button', { name: 'Issue PIN setup code' }).click()
      await settings.waitForURL('**/app/tablets/pin-issued')
      learner.setup = await settings.locator('[data-pin-setup-code]').textContent()
      await settings.getByRole('link', { name: 'Shared tablets' }).click()
    }
    await settings.getByLabel('Tablet name').fill('Break room')
    await settings.getByRole('button', { name: 'Register tablet' }).click()
    await settings.waitForURL('**/app/tablets/registered')
    const pairCode = await settings.locator('[data-pairing-code]').textContent()
    await settings.reload()
    await settings.waitForURL('**/app/tablets')

    const tablet = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 820, height: 1180 }, hasTouch: true })
    const page = await tablet.newPage()
    page.setDefaultTimeout(10_000)
    const url = path => h.origin + path
    const cookie = async () => (await tablet.cookies()).map(({ name, value }) => `${name}=${value}`).join('; ')
    const who = () => page.locator('.who strong')
    await page.goto(url('/auth/tablet/pair'))
    await page.getByLabel('Pairing code').fill(pairCode)
    const pairing = page.waitForResponse(response => response.url() === url('/auth/tablet/pair') && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Pair tablet' }).click()
    assert.equal((await pairing).status(), 303, 'the registered browser can be paired')
    await page.waitForURL('**/auth/tablet')
    assert.equal((await h.raw('/auth/tablet/pair', { form: new URLSearchParams({ code: pairCode }) })).status, 403, 'pairing code is single use')

    async function signIn(learner, firstUse = true) {
      await page.getByLabel('Username').fill(learner.username)
      await page.getByLabel('PIN or setup code').fill(firstUse ? learner.setup : learner.pin)
      if (firstUse) {
        await page.getByText('First time signing in?').click()
        await page.getByLabel('New PIN').fill(learner.pin)
      }
      const login = page.waitForResponse(response => response.url() === url('/auth/tablet') && response.request().method() === 'POST')
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      const response = await login
      if (response.status() !== 303) {
        const message = (await response.text()).match(/<p role="alert"[^>]*>([^<]*)<\/p>/)?.[1]
        assert.fail(`Tablet sign-in failed with HTTP ${response.status()}: ${message ?? 'no sign-in message'}`)
      }
      await page.waitForURL('**/app/learning')
      await expect(who()).toHaveText(learner.name)
      await expect(page.getByRole('heading', { name: 'My learning', exact: true })).toBeVisible()
    }

    await signIn(first)
    const firstCookie = await cookie()
    assert.equal((await h.raw('/api/beam/me', { cookie: firstCookie })).status, 200)
    for (const action of ['offline.download', 'offline.check', 'offline.sync']) {
      const response = await h.raw('/api/beam/' + action, { cookie: firstCookie, body: {} })
      assert.equal(response.status, 403)
      assert.equal((await response.json()).error, 'offline_personal_device_required')
    }
    const sessionOnly = firstCookie.split('; ').find(part => part.startsWith('__Host-operator_session='))
    assert.ok(sessionOnly, 'tablet sign-in issued a Base session')
    assert.equal((await h.raw('/api/beam/me', { cookie: sessionOnly })).status, 401, 'a tablet session also requires the pairing cookie')
    assert.equal((await h.raw('/auth/display-name', { cookie: sessionOnly, body: { displayName: first.name } })).status, 401, 'Base account actions also require the pairing cookie')
    const privateRecord = url('/app/records/' + first.id)
    await page.goto(privateRecord)
    await expect(page.getByRole('heading', { name: first.name })).toBeVisible()
    const otherTab = await tablet.newPage()
    await otherTab.goto(privateRecord)
    await expect(otherTab.getByRole('heading', { name: first.name })).toBeVisible()
    await page.bringToFront()

    await page.getByRole('button', { name: 'Switch account' }).click()
    await page.waitForURL('**/auth/tablet')
    assert.equal((await h.raw('/api/beam/me', { cookie: firstCookie })).status, 401, 'switching revokes the old cookie on the server')
    await expect(page.getByLabel('Username')).toBeEmpty()
    await expect(page.getByLabel('PIN or setup code')).toBeEmpty()
    await expect(otherTab.getByText(first.name, { exact: true })).toHaveCount(0)
    await otherTab.close()
    await page.goBack()
    await expect(page.getByRole('heading', { name: 'Shared tablet sign-in' })).toBeVisible()
    await expect(page.getByText(first.name, { exact: true })).toHaveCount(0)

    await signIn(second)
    assert.equal((await h.raw('/app/records/' + first.id, { cookie: await cookie() })).status, 404, 'the new learner cannot open the previous learner’s record')
    await page.goBack()
    await expect(who()).toHaveText(second.name)
    await expect(page.getByText(first.name, { exact: true })).toHaveCount(0)

    // Sign in with the new PIN on a later visit. The frozen Worker clock and
    // browser clock let the real expiry run without sleeping five minutes.
    await page.getByRole('button', { name: 'Switch account' }).click()
    await page.waitForURL('**/auth/tablet')
    await page.clock.install({ time: new Date(start - 1000) })
    await page.clock.pauseAt(new Date(start))
    await signIn(second, false)
    const secondCookie = await cookie()
    await h.setClock(start + 4 * minute)
    await page.clock.fastForward(4 * minute)
    const activity = page.waitForResponse(response => response.url() === url('/auth/tablet/session') && response.request().method() === 'POST')
    await page.keyboard.press('Shift')
    await page.clock.runFor(2)
    assert.equal((await activity).status(), 200, 'actual activity renews the server deadline')

    await h.setClock(start + 9 * minute - 1)
    assert.equal((await h.raw('/api/beam/me', { cookie: secondCookie })).status, 200)
    await h.setClock(start + 9 * minute)
    assert.equal((await h.raw('/api/beam/me', { cookie: secondCookie })).status, 401, 'the server expires an idle session without browser cooperation')
    await page.clock.fastForward(5 * minute)
    await expect(page.getByRole('heading', { name: 'Shared tablet sign-in' })).toBeVisible()
    await expect(page.getByLabel('Username')).toBeEmpty()
    assert.equal((await h.raw('/api/beam/me', { cookie: secondCookie })).status, 401, 'the idle sign-out leaves the old cookie revoked')

    await signIn(second, false)
    const beforeRevoke = await cookie()
    await settings.getByRole('button', { name: 'Revoke', exact: true }).click()
    await expect(settings.getByText('Revoked', { exact: true })).toBeVisible()
    assert.equal((await h.raw('/api/beam/me', { cookie: beforeRevoke })).status, 401)
    assert.equal((await h.raw('/auth/tablet', { cookie: beforeRevoke, form: new URLSearchParams({ username: second.username, secret: second.pin }) })).status, 403)
  } finally { await browser.close() }
} finally { await f.h.close() }

console.log('ORG-011 shared tablet browser: first-use PINs, switch, history privacy, idle expiry and owner revocation passed')
