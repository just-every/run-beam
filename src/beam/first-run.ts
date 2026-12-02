import type { FirstRunContent } from '@runeditrun/rer/modules/first-run'
import type { Bindings } from '../auth.server'
import { ensureMember, ROLES } from './actor'
import { insist, now, one, stmt } from './core'
import { emptyDraft } from './courses'
import { validTimezone } from './time'

export const ONBOARDING_COURSE = 'first-run-onboarding'

function companyText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export async function applyFirstRun(env: Bindings, content: FirstRunContent) {
  const untouched = 'NOT EXISTS (SELECT 1 FROM beam_business) AND NOT EXISTS (SELECT 1 FROM beam_courses)'
  if (!await one(env, `SELECT 1 WHERE ${untouched}`)) return
  const owner = await one<{ id: string; email: string; name: string }>(env, `
    SELECT o.id, o.email, o.display_name AS name FROM oa_bootstrap b
    JOIN oa_operators o ON o.id=b.claim_id WHERE o.role='owner' AND o.status='active'`)
  insist(owner, 'first_run_owner_unavailable', 503)

  const name = companyText(content.name, 120)
  const timezone = companyText(content.timeZone, 64)
  insist(name && validTimezone(timezone), 'invalid_first_run_company')
  const about = companyText(content.about, 500)
  const offers = (Array.isArray(content.offers) ? content.offers : []).slice(0, 50).flatMap(offer => {
    const title = companyText(offer?.name, 160)
    if (!title) return []
    const description = companyText(offer.description, 500)
    return [description ? `${title}: ${description}` : title]
  })
  const draft = emptyDraft(`Getting started at ${name}`, `An introduction to ${name} for new staff.`)
  draft.lessons.push({
    id: 'welcome', title: 'Welcome and what we do', sources: [],
    body: [`Welcome to ${name}.`, about, offers.length ? `What we offer:\n${offers.join('\n')}` : '',
      'Ask your manager which procedures you should learn first and where to find their current instructions.'].filter(Boolean).join('\n\n'),
  })

  const member = await one<{ id: string }>(env, 'SELECT id FROM beam_members WHERE operator_id=?', owner.id)
    ?? await ensureMember(env, owner.email.toLowerCase(), owner.name, [...ROLES])
  const at = now()
  // The first insert wins even across isolates and concurrent owner edits.
  // Each subsequent statement depends on the preceding insert in this batch.
  await env.DB.batch([
    stmt(env, `INSERT INTO beam_business (singleton, name, timezone, updated_at) SELECT 1, ?, ?, ? WHERE ${untouched}`, name, timezone, at),
    stmt(env, `INSERT INTO beam_audit (at, actor, action, subject, detail)
      SELECT ?, 'installer', 'business.first_run', 'business', ? WHERE changes()=1`, at, JSON.stringify({ name, timezone })),
    stmt(env, `INSERT INTO beam_courses (id, title, reviewer_id, created_by, created_at, draft_json, draft_version)
      SELECT ?, ?, ?, ?, ?, ?, 1 WHERE changes()=1`, ONBOARDING_COURSE, draft.title, member.id, member.id, at, JSON.stringify(draft)),
    stmt(env, `INSERT INTO beam_audit (at, actor, action, subject, detail)
      SELECT ?, 'installer', 'course.first_run', ?, ? WHERE changes()=1`,
    at, ONBOARDING_COURSE, JSON.stringify({ title: draft.title, reviewer: member.id, inputFields: ['name', ...(about ? ['about'] : []), ...(offers.length ? ['offers'] : [])] })),
    // The configured owner has already claimed the installation through native auth.
    stmt(env, `INSERT INTO oa_first_run (singleton, completed_by, completed_at)
      SELECT 1, ?, ? WHERE changes()=1 ON CONFLICT(singleton) DO NOTHING`, owner.id, at),
  ])
}
