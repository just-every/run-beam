import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { DOMParser } from '@xmldom/xmldom'
import { SignedXml } from 'xml-crypto'
import { fixture } from './regression-fixture.mjs'

const issuer = 'urn:beam:test:workplace'
const metadataNS = 'urn:oasis:names:tc:SAML:2.0:metadata'
const protocolNS = 'urn:oasis:names:tc:SAML:2.0:protocol'
const assertionNS = 'urn:oasis:names:tc:SAML:2.0:assertion'
const ds = 'http://www.w3.org/2000/09/xmldsig#'
const exclusive = 'http://www.w3.org/2001/10/xml-exc-c14n#'
const rsa256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'
const sha256 = 'http://www.w3.org/2001/04/xmlenc#sha256'
const settings = '/app/integrations/saml'
const attribute = 'urn:beam:test:employeeId'
const employeeId = 'E-SAML-018'
const parse = xml => new DOMParser().parseFromString(xml, 'application/xml').documentElement

export async function localIdentityProvider({ browser = false } = {}) {
  // Generate a private signing key only for this synthetic provider.
  mkdirSync('.cache', { recursive: true })
  const directory = mkdtempSync(join('.cache', 'saml-idp-'))
  const keyPath = join(directory, 'key.pem')
  let privateKey, pem
  try {
    pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc',
      '-keyout', keyPath, '-subj', '/CN=Beam SAML fixture', '-days', '1'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
    privateKey = readFileSync(keyPath)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  function respond({ id, acs, audience }, { signed = true, assertedAudience = audience, assertedEmployee = employeeId, assertionId = '_' + randomUUID() } = {}) {
    const now = Date.now()
    const at = new Date(now).toISOString()
    const expiry = new Date(now + 120_000).toISOString()
    const conditionsExpiry = new Date(now + 3_600_000).toISOString()
    const xml = `<samlp:Response xmlns:samlp="${protocolNS}" xmlns:saml="${assertionNS}" ID="_${randomUUID()}" Version="2.0" IssueInstant="${at}" InResponseTo="${id}" Destination="${acs}">
      <saml:Issuer>${issuer}</saml:Issuer>
      <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
      <saml:Assertion ID="${assertionId}" Version="2.0" IssueInstant="${at}">
        <saml:Issuer>${issuer}</saml:Issuer>
        <saml:Subject><saml:NameID>opaque-workplace-user</saml:NameID>
          <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
            <saml:SubjectConfirmationData InResponseTo="${id}" Recipient="${acs}" NotOnOrAfter="${expiry}"/>
          </saml:SubjectConfirmation>
        </saml:Subject>
        <saml:Conditions NotOnOrAfter="${conditionsExpiry}"><saml:AudienceRestriction><saml:Audience>${assertedAudience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>
        <saml:AuthnStatement AuthnInstant="${at}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>
        <saml:AttributeStatement>
          <saml:Attribute Name="${attribute}"><saml:AttributeValue>${assertedEmployee}</saml:AttributeValue></saml:Attribute>
          <saml:Attribute Name="email"><saml:AttributeValue>owner@example.test</saml:AttributeValue></saml:Attribute>
          <saml:Attribute Name="groups"><saml:AttributeValue>owner</saml:AttributeValue></saml:Attribute>
        </saml:AttributeStatement>
      </saml:Assertion>
    </samlp:Response>`
    if (!signed) return xml
    const signer = new SignedXml({ privateKey, canonicalizationAlgorithm: exclusive, signatureAlgorithm: rsa256 })
    signer.addReference({ xpath: "/*[local-name()='Response']", transforms: [ds + 'enveloped-signature', exclusive], digestAlgorithm: sha256 })
    signer.computeSignature(xml, { location: { reference: "/*[local-name()='Response']/*[local-name()='Issuer']", action: 'after' } })
    return signer.getSignedXml()
  }
  let destination = 'https://idp.example.test/sso'
  const server = browser ? createServer({ key: privateKey, cert: pem }, (req, res) => {
    const url = new URL(req.url, destination)
    if (url.pathname !== '/sso') { res.writeHead(404).end(); return }
    const request = parse(inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest'), 'base64')).toString())
    const acs = request.getAttribute('AssertionConsumerServiceURL')
    const audience = request.getElementsByTagNameNS(assertionNS, 'Issuer')[0].textContent
    const assertion = Buffer.from(respond(readRequest(url, destination, acs, audience))).toString('base64')
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<form action="${acs}" method="post">
      <input type="hidden" name="SAMLResponse" value="${assertion}"><button>Sign in at test IdP</button>
    </form>`)
  }) : null
  if (server) {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    destination = `https://localhost:${server.address().port}/sso`
  }
  const certificate = pem.replace(/-----[^\n]+-----|\s/g, '')
  const metadata = `<EntityDescriptor xmlns="${metadataNS}" entityID="${issuer}">
    <IDPSSODescriptor protocolSupportEnumeration="${protocolNS}">
      <KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="${ds}"><ds:X509Data>
        <ds:X509Certificate>${certificate}</ds:X509Certificate>
      </ds:X509Data></ds:KeyInfo></KeyDescriptor>
      <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${destination}"/>
    </IDPSSODescriptor>
  </EntityDescriptor>`

  return { destination, metadata, respond, close: () => server && new Promise(resolve => server.close(resolve)) }
}

function readRequest(redirect, destination, acs, audience) {
  const target = new URL(redirect)
  assert.equal(target.origin + target.pathname, destination)
  const request = parse(inflateRawSync(Buffer.from(target.searchParams.get('SAMLRequest'), 'base64')).toString())
  assert.equal(request.namespaceURI, protocolNS)
  assert.equal(request.getAttribute('Destination'), destination)
  assert.equal(request.getAttribute('AssertionConsumerServiceURL'), acs)
  assert.equal(request.getElementsByTagNameNS(assertionNS, 'Issuer')[0].textContent, audience)
  return { id: request.getAttribute('ID'), acs, audience }
}

async function browserSignIn(h, member) {
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch({ executablePath: process.env.BEAM_CHROMIUM_PATH || undefined, args: ['--ignore-certificate-errors'] })
  try {
    const page = await browser.newPage({ ignoreHTTPSErrors: true })
    await page.goto(h.origin + '/signin')
    await page.getByRole('link', { name: 'Continue with workplace SAML' }).click()
    const [start] = await Promise.all([
      page.waitForResponse(h.origin + '/auth/saml/start'),
      page.getByRole('button', { name: 'Continue to your identity provider' }).click(),
    ])
    assert.equal(start.status(), 303, 'a browser form can start the same-origin SAML flow')
    const [callback] = await Promise.all([
      page.waitForResponse(h.origin + '/auth/saml/acs'),
      page.getByRole('button', { name: 'Sign in at test IdP' }).click(),
    ])
    assert.equal(callback.status(), 303, 'the browser carries its sign-in state on the cross-site IdP POST')
    await page.getByRole('heading', { level: 1, name: 'My learning' }).waitFor()
    assert.equal((await (await page.request.get(h.origin + '/api/beam/me')).json()).id, member)
  } finally {
    await browser.close()
  }
}

export async function samlCheck() {
  const provider = await localIdentityProvider({ browser: process.argv.includes('--browser') })
  try {
    const isolated = await fixture()
    try { await checkSignIn(isolated, provider) }
    finally { await isolated.h.close() }
  } finally {
    await provider.close()
  }
}

async function checkSignIn({ h, api, cookies, ids }, provider) {
  let destination = provider.destination
  const metadata = new File([provider.metadata], 'idp.xml', { type: 'application/xml' })
  const appMetadata = parse(await (await h.raw('/auth/saml/metadata')).text())
  const audience = appMetadata.getAttribute('entityID')
  const acs = appMetadata.getElementsByTagNameNS(metadataNS, 'AssertionConsumerService')[0].getAttribute('Location')
  const configure = () => h.submit('saml.configure', cookies.owner, { metadata, employeeAttribute: attribute }, settings)

  assert.match(await (await h.raw('/app/business', { cookie: cookies.owner })).text(), /href="\/app\/integrations\/saml"/)
  assert.doesNotMatch(await (await h.raw('/signin')).text(), /href="\/auth\/saml"/)
  assert.equal((await h.raw(settings, { cookie: cookies.learner })).status, 403)
  await api('learner', 'saml.configure', {}, 403)
  const malformed = new File(['<!DOCTYPE xml><xml/>'], 'idp.xml', { type: 'application/xml' })
  assert.equal((await h.submit('saml.configure', cookies.owner, { metadata: malformed, employeeAttribute: attribute }, settings)).searchParams.get('error'), 'invalid_saml_metadata')
  assert.equal((await configure()).searchParams.get('error'), null, 'the owner can upload IdP metadata through Settings')
  assert.match(await (await h.raw('/signin')).text(), /href="\/auth\/saml"/)
  assert.match(await (await h.raw('/auth/saml')).text(), /action="\/auth\/saml\/start"/)

  await api('owner', 'person.directory', { member: ids.learner, employeeId })
  await api('owner', 'person.directory', { member: ids.owner, employeeId: 'E-SAML-OWNER' })
  await api('owner', 'saml.link', { employeeId: 'E-SAML-OWNER' }, 404)
  assert.equal((await h.submit('saml.link', cookies.owner, { employeeId }, settings)).searchParams.get('error'), null)
  assert.match(await (await h.raw(settings, { cookie: cookies.owner })).text(), new RegExp(employeeId))

  async function start() {
    const response = await h.raw('/auth/saml/start', { form: new URLSearchParams() })
    assert.equal(response.status, 303)
    const state = response.headers.getSetCookie()[0]
    assert.match(state, /HttpOnly; Secure; SameSite=None/)
    return { cookie: state.split(';')[0], ...readRequest(response.headers.get('location'), destination, acs, audience) }
  }
  const post = (request, xml, cookie = request.cookie) => h.fetch(acs, {
    method: 'POST', headers: { origin: new URL(destination).origin, 'sec-fetch-site': 'cross-site', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString('base64') }),
  })
  async function refused(request, xml, cookie) {
    const response = await post(request, xml, cookie)
    assert.equal(response.status, 401, 'invalid SAML responses are refused')
    assert.equal(response.headers.has('set-cookie'), false, 'a refusal never issues a session')
  }

  const state = await start()
  await refused(state, provider.respond(state, { signed: false }))
  await refused(state, provider.respond(state, { assertedAudience: 'urn:other:company' }))
  const assertionId = '_' + randomUUID()
  const signed = provider.respond(state, { assertionId })
  await refused(state, signed, '')
  await refused(state, signed.replace(employeeId, 'E-TAMPERED'))
  const attempts = await Promise.all([post(state, signed), post(state, signed)])
  assert.deepEqual(attempts.map(response => response.status).sort(), [303, 401], 'concurrent replay cannot issue a second session')
  const admitted = attempts.find(response => response.status === 303)
  assert.equal(admitted.headers.get('location'), '/app/learning')
  const session = admitted.headers.getSetCookie().find(cookie => cookie.startsWith('__Host-operator_session=')).split(';')[0]
  assert.equal((await h.api('me', session)).id, ids.learner, 'the signed employee ID selects the existing learner, regardless of email or group claims')
  const learning = await h.raw('/app/learning', { cookie: session })
  assert.equal(learning.status, 200)
  assert.match(await learning.text(), /<h1>My learning<\/h1>/)
  await api('owner', 'person.roles', { member: ids.learner, roles: ['learner', 'assessor'] })
  assert.equal((await h.api('me', session)).id, ids.learner, 'retaining the learner role keeps the SAML session')
  await refused(state, signed)
  const newState = await start()
  await refused(newState, provider.respond(newState, { assertionId }))
  await refused(newState, provider.respond(newState, { assertedEmployee: 'E-UNLINKED' }))

  if (process.argv.includes('--browser')) await browserSignIn(h, ids.learner)

  const beforeRotation = await start()
  const rotatedProvider = await localIdentityProvider()
  const rotated = new File([rotatedProvider.metadata], 'idp.xml', { type: 'application/xml' })
  assert.equal((await h.submit('saml.configure', cookies.owner, { metadata: rotated, employeeAttribute: attribute }, settings)).searchParams.get('error'), null)
  await refused(beforeRotation, provider.respond(beforeRotation))
  await h.api('me', session, undefined, 401)
  destination = rotatedProvider.destination
  const afterRotation = await start()
  await refused(afterRotation, provider.respond(afterRotation))
  const rotatedAdmission = await post(afterRotation, rotatedProvider.respond(afterRotation))
  assert.equal(rotatedAdmission.status, 303, 'replacement metadata preserves the existing link for the same provider')
  const rotatedSession = rotatedAdmission.headers.getSetCookie().find(cookie => cookie.startsWith('__Host-operator_session=')).split(';')[0]

  await api('owner', 'saml.unlink', { member: ids.learner })
  await h.api('me', rotatedSession, undefined, 401)
  await api('owner', 'saml.link', { employeeId })
  const beforeEmployeeChange = await start()
  await api('owner', 'person.directory', { member: ids.learner, employeeId: 'E-SAML-NEW' })
  await refused(beforeEmployeeChange, rotatedProvider.respond(beforeEmployeeChange))

  await api('owner', 'saml.disable', {})
  assert.doesNotMatch(await (await h.raw('/signin')).text(), /href="\/auth\/saml"/)
  assert.equal((await h.api('me', cookies.owner)).id, ids.owner, 'owner recovery still uses the original sign-in')
}
