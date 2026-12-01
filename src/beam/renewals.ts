// AUTO-004: native and approved historical-credit recurrence, with separately
// consented notices for future cycles. Provider acceptance is never delivery.
import type { Bindings } from '../auth.server'
import { requireOwner, type Actor } from './actor'
import { insertAssignments } from './assignments'
import { complianceAudience } from './audiences'
import { controlledExecution } from './automation-execution'
import { assignCreditRenewal, creditRenewalCandidates, creditRenewalCycles } from './credit-renewals'
import { all, commit, insist, newId, now, one, stmt, type Row } from './core'
import type { Input } from './input'
import { business, requireBusiness } from './people'
import { captureRenewalNotices, renewalNoticeView } from './renewal-notice-outbox'
import { runRenewalNotices } from './renewal-notices'
import { addDays, addMonths, DAY, localDate, zonedInstant } from './time'

async function ruleFor(env: Bindings, actor: Actor, id: string) {
  requireOwner(actor)
  const rule = await one(env, 'SELECT * FROM beam_renewal_rules WHERE id=?', id)
  insist(rule, 'renewal_rule_not_found', 404)
  return rule
}

export async function saveRenewal(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  const course = input.text('course'), basis = input.text('basis')
  insist(['expiry', 'annual'].includes(basis), 'invalid_recurrence')
  insist(await one(env, 'SELECT 1 FROM beam_courses WHERE id=? AND published_revision_id IS NOT NULL AND retired_at IS NULL', course), 'course_not_available', 409)
  const id = newId(), lead = input.integer('leadDays', { max: 365 })!, grace = input.integer('graceDays', { max: 365 })!
  await commit(env, [stmt(env, "INSERT INTO beam_renewal_rules(id,course_id,basis,lead_days,grace_days,state,created_by,created_at) VALUES(?,?,?,?,?,'draft',?,?)", id, course, basis, lead, grace, actor.id, now())],
    { actor, action: 'renewal.save', subject: id, detail: { course, basis, leadDays: lead, graceDays: grace } })
  return { id }
}

/** Approved credit first, then the latest native completion per person/course.
 * Audit order breaks tied offline native dates, as in BEAM-12. */
async function candidates(env: Bindings, rule: Row): Promise<Row[]> {
  const settings = await requireBusiness(env), today = localDate(now(), settings.timezone)
  const creditItems = await creditRenewalCandidates(env, rule, settings.timezone)
  const covered = new Set(creditItems.filter(row => row.expiresAt > now() && !row.renewedAssignment && !row.nativeCurrent && !row.nativeSuperseded).map(row => row.learner))
  const records = await all(env, `SELECT c.id AS completion,c.learner_id AS learner,m.name AS learnerName,c.completed_at,c.expires_at,
      a.renewal_days AS renewalDays,a.path_revision_id AS pathRevision,a.prerequisite_course_id AS prerequisite,
      cy.assignment_id AS renewedAssignment,
      (SELECT id FROM beam_assignments open WHERE open.learner_id=c.learner_id AND open.course_id=c.course_id AND open.status='open') AS openAssignment,
      co.retired_at,co.published_revision_id
    FROM beam_completions c JOIN beam_members m ON m.id=c.learner_id JOIN oa_operators o ON o.id=m.operator_id
      JOIN beam_courses co ON co.id=c.course_id LEFT JOIN beam_assignments a ON a.id=c.assignment_id
      LEFT JOIN beam_renewal_cycles cy ON cy.completion_id=c.id
    WHERE c.course_id=? AND o.status='active' AND m.employment<>'terminated' AND a.compliance_requirement_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM beam_compliance_placements p JOIN beam_compliance_requirements r ON r.id=p.requirement_id
        WHERE p.member_id=c.learner_id AND r.course_id=c.course_id)
      AND c.id=(
      SELECT latest.id FROM beam_completions latest LEFT JOIN beam_audit recorded ON recorded.action='completion.record' AND recorded.subject=latest.id
      WHERE latest.learner_id=c.learner_id AND latest.course_id=c.course_id
      ORDER BY latest.completed_at DESC,recorded.id DESC,latest.id DESC LIMIT 1) ORDER BY m.name,c.id`, rule.course_id)
  return [...creditItems, ...records.flatMap(row => {
    if (covered.has(row.learner)) return []
    const expiresAt = rule.basis === 'annual' ? row.completed_at + 365 * DAY : row.expires_at
    if (expiresAt === null) return []
    const expiryDate = localDate(expiresAt, settings.timezone), opensOn = addDays(expiryDate, -rule.lead_days)
    const dueDate = addDays(expiryDate, rule.grace_days)
    const outcome = row.renewedAssignment ? 'already_renewed' : row.openAssignment ? 'already_open' : row.retired_at || !row.published_revision_id ? 'course_unavailable' : today < opensOn ? 'not_due' : 'would_assign'
    return [{ ...row, source: 'native', event: row.completion, expiresAt, expiryDate, opensOn, dueDate, timezone: settings.timezone, outcome,
      coverage: now() > zonedInstant(dueDate, '17:00', settings.timezone) ? 'overdue' : now() < expiresAt ? 'current' : rule.basis === 'expiry' ? 'expired_in_grace' : 'cycle_due_in_grace' }]
  })]
}

