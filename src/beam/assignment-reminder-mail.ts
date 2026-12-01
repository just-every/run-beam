import type { Bindings } from '../auth.server'
import { operatorMail } from '../mail.server.mjs'
import { createD1DevelopmentOutbox } from '../modules/mail/src/development/index.mjs'
import { requireOwner, type Actor } from './actor'
import { ASSIGNMENT_REMINDER_RULE, queueAssignmentReminders, REMINDER_ELIGIBLE, REMINDER_SOURCE, reminderStartsAt, suppressObsoleteReminders } from './assignment-reminders'
import { controlledExecution } from './automation-execution'
import { all, insist, now, one, sha256Hex, stmt } from './core'
import type { Input } from './input'
import { languagePreference } from './language'
import { message } from './messages'
import { themeMail } from './portal-theme'
import { formatLocal, zoneName } from './time'
import { h } from './ui/html'

const SEND_LEASE_MS = 60_000
const POLICY = 'beam_assignment_reminder_policy'
const ACTIVE_OWNER = `EXISTS(SELECT 1 FROM beam_members owner JOIN oa_operators op ON op.id=owner.operator_id
  WHERE owner.id=p.updated_by AND owner.employment='active' AND op.status='active' AND op.role='owner')`

interface Policy { version: number; enabled: number; cost_cents: number; updated_by: string | null }
const policy = (env: Bindings) => one<Policy>(env, `SELECT * FROM ${POLICY} WHERE id=1`)

function requireHumanOwner(actor: Actor) {
  requireOwner(actor)
  insist(!actor.agent && !actor.app && !actor.viewAs, 'human_session_required', 403)
}

export async function saveAssignmentReminderPolicy(env: Bindings, actor: Actor, input: Input) {
  requireHumanOwner(actor)
  const enabled = input.flag('enabled'), version = input.integer('version')!
  const costCents = input.integer('costCents', { max: 100_000 })!
  const [updated] = await env.DB.batch([
    stmt(env, `UPDATE ${POLICY} SET enabled=?,cost_cents=?,updated_by=?,version=version+1 WHERE id=1 AND version=?`,
      Number(enabled), costCents, actor.id, version),
    stmt(env, `INSERT INTO beam_audit(at,actor,action,subject,detail)
      SELECT ?,?,'assignment-reminders.policy',?,? WHERE changes()=1`,
    now(), actor.id, ASSIGNMENT_REMINDER_RULE, JSON.stringify({ enabled, version: version + 1, costCents })),
  ])
  insist(updated.meta.changes === 1, 'policy_changed', 409)
  return { enabled, version: version + 1, costCents }
}

interface Pending {
  id: string; assignment_id: string; kind: 'due_soon' | 'overdue'; due_at: number
  learner: string; email: string; zone: string; title: string; revision: string
}

const CURRENT = `a.due_at=n.due_at AND (n.kind='overdue' OR n.due_at>?1)`
const PENDING = `SELECT n.id,n.assignment_id,n.kind,n.due_at,a.learner_id AS learner,m.email,
  COALESCE(m.time_zone,a.timezone) AS zone,r.title,r.id AS revision ${REMINDER_SOURCE}
  JOIN beam_assignment_reminders n ON n.assignment_id=a.id
  JOIN beam_course_revisions r ON r.id=a.course_revision_id
  WHERE ${REMINDER_ELIGIBLE} AND ${CURRENT}`

function canSendNow(at: number, item: Pending) {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: item.zone, hour: '2-digit', hourCycle: 'h23' }).format(at))
  return hour >= 9 && hour < 17 && at >= reminderStartsAt(item)
}

