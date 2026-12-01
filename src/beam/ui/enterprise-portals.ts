import { portalSessionsFragment } from './portal-sessions'
import { portalReportFragment } from './portal-report'
import type { PortalTheme } from '../portal-theme'
import { card, h, hidden, rows, type Html } from './html'

// The external entry frame reuses Beam's cards and typography without employee navigation.
export function portalFrame(title: string, body: Html, status = 200, brand?: { base: string; theme: PortalTheme; identity?: string }, heading = true) {
  const query = brand?.identity ? `?identity=${encodeURIComponent(brand.identity)}` : ''
  return new Response(h`<!doctype html><html lang="en-US"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Beam</title><link rel="stylesheet" href="/site/fonts.css"><link rel="stylesheet" href="/site/theme.css"><link rel="stylesheet" href="/beam.css">${brand ? h`<link rel="stylesheet" href="${brand.base}/theme.css${query}">${brand.theme.favicon ? h`<link rel="icon" href="${brand.base}/favicon${query}">` : ''}` : ''}</head><body><div class="app bare portal-entry"><header class="rail">${brand?.theme.logo ? h`<img class="portal-logo" src="${brand.base}/logo${query}" alt="${title}">` : ''}<p>External training</p></header><main class="work">${heading ? h`<h1>${title}</h1>` : ''}${body}</main></div></body></html>`.html, {
    status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff', 'x-robots-tag': 'noindex, nofollow',
      'content-security-policy': "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; media-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" },
  })
}
const disclosureFields = [
  ['operatorName', 'Training operator'], ['purpose', 'Learning purpose'], ['collectedData', 'Identity and learning data'],
  ['reportingRecipients', 'Reporting recipients'], ['providers', 'Service providers'], ['retentionAndHolds', 'Retention and holds'],
  ['certificateEffects', 'Certificate consequences'], ['withdrawal', 'Withdrawing consent'],
]
export function portalEntryPage(id: string, door: string, data: Record<string, any>, theme: PortalTheme) {
  const base = `/app/portal/${id}`
  const entry = (body: Html) => portalFrame(data.name, body, 200, { base, theme, identity: door === 'claim' ? data.identity : undefined })
  if (door === 'claim') return entry(card('Claim your invitation', h`<p>This invitation is for your verified account. Claiming it keeps your identity separate from employee records and other portals. It does not accept the training notice or grant administration.</p><form method="post" action="${base}/claim">${hidden('identity', data.identity)}<button type="submit">Claim invitation</button></form>`))
  if (door === 'sessions') return entry(portalSessionsFragment(base, data as any))
  if (door === 'report') return entry(portalReportFragment(base, data as any))
  if (door === 'roster') return entry(h`<p class="lede">Consenting learners</p><p><a href="${base}/catalog">Shared catalog</a> · <a href="${base}/report">Progress report</a> · <a href="${base}/consent">Your consent</a></p>${card('Portal roster', data.identities.length ? rows(data.identities.map((row: any) => ({ title: row.name, meta: `Consent accepted · ${new Date(row.consentAt).toISOString()}` }))) : h`<p>No consenting learners to show.</p>`)}`)
  if (door === 'catalog') return entry(h`<p class="lede">Shared course catalog</p><p><a href="/portal/${id}/catalog">My enrolled learning</a></p><p><a href="${base}/consent">Your consent</a>${data.administrator ? h` · <a href="${base}/report">Progress report</a>${data.kind !== 'employee' ? h` · <a href="${base}/sessions">Classroom sessions</a>` : ''}` : ''}</p>${card('Shared revisions', h`<p>These shared revisions are available for enrollment planning. Enrolled native text learning is available through My enrolled learning.</p>${data.courses.length ? rows(data.courses.map((course: any) => ({ title: course.title, meta: `Revision ${course.number}` }))) : h`<p>No courses are shared with this portal.</p>`}`)}`)
  return entry(h`<p class="lede">Your portal consent</p>${data.accessClosed ? h`<p class="flash">Portal admission is closed. You can still withdraw consent here.</p>` : ''}${card('Training notice', h`<p>Notice version ${data.noticeVersion}</p><p>${data.consentText}</p>${data.notice ? disclosureFields.map(([key, label]) => h`<h3>${label}</h3><p>${data.notice[key]}</p>`) : h`<p>The operator has not published a complete notice. Consent cannot be accepted yet.</p>`}`)}${card('Your decision', h`<p role="status">${data.accepted ? 'Consent accepted.' : 'Consent not accepted.'}</p>${data.decision ? h`<p>Last decision: ${data.decision.action === 'accept' ? 'accepted' : 'withdrawn'}, notice version ${data.decision.noticeVersion}, ${new Date(data.decision.at).toISOString()}.</p>` : ''}${!data.accessClosed && data.notice && !data.accepted ? h`<form method="post" action="${base}/consent">${hidden('noticeVersion', data.noticeVersion)}<label class="check"><input type="checkbox" name="accept" value="true" required> I accept this portal’s training notice.</label><button type="submit">Accept training notice</button></form>` : ''}<form method="post" action="${base}/consent">${hidden('withdraw', 'true')}<button type="submit" class="secondary">Withdraw consent</button></form><p>Withdrawal closes this portal’s learning and administrator access. It does not erase retained records or change consent in another portal. Renewed consent never restores administrator grants.</p>${data.accepted && !data.accessClosed ? h`<p><a href="${base}/catalog">Open shared catalog</a></p>` : ''}`)}`)
}
export function portalEntryError(code: string, status: number, consent?: string) {
  const attendanceErrors: Record<string, string> = {
    portal_attendance_changed: 'Attendance changed. Open the session roster again before saving.',
    portal_registration_closed: 'Registration closed when the classroom session began.',
    portal_session_not_ended: 'Attendance can be recorded after the session ends.',
    invalid_minutes: 'Enter a whole number of minutes within the allowed range.',
    session_in_past: 'Choose a start time in the future.',
  }
  const message = attendanceErrors[code] ?? (code === 'employee_identity_link_required' ? 'This account has an employee identity. Linking needs a separate review; no identity has been merged.' : code === 'portal_notice_changed' ? 'The training notice changed. Review the current notice before accepting.' : code === 'portal_consent_required' ? 'Review and accept this portal’s training notice before opening its catalog.' : 'This portal request is unavailable for your account. No access has been granted.')
  return portalFrame('Portal access unavailable', h`<p role="alert">${message}</p>${consent ? h`<p><a href="${consent}">Review your consent</a></p>` : ''}`, status)
}