export async function previewRenewal(env: Bindings, actor: Actor, input: Input) {
  const rule = await ruleFor(env, actor, input.text('rule')), items = await candidates(env, rule)
  await commit(env, [stmt(env, 'UPDATE beam_renewal_rules SET previewed_at=? WHERE id=?', now(), rule.id)],
    { actor, action: 'renewal.preview', subject: rule.id, detail: { items } })
  return { items }
}

export async function setRenewalState(env: Bindings, actor: Actor, input: Input) {
  const rule = await ruleFor(env, actor, input.text('rule')), state = input.text('state')
  insist(state === 'active' || state === 'paused', 'invalid_state')
  if (state === 'active') insist(rule.previewed_at, 'dry_run_required', 409)
  await commit(env, [
    ...(state === 'active' ? [stmt(env, "UPDATE beam_renewal_rules SET state='paused' WHERE course_id=? AND state='active'", rule.course_id)] : []),
    stmt(env, 'UPDATE beam_renewal_rules SET state=?,enabled_by=?,enabled_at=? WHERE id=?', state, actor.id, now(), rule.id),
  ], { actor, action: `renewal.${state}`, subject: rule.id })
  return { id: rule.id, state }
}

/** Scheduled invocations never retry held/failed events; the owner's explicit run rechecks current inputs and policy. */
export async function runRenewals(env: Bindings, manual = false, only?: string) {
  if (!await business(env)) return []
  const results = []
  for (const rule of await all(env, "SELECT * FROM beam_renewal_rules WHERE state='active' AND (? IS NULL OR id=?) ORDER BY created_at", only ?? null, only ?? null)) {
    for (const item of await candidates(env, rule)) {
      if (item.outcome !== 'would_assign') continue
      const outcome = await controlledExecution(env, { kind: 'renewal', rule: rule.id, event: item.event, learner: item.learner, authority: rule.enabled_by, unit: null, manual,
        input: { completion: item.completion, ...(item.source === 'history_credit' ? { credit: item.credit, history: item.history, source: item.creditSource, learner: item.learner } : {}), course: rule.course_id, basis: rule.basis, expiresAt: item.expiresAt, dueDate: item.dueDate, timezone: item.timezone, leadDays: rule.lead_days, graceDays: item.source === 'history_credit' ? 0 : rule.grace_days } }, async artifact => {
        insist(await one(env, "SELECT 1 FROM beam_renewal_rules WHERE id=? AND state='active' AND enabled_by=?", rule.id, rule.enabled_by), 'renewal_rule_changed', 409)
        // Recheck the source and open enrollment immediately before the write, including an interrupted replay.
        const current = (await candidates(env, rule)).find(row => row.event === item.event)
        const prior = await one(env, 'SELECT id FROM beam_assignments WHERE id=?', artifact)
        insist(current, 'renewal_source_changed', 409)
        if (!prior && current.outcome !== 'would_assign') return current.outcome
        if (item.source === 'history_credit') {
          insist(current.expiresAt === item.expiresAt && current.dueDate === item.dueDate && current.timezone === item.timezone,
            'renewal_source_changed', 409)
          return await assignCreditRenewal(env, rule, current, artifact)
        }
        const inserted = prior ? { created: [prior.id] } : await insertAssignments(env, { id: rule.enabled_by } as Actor, [{ id: artifact, learner: item.learner, course: rule.course_id,
          dueDate: item.dueDate, dueTime: '17:00', timezone: item.timezone, reason: 'scheduled renewal', noticeEvent: 'renewal', renewalDays: item.renewalDays,
          pathRevision: item.pathRevision, prerequisite: item.prerequisite }], 'assignment.renewal')
        if (!inserted.created.length) return 'already_open'
        const cycleAt = now()
        await commit(env, [stmt(env, 'INSERT OR IGNORE INTO beam_renewal_cycles VALUES(?,?,?,?,?,?,?)', item.completion, rule.id, artifact, item.expiresAt, item.dueDate, item.timezone, cycleAt),
          ...captureRenewalNotices(env, rule, artifact, cycleAt)],
          { actor: rule.enabled_by, action: 'renewal.assign', subject: artifact, detail: { completion: item.completion, rule: rule.id, expiresAt: item.expiresAt, dueDate: item.dueDate } })
        return 'assigned'
      })
      results.push({ rule: rule.id, completion: item.completion, ...(item.source === 'history_credit' ? { credit: item.credit, learner: item.learner, history: item.history } : {}), outcome })
    }
  }
  await runRenewalNotices(env, only)
  return results
}

