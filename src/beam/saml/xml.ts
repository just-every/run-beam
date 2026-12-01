import { DOMParser, XMLSerializer, onErrorStopParsing, type Element } from '@xmldom/xmldom'
import { insist } from '../core'

export const metadataNS = 'urn:oasis:names:tc:SAML:2.0:metadata'
export const assertionNS = 'urn:oasis:names:tc:SAML:2.0:assertion'
export const protocolNS = 'urn:oasis:names:tc:SAML:2.0:protocol'
export const signatureNS = 'http://www.w3.org/2000/09/xmldsig#'
export const redirectBinding = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect'
export const postBinding = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST'
export const maxXmlBytes = 128 * 1024

export function parseXml(xml: string) {
  // SAML inputs are UTF-8 XML without DTDs or processing instructions.
  insist(xml.length <= maxXmlBytes && !/<!\s*(?:DOCTYPE|ENTITY)|<\?(?!xml\s)/i.test(xml), 'invalid_saml_xml')
  const root = new DOMParser({ onError: onErrorStopParsing }).parseFromString(xml, 'application/xml').documentElement
  insist(root, 'invalid_saml_xml')
  let count = 0
  const pending = [{ node: root, depth: 1 }]
  while (pending.length) {
    const { node, depth } = pending.pop()!
    insist(depth <= 32 && ++count <= 2000, 'invalid_saml_xml')
    for (const child of children(node)) pending.push({ node: child, depth: depth + 1 })
  }
  return root
}

export function children(parent: Element, ns?: string, name?: string) {
  const elements: Element[] = []
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType !== 1) continue
    const element = node as Element
    if (!ns || element.namespaceURI === ns && element.localName === name) elements.push(element)
  }
  return elements
}

export function single(parent: Element, ns: string, name: string) {
  const matches = children(parent, ns, name)
  insist(matches.length === 1, 'invalid_saml_xml')
  return matches[0]
}

export function textOf(node: Element) {
  insist(children(node).length === 0, 'invalid_saml_xml')
  return node.textContent ?? ''
}

export function instant(value: string | null) {
  insist(value && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value), 'invalid_saml_time')
  const time = Date.parse(value)
  insist(Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19), 'invalid_saml_time')
  return time
}

export const serialize = (element: Element) => new XMLSerializer().serializeToString(element)
