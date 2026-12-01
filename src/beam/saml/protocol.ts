import { Buffer } from 'node:buffer'
import { createPublicKey } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { SignedXml } from 'xml-crypto'
import { insist } from '../core'
import { esc } from '../ui/html'
import { assertionNS, children, instant, metadataNS, parseXml, postBinding, protocolNS, redirectBinding, serialize, signatureNS, single, textOf } from './xml'

export const entryPath = '/auth/saml'
export const startPath = `${entryPath}/start`
export const metadataPath = `${entryPath}/metadata`
export const acsPath = `${entryPath}/acs`
export const requestLifetime = 5 * 60 * 1000
const skew = 60 * 1000
const exclusive = 'http://www.w3.org/2001/10/xml-exc-c14n#'
const rsa256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'
const sha256 = 'http://www.w3.org/2001/04/xmlenc#sha256'
const enveloped = `${signatureNS}enveloped-signature`
const bearer = 'urn:oasis:names:tc:SAML:2.0:cm:bearer'

function publicKey(certificate: string) {
  return createPublicKey(`-----BEGIN CERTIFICATE-----\n${certificate.match(/.{1,64}/g)?.join('\n')}\n-----END CERTIFICATE-----\n`)
}

export function idpMetadata(bytes: Uint8Array, at: number) {
  const root = parseXml(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  insist(root.namespaceURI === metadataNS && root.localName === 'EntityDescriptor', 'invalid_saml_metadata')
  const issuer = root.getAttribute('entityID')
  insist(issuer && issuer.length <= 1024 && !/[\s\u0000-\u001f]/.test(issuer), 'invalid_saml_metadata')
  const idp = single(root, metadataNS, 'IDPSSODescriptor')
  insist(idp.getAttribute('protocolSupportEnumeration')?.split(/\s+/).includes(protocolNS)
    && idp.getAttribute('WantAuthnRequestsSigned') !== 'true' && idp.getAttribute('WantAuthnRequestsSigned') !== '1', 'invalid_saml_metadata')
  const endpoint = children(idp, metadataNS, 'SingleSignOnService').find(node => node.getAttribute('Binding') === redirectBinding)
  const ssoUrl = new URL(endpoint?.getAttribute('Location') ?? '')
  insist(ssoUrl.protocol === 'https:' && !ssoUrl.username && !ssoUrl.password && !ssoUrl.hash && ssoUrl.href.length <= 2048
    && !['SAMLRequest', 'SAMLResponse', 'RelayState', 'SigAlg', 'Signature'].some(name => ssoUrl.searchParams.has(name)), 'invalid_saml_metadata')
  const expiry = [root, idp].filter(node => node.hasAttribute('validUntil')).map(node => instant(node.getAttribute('validUntil')))
  const validUntil = expiry.length ? Math.min(...expiry) : null
  insist(validUntil === null || validUntil > at, 'invalid_saml_metadata')

  const certificates = [...new Set(children(idp, metadataNS, 'KeyDescriptor')
    .filter(node => !node.hasAttribute('use') || node.getAttribute('use') === 'signing')
    .flatMap(node => children(node, signatureNS, 'KeyInfo'))
    .flatMap(node => children(node, signatureNS, 'X509Data'))
    .flatMap(node => children(node, signatureNS, 'X509Certificate'))
    .map(node => textOf(node).replace(/\s/g, '')))]
  insist(certificates.length > 0 && certificates.length <= 5, 'invalid_saml_metadata')
  for (const certificate of certificates) {
    insist(/^[A-Za-z0-9+/]+={0,2}$/.test(certificate) && certificate.length <= 8192, 'invalid_saml_metadata')
    const key = publicKey(certificate)
    insist(key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048, 'invalid_saml_metadata')
  }
  return { issuer, ssoUrl: ssoUrl.href, certificates, validUntil }
}

export function serviceProviderMetadata(origin: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<EntityDescriptor xmlns="${metadataNS}" entityID="${esc(origin + metadataPath)}">
  <SPSSODescriptor protocolSupportEnumeration="${protocolNS}" AuthnRequestsSigned="false">
    <AssertionConsumerService Binding="${postBinding}" Location="${esc(origin + acsPath)}" index="0" isDefault="true"/>
  </SPSSODescriptor>
</EntityDescriptor>`
}

export function authnRequest(origin: string, destination: string, id: string, at: number) {
  const xml = `<samlp:AuthnRequest xmlns:samlp="${protocolNS}" xmlns:saml="${assertionNS}"
    ID="${esc(id)}" Version="2.0" IssueInstant="${new Date(at).toISOString()}" Destination="${esc(destination)}"
    AssertionConsumerServiceURL="${esc(origin + acsPath)}" ProtocolBinding="${postBinding}">
    <saml:Issuer>${esc(origin + metadataPath)}</saml:Issuer>
  </samlp:AuthnRequest>`
  const url = new URL(destination)
  url.searchParams.set('SAMLRequest', Buffer.from(deflateRawSync(xml)).toString('base64'))
  return url.href
}

function samlId(value: string | null) {
  insist(value && /^[A-Za-z_][A-Za-z0-9_.:-]{0,254}$/.test(value), 'invalid_saml_id')
  return value
}

function signedResponse(xml: string, certificates: string[]) {
  const root = parseXml(xml)
  insist(root.namespaceURI === protocolNS && root.localName === 'Response', 'invalid_saml_response')
  const signature = single(root, signatureNS, 'Signature')
  const info = single(signature, signatureNS, 'SignedInfo')
  const ref = single(info, signatureNS, 'Reference')
  const transforms = children(single(ref, signatureNS, 'Transforms'), signatureNS, 'Transform')
  insist(children(info).length === 3 && children(ref).length === 3
    && children(signature, signatureNS, 'SignatureValue').length === 1
    && children(signature).every(node => node.namespaceURI === signatureNS
      && ['SignedInfo', 'SignatureValue', 'KeyInfo'].includes(node.localName ?? ''))
    && single(info, signatureNS, 'CanonicalizationMethod').getAttribute('Algorithm') === exclusive
    && single(info, signatureNS, 'SignatureMethod').getAttribute('Algorithm') === rsa256
    && single(ref, signatureNS, 'DigestMethod').getAttribute('Algorithm') === sha256
    && ref.getAttribute('URI') === '#' + samlId(root.getAttribute('ID'))
    && transforms.length === 2 && children(single(ref, signatureNS, 'Transforms')).length === 2
    && transforms[0].getAttribute('Algorithm') === enveloped
    && transforms[1].getAttribute('Algorithm') === exclusive, 'invalid_saml_signature')

  const signatureXml = serialize(signature)
  for (const certificate of certificates) {
    // Only uploaded signing keys are trusted. Never use a response's KeyInfo.
    const verifier = new SignedXml({ publicCert: publicKey(certificate), getCertFromKeyInfo: () => null })
    verifier.loadSignature(signatureXml)
    try {
      if (verifier.checkSignature(xml)) {
        const references = verifier.getSignedReferences()
        insist(references.length === 1, 'invalid_saml_signature')
        return parseXml(references[0])
      }
    } catch {
      // Another pinned key may have signed during a rotation.
    }
  }
  insist(false, 'invalid_saml_signature')
}

export function verifyResponse(input: {
  xml: string; origin: string; issuer: string; certificates: string[]; employeeAttribute: string; requestId: string; at: number
}) {
  const { origin, issuer, certificates, requestId, at } = input
  // All application decisions use only the exact XML reference verified above.
  const response = signedResponse(input.xml, certificates)
  function checkIssuerAndTime(element: typeof response) {
    const issued = instant(element.getAttribute('IssueInstant'))
    insist(element.getAttribute('Version') === '2.0' && textOf(single(element, assertionNS, 'Issuer')) === issuer
      && issued > at - requestLifetime && issued <= at + skew, 'invalid_saml_response')
  }
  checkIssuerAndTime(response)
  const acs = origin + acsPath
  insist(response.getAttribute('Destination') === acs && response.getAttribute('InResponseTo') === requestId
    && single(single(response, protocolNS, 'Status'), protocolNS, 'StatusCode').getAttribute('Value')
      === 'urn:oasis:names:tc:SAML:2.0:status:Success', 'invalid_saml_response')
  const assertion = single(response, assertionNS, 'Assertion')
  insist(children(response, assertionNS, 'EncryptedAssertion').length === 0, 'invalid_saml_response')
  checkIssuerAndTime(assertion)
  const subject = single(assertion, assertionNS, 'Subject')
  const confirmation = single(subject, assertionNS, 'SubjectConfirmation')
  const confirmationData = single(confirmation, assertionNS, 'SubjectConfirmationData')
  insist(confirmation.getAttribute('Method') === bearer && confirmationData.getAttribute('Recipient') === acs
    && confirmationData.getAttribute('InResponseTo') === requestId && !confirmationData.hasAttribute('Address')
    && !confirmationData.hasAttribute('NotBefore'), 'invalid_saml_subject')
  const bearerExpiry = instant(confirmationData.getAttribute('NotOnOrAfter'))

  const conditions = single(assertion, assertionNS, 'Conditions')
  const expiry = instant(conditions.getAttribute('NotOnOrAfter'))
  insist(Math.min(expiry, bearerExpiry) > at
    && (!conditions.hasAttribute('NotBefore') || instant(conditions.getAttribute('NotBefore')) <= at + skew), 'invalid_saml_time')
  const audiences = children(conditions, assertionNS, 'AudienceRestriction')
  insist(audiences.length === 1 && children(conditions).every(node => node.namespaceURI === assertionNS
    && ['AudienceRestriction', 'OneTimeUse'].includes(node.localName ?? ''))
    && textOf(single(audiences[0], assertionNS, 'Audience')) === origin + metadataPath, 'invalid_saml_audience')

  const authn = single(assertion, assertionNS, 'AuthnStatement')
  const sessionExpiry = authn.hasAttribute('SessionNotOnOrAfter') ? instant(authn.getAttribute('SessionNotOnOrAfter')) : null
  insist(instant(authn.getAttribute('AuthnInstant')) <= at + skew && (sessionExpiry === null || sessionExpiry > at), 'invalid_saml_time')
  const attributes = children(assertion, assertionNS, 'AttributeStatement').flatMap(node => children(node, assertionNS, 'Attribute'))
    .filter(node => node.getAttribute('Name') === input.employeeAttribute)
  insist(attributes.length === 1, 'invalid_saml_employee')
  const employeeId = textOf(single(attributes[0], assertionNS, 'AttributeValue'))
  insist(employeeId.length > 0 && employeeId.length <= 100 && employeeId === employeeId.trim(), 'invalid_saml_employee')
  // An IdP can issue long-lived conditions. The request and issue time still
  // bound admission, so both replay markers can expire after that window.
  return { responseId: samlId(response.getAttribute('ID')), assertionId: samlId(assertion.getAttribute('ID')),
    employeeId, acceptedUntil: Math.min(expiry, bearerExpiry), expiresAt: at + requestLifetime + skew, sessionExpiry }
}