type Placement = Awaited<ReturnType<typeof complianceAudience>>[number]

function programCycle(row: Placement, at: number, businessZone: string) {
  const nativeZone = row.nativeExpiry !== null ? row.nativeTimezone! : businessZone
  const nativeExpiry = row.nativeExpiry ?? (row.completedAt === null ? null
    : zonedInstant(addMonths(localDate(row.completedAt, nativeZone), row.renewalMonths), '17:00', nativeZone))
  const useCredit = row.creditedExpiry !== null && (row.completedAt === null ||
    (nativeExpiry !== null && nativeExpiry <= at && row.creditApprovedAt !== null && row.completedAt < row.creditApprovedAt))
  const source = useCredit ? `credit:${row.credit}` : row.completion ? `completion:${row.completion}` : 'initial'
  const timezone = source !== 'initial' && !useCredit ? nativeZone : businessZone
  const today = localDate(at, timezone)
  if (source !== 'initial') {
    const dueDate = localDate((useCredit ? row.creditedExpiry : nativeExpiry)!, timezone)
    return today < addDays(dueDate, -row.leadDays) ? null : { source, dueDate, timezone }
  }
  const change = row.state === 'CA' ? row.supervisorSince : row.transferredOn
  const anchor = [row.hiredOn, change].filter((date): date is string => !!date).sort().at(-1)
    ?? localDate(row.approvedAt, timezone)
  return today < anchor ? null : { source, dueDate: addMonths(anchor, row.initialMonths), timezone }
}

function programAuthority(env: Bindings, program: string) {
  return one(env, `SELECT 1 FROM beam_compliance_active active JOIN beam_compliance_programs p ON p.id=active.program_id
    JOIN beam_members m ON m.id=p.approved_by JOIN oa_operators o ON o.id=m.operator_id
    WHERE p.id=? AND m.employment<>'terminated' AND m.erasure_pending=0 AND o.status='active'
      AND (o.role='owner' OR (EXISTS(SELECT 1 FROM beam_member_roles role WHERE role.member_id=m.id AND role.role='reviewer')
      AND NOT EXISTS(SELECT 1 FROM beam_compliance_requirements r JOIN beam_courses c ON c.id=r.course_id
        WHERE r.program_id=p.id AND c.reviewer_id<>m.id)))`, program)
}