async function deliver(env: Bindings, config: Policy, item: Pending, manual: boolean) {
  const { language } = await languagePreference(env, item.learner)
  const subject = message(language, item.kind === 'due_soon' ? 'Training due soon' : 'Training overdue')
  const due = formatLocal(item.due_at, item.zone, language)
  const body = message(language, '{course} · Due {date} ({zone}). Training is paid work time.',
    { course: item.title, date: due, zone: zoneName(item.zone, language) })
  const link = new URL(`/app/learn/${encodeURIComponent(item.assignment_id)}`, env.AUTH_ORIGIN).href
  const open = message(language, 'Open assignment')
  const local = env.AUTH_LOCAL === 'true' || env.RER_DEMO === '1'
  const externalSpendCents = local ? 0 : config.cost_cents
  // Bind an approval to the current work address without retaining it in audit input.
  const recipientDigest = await sha256Hex(new TextEncoder().encode(`${item.id}\0${item.email}`))
  return controlledExecution(env, {
    kind: 'notification', rule: ASSIGNMENT_REMINDER_RULE, event: item.id, learner: item.learner,
    authority: config.updated_by!, unit: null, manual,
    input: { assignment: item.assignment_id, revision: item.revision, kind: item.kind, dueAt: item.due_at,
      zone: item.zone, language, recipientDigest, deliveryPolicyVersion: config.version, externalSpendCents },
  }, async artifact => {
    const sender = operatorMail(env)
    const from = env.MAIL_FROM || (local ? 'Beam <training@localhost.invalid>' : undefined)
    insist(env.MAIL_PROVIDER !== 'none' && sender && from, 'mail_not_configured', 409)
    const mail = { deliveryId: artifact, from, to: [item.email], subject, text: `${body}\n\n${open}: ${link}`,
      html: h`<p>${body}</p><p><a href="${link}">${open}</a></p>`.html, headers: {} }
    const capture = local ? await themeMail(env, mail) : null
    const at = now()
    insist(canSendNow(at, item), 'assignment_reminder_work_hours', 409)
    // Claim against live assignment, recipient and policy state in a single
    // write. A completed assignment or invalidated approval loses the claim.
    const claim = await stmt(env, `UPDATE beam_assignment_reminders SET state='sending',started_at=?1
      WHERE id=?2 AND state IN ('pending','rejected')
      AND EXISTS(${PENDING} AND n.id=?2 AND m.email=?3 AND COALESCE(m.time_zone,a.timezone)=?4 AND r.id=?5)
      AND EXISTS(SELECT 1 FROM ${POLICY} p WHERE p.id=1 AND p.enabled=1 AND p.version=?6 AND ${ACTIVE_OWNER})
      AND EXISTS(SELECT 1 FROM beam_automation_executions x JOIN beam_automation_policy p ON p.id=1
        WHERE x.kind='notification' AND x.rule_id=?7 AND x.event_key=?2 AND x.artifact_id=?8
          AND x.state='running' AND x.policy_version=p.version AND p.paused=0)`,
      at, item.id, item.email, item.zone, item.revision, config.version, ASSIGNMENT_REMINDER_RULE, artifact).run()
    insist(claim.meta.changes === 1, 'assignment_reminder_changed', 409)

    let state: 'accepted' | 'development' | 'rejected' | 'uncertain' = 'uncertain'
    let receipt: string | null = null
    try {
      if (capture) {
        await createD1DevelopmentOutbox({ db: env.DB, clock: now }).put(capture as typeof mail)
        state = 'development'
      } else {
        const result = await sender.send(mail)
        state = result.status === 'accepted' ? 'accepted' : result.status === 'uncertain' ? 'uncertain' : 'rejected'
        receipt = result.providerMessageId
      }
    } catch (error) {
      // Validation fails before transport. An unclear provider outcome cannot be replayed safely.
      if (error instanceof Error && error.name === 'MailValidationError') state = 'rejected'
    }
    await stmt(env, `UPDATE beam_assignment_reminders SET state=?,provider_message_id=?
      WHERE id=? AND started_at=? AND state IN ('sending','uncertain')`, state, receipt, item.id, at).run()
    insist(state === 'accepted' || state === 'development', `mail_${state}`, 502)
    return `mail_${state}`
  })
}

export async function runAssignmentReminders(env: Bindings) {
  await queueAssignmentReminders(env)
  await stmt(env, `UPDATE beam_assignment_reminders AS n SET state='uncertain'
    WHERE n.state IN ('pending','rejected','sending') AND EXISTS(
      SELECT 1 FROM beam_automation_executions x WHERE x.kind='notification' AND x.rule_id=? AND x.event_key=n.id
        AND x.state='running' AND (CASE WHEN n.state='sending' THEN n.started_at ELSE x.updated_at END)<=?)`,
  ASSIGNMENT_REMINDER_RULE, now() - SEND_LEASE_MS).run()
  const config = await policy(env)
  if (!config?.enabled || !config.updated_by) return
  const at = now()
  const pending = await all<Pending>(env, `${PENDING} AND n.state='pending' AND NOT EXISTS(
    SELECT 1 FROM beam_automation_executions x WHERE x.kind='notification' AND x.rule_id=?2 AND x.event_key=n.id)
    ORDER BY n.kind,n.due_at,n.queued_at,n.id`, at, ASSIGNMENT_REMINDER_RULE)
  for (const item of pending.filter(row => canSendNow(at, row)).slice(0, 25)) await deliver(env, config, item, false)
}

export async function replayAssignmentReminder(env: Bindings, actor: Actor, input: Input) {
  requireHumanOwner(actor)
  const id = input.text('reminder')
  await suppressObsoleteReminders(env)
  const config = await policy(env)
  insist(config?.enabled && config.updated_by, 'assignment_reminders_disabled', 409)
  const at = now()
  const item = await one<Pending>(env, `${PENDING} AND n.id=?2 AND n.state IN ('pending','rejected')`, at, id)
  insist(item, 'assignment_reminder_unavailable', 409)
  insist(canSendNow(at, item), 'assignment_reminder_work_hours', 409)
  return { reminder: id, outcome: await deliver(env, config, item, true) }
}

export async function assignmentReminderView(env: Bindings, actor: Actor) {
  requireHumanOwner(actor)
  const reminders = await all<{ id: string; assignment_id: string; kind: string; due_at: number; queued_at: number;
    state: string; title: string; learner_name: string; zone: string; outcome: string | null; failure: string | null }>(env,
    `SELECT n.*,r.title,m.name AS learner_name,COALESCE(m.time_zone,a.timezone) AS zone,x.outcome,x.failure
    FROM beam_assignment_reminders n JOIN beam_assignments a ON a.id=n.assignment_id
    JOIN beam_members m ON m.id=a.learner_id
    JOIN beam_course_revisions r ON r.id=a.course_revision_id
    LEFT JOIN beam_automation_executions x ON x.kind='notification' AND x.rule_id=? AND x.event_key=n.id
    ORDER BY n.queued_at DESC,n.rowid DESC LIMIT 100`, ASSIGNMENT_REMINDER_RULE)
  return { policy: (await policy(env))!, reminders }
}
