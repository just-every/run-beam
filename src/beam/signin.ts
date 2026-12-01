import { defaultTreeAdapter as tree, parse, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import type { MailSender } from '../modules/operator-auth/index.mjs'
import { LANGUAGES, LANGUAGE_LABELS, type Language } from './language'
import { message } from './messages'
import { h } from './ui/html'

const interpolatedCopy = [
  [/^Sign in to (.+)$/, 'Sign in to {product}', 'product'],
  [/^Confirm sign-in to (.+)$/, 'Confirm sign-in to {product}', 'product'],
  [/^Your sign-in link for (.+)$/, 'Your sign-in link for {product}', 'product'],
  [/^Open this link to review and confirm\. On the confirmation page, press Confirm to sign in to (.+)\.$/, 'Open this link to review and confirm. On the confirmation page, press Confirm to sign in to {product}.', 'product'],
  [/^Continue with (.+)$/, 'Continue with {provider}', 'provider'],
  [/^Addresses at this domain sign in with (.+)\.$/, 'Addresses at this domain sign in with {provider}.', 'provider'],
] as const

function signInCopy(language: Language, text: string): string {
  if (language === 'en-US') return text
  const providerNote = text.indexOf(' Addresses at this domain sign in with ')
  if (providerNote > 0) return `${signInCopy(language, text.slice(0, providerNote))} ${signInCopy(language, text.slice(providerNote + 1))}`
  const expires = /^This link works once and expires in (\d+(?:\.\d+)?) (day|days|minute|minutes)\.$/.exec(text)
  if (expires) return message(language, 'This link works once and expires in {duration}.', {
    duration: message(language, `{count} ${expires[2]}`, { count: Number(expires[1]) }),
  })
  for (const [pattern, key, field] of interpolatedCopy) {
    const match = pattern.exec(text)
    if (match) return message(language, key, { [field]: match[1] })
  }
  return message(language, text)
}

type Element = DefaultTreeAdapterTypes.Element
const copyElements = new Set(['title', 'h1', 'label', 'button', 'p', 'a'])
const attribute = (element: Element, name: string) => element.attrs.find(attr => attr.name === name)

// The shared auth module owns the documents and forms. Translate text nodes and
// adjust only the language and destinations on those server-rendered surfaces.
function localizeDocument(html: string, language: Language, edit: (element: Element) => void) {
  const document = parse(html)
  function visit(node: DefaultTreeAdapterTypes.ParentNode) {
    for (const child of node.childNodes) {
      if (!tree.isElementNode(child)) continue
      if (copyElements.has(child.tagName)) {
        for (const text of child.childNodes) if (tree.isTextNode(text)) text.value = signInCopy(language, text.value)
      }
      visit(child)
      edit(child)
      if (child.tagName === 'html') {
        const lang = attribute(child, 'lang')
        if (lang) lang.value = language
      }
    }
  }
  visit(document)
  return serialize(document)
}

function withLanguage(path: string, origin: string, language: Language) {
  const url = new URL(path, origin)
  url.searchParams.set('lang', language)
  return url
}

export async function signInDocument(response: Response, url: URL, language: Language) {
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/html')) return response
  const signIn = url.pathname === '/signin'
  const body = localizeDocument(await response.text(), language, element => {
    const action = attribute(element, 'action')
    if (element.tagName === 'form' && action?.value === (signIn ? '/auth/magic-link' : '/auth/confirm')) {
      const target = withLanguage(action.value, url.origin, language)
      action.value = target.pathname + target.search
    }
    const href = attribute(element, 'href')
    if (!signIn && element.tagName === 'a' && href?.value === '/signin') {
      href.value = '/signin' + withLanguage(href.value, url.origin, language).search
    }
    if (signIn && element.tagName === 'main') {
      const query = new URLSearchParams()
      for (const key of ['returnTo', 'login_hint', 'notice', 'provider']) {
        const value = url.searchParams.get(key)
        if (value !== null) query.set(key, value)
      }
      const choices = LANGUAGES.map(locale => {
        query.set('lang', locale)
        return h`<a href="?${query}" lang="${locale}" aria-current="${locale === language}">${LANGUAGE_LABELS[locale]}</a>`
      })
      const nav = h`<nav class="secondary-link" aria-label="${message(language, 'Language')}">${choices[0]} · ${choices[1]}</nav>`
      for (const child of parseFragment(nav.html).childNodes) tree.appendChild(element, child)
    }
  })
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}

export function signInMail(sender: MailSender | undefined, origin: string, language: Language): MailSender | undefined {
  if (!sender) return undefined
  return { async send(mail) {
    // Base emits the same absolute confirmation URL in both mail alternatives.
    const separator = mail.text.lastIndexOf('\n\n')
    if (separator < 0) return sender.send(mail)
    const original = mail.text.slice(separator + 2)
    const link = withLanguage(original, origin, language)
    if (link.origin !== origin || link.pathname !== '/auth/confirm' || !link.searchParams.has('token')) return sender.send(mail)
    const html = localizeDocument(mail.html, language, element => {
      const href = attribute(element, 'href')
      if (element.tagName === 'a' && href?.value === original) href.value = link.href
    })
    const copy = mail.text.slice(0, separator)
    const expiry = copy.indexOf(' This link works once and expires in ')
    const text = expiry < 0 ? signInCopy(language, copy)
      : `${signInCopy(language, copy.slice(0, expiry))} ${signInCopy(language, copy.slice(expiry + 1))}`
    return sender.send({ ...mail, html, subject: signInCopy(language, mail.subject), text: `${text}\n\n${link.href}` })
  } }
}