export async function runCompliancePrograms(env: Bindings, manual = false) {
  const settings = await business(env)
  if (!settings) return []
  const at = now(), timezone = settings.timezone
  const results: { learner: string; requirement: string; outcome: string }[] = []
  // Withdraw only assignments Beam created for programs. Keep completed records,
  // unrelated assignments and applicable work during a leave of absence.
  const stillApplies = `EXISTS(SELECT 1 FROM beam_compliance_placements p
    WHERE p.member_id=a.learner_id AND p.revision_id=a.course_revision_id AND p.state=previous.state)`
  const withdrawals = await all<{ id: string; member: string; placement: number; requirement: string; program: string; authority: string }>(env,
    `SELECT a.id,a.learner_id AS member,m.compliance_placement AS placement,r.id AS requirement,active.program_id AS program,current.approved_by AS authority
      FROM beam_assignments a JOIN beam_members m ON m.id=a.learner_id JOIN beam_compliance_requirements r ON r.id=a.compliance_requirement_id
      JOIN beam_compliance_programs previous ON previous.id=r.program_id JOIN beam_compliance_active active ON active.state=previous.state
      JOIN beam_compliance_programs current ON current.id=active.program_id
      WHERE a.status='open' AND NOT ${stillApplies}`)
  for (const row of withdrawals) {
    const outcome = await controlledExecution(env, { kind: 'audience', rule: row.program, event: `withdraw:${row.id}:${row.placement}`,
      learner: row.member, authority: row.authority, unit: null, manual, input: { assignment: row.id, requirement: row.requirement },
      authorized: async () => !!await programAuthority(env, row.program) }, async () => {
      const [changed] = await env.DB.batch([
        stmt(env, `UPDATE beam_assignments AS a SET status='cancelled' WHERE a.id=? AND a.status='open' AND EXISTS(
          SELECT 1 FROM beam_compliance_requirements r JOIN beam_compliance_programs previous ON previous.id=r.program_id
          JOIN beam_compliance_active active ON active.state=previous.state
          WHERE r.id=a.compliance_requirement_id AND active.program_id=? AND NOT ${stillApplies})`, row.id, row.program),
        stmt(env, `INSERT INTO beam_audit(at,actor,action,subject,detail) SELECT ?,?,'compliance.withdraw',?,? WHERE changes()=1`,
          now(), row.authority, row.id, JSON.stringify({ requirement: row.requirement, reason: 'program no longer applies' })),
      ])
      return changed.meta.changes === 1 ? 'withdrawn' : 'placement_changed'
    })
    results.push({ learner: row.member, requirement: row.requirement, outcome })
  }
  for (const row of await complianceAudience(env)) {
    const cycle = programCycle(row, at, timezone)
    if (!cycle) continue
    const initial = cycle.source === 'initial'
    const outcome = await controlledExecution(env, { kind: initial ? 'audience' : 'renewal', rule: row.requirement,
      event: `${row.member}:${row.placement}:${cycle.source}`, learner: row.member, authority: row.authority, unit: null, manual,
      input: { course: row.course, revision: row.revision, ...cycle },
      authorized: async () => !!await programAuthority(env, row.program) }, async artifact => {
      if (await one(env, 'SELECT 1 FROM beam_assignments WHERE id=?', artifact)) return 'assigned'
      const live = (await complianceAudience(env, row.member)).find(item => item.requirement === row.requirement && item.placement === row.placement)
      const current = live && programCycle(live, at, timezone)
      insist(live && current?.source === cycle.source && current.dueDate === cycle.dueDate && current.timezone === cycle.timezone, 'program_placement_changed', 409)
      const { created } = await insertAssignments(env, { id: row.authority } as Actor, [{
        id: artifact, learner: row.member, course: row.course, dueDate: current.dueDate, dueTime: '17:00', timezone: current.timezone,
        reason: `${row.state} compliance ${initial ? 'program' : 'renewal'}`,
        noticeEvent: initial ? undefined : 'renewal',
        compliance: { requirement: row.requirement, revision: row.revision, placement: row.placement, completion: live.completion, credit: live.credit },
      }], initial ? 'compliance.assign' : 'compliance.renew')
      insist(created.length, 'program_placement_changed', 409)
      return 'assigned'
    })
    results.push({ learner: row.member, requirement: row.requirement, outcome })
  }
  return results
}

export async function replayCompliancePrograms(env: Bindings, actor: Actor) {
  requireOwner(actor)
  insist(!actor.agent && !actor.viewAs, 'human_session_required', 403)
  return { results: await runCompliancePrograms(env, true) }
}

export async function replayRenewal(env: Bindings, actor: Actor, input: Input) {
  const rule = await ruleFor(env, actor, input.text('rule'))
  insist(rule.state === 'active', 'rule_not_active', 409)
  return { results: await runRenewals(env, true, rule.id) }
}

export async function renewalView(env: Bindings, actor: Actor) {
  requireOwner(actor)
  const rules = await all(env, 'SELECT r.*,c.title FROM beam_renewal_rules r JOIN beam_courses c ON c.id=r.course_id ORDER BY r.created_at DESC')
  return { rules: await Promise.all(rules.map(async rule => ({ ...rule, items: await candidates(env, rule) }) as Row)),
    cycles: [...await all(env, `SELECT cy.*,m.name AS learnerName,c.title FROM beam_renewal_cycles cy JOIN beam_completions done ON done.id=cy.completion_id
      JOIN beam_members m ON m.id=done.learner_id JOIN beam_courses c ON c.id=done.course_id ORDER BY cy.created_at DESC LIMIT 100`),
      ...await creditRenewalCycles(env)].sort((a, b) => b.created_at - a.created_at).slice(0, 100),
    notices: await renewalNoticeView(env) }
}
