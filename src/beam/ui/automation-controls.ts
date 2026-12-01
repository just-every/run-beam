// Owner controls use the existing Automation page's cards and forms.
import type { Bindings } from '../../auth.server'
import type { Actor } from '../actor'
import { assignmentReminderView } from '../assignment-reminder-mail'
import { ASSIGNMENT_REMINDER_RULE } from '../assignment-reminders'
import { automationControlView } from '../automation-policy'
import { usdCents } from '../automation-budget'
import { all } from '../core'
import { card, checks, field, form, h, hidden, rows, select, when } from './html'

const REMINDER_STATE: Record<string, string> = {
  pending: 'Queued', sending: 'Sending', accepted: 'Accepted by provider', development: 'Captured in development outbox',
  rejected: 'Send rejected', uncertain: 'Provider outcome unknown', suppressed: 'Suppressed',
}

export async function automationControlsCard(env: Bindings, actor: Actor, zone: string) {
  if (!actor.owner) return ''
  const view = await automationControlView(env, actor), p = view.policy
  const { policy, reminders } = await assignmentReminderView(env, actor)
  const rules = await all(env, "SELECT 'follow_on' AS kind,id,name FROM beam_automation_rules UNION ALL SELECT 'audience',id,name FROM beam_audiences UNION ALL SELECT 'notification',id,name FROM beam_notification_rules UNION ALL SELECT 'renewal',r.id,c.title || ' renewal' FROM beam_renewal_rules r JOIN beam_courses c ON c.id=r.course_id ORDER BY name")
  rules.push({ kind: 'notification', id: ASSIGNMENT_REMINDER_RULE, name: 'Assignment reminders' })
  return h`${card('Assignment reminders', h`<p>Due-soon reminders start three calendar days before the deadline. Overdue reminders start the next calendar day. Beam sends between 9 a.m. and 5 p.m. in the learner’s time zone and respects the automation policy below.</p>
${form('assignment-reminders.policy', '/app/automation', [hidden('version', policy.version), checks('Reminder email', 'enabled', [{ value: 'on', label: 'Enable due-soon and overdue email' }], policy.enabled ? ['on'] : []), field('Estimated cost per email (USD cents)', 'costCents', { type: 'number', value: policy.cost_cents })], 'Save reminder settings')}
${rows(reminders.map(reminder => ({
    title: `${reminder.learner_name} · ${reminder.title} · ${reminder.kind === 'due_soon' ? 'Due soon' : 'Overdue'}`,
    meta: h`${REMINDER_STATE[reminder.state]} · Deadline ${when(reminder.due_at, reminder.zone)}
${reminder.state === 'uncertain' ? h`<p>Check the provider’s records for this message before contacting the learner.</p>` : ''}
${['pending', 'rejected'].includes(reminder.state) && reminder.failure ? h`<p>${reminder.failure}</p>` : ''}
${policy.enabled && ['pending', 'rejected'].includes(reminder.state) ? form('assignment-reminders.replay', '/app/automation', [hidden('reminder', reminder.id)], 'Replay reminder', { secondary: true }) : ''}`,
  })))}`, { id: 'assignment-reminders' })}
${card('Automation policy', h`<p>Policy version ${p.version}. Each reserved attempt counts as one action. Paid provider work also reserves its configured USD estimate before the call. Quiet hours use ${zone}, start inclusive and end exclusive; equal hours disable them. Held work waits for explicit replay or synchronization.</p>
<p class="muted">Estimated provider cost reserved for ${view.budget.day} (${view.budget.timezone}): ${usdCents(view.budget.estimatedReservedCents)} of ${usdCents(p.dailySpendLimitCents)}; ${usdCents(view.budget.estimatedRemainingCents)} remaining. Rejected and unknown attempts stay reserved. These estimates are not provider invoices. Zero-cost internal work can continue when the USD budget is exhausted.</p>
${form('automation.policy', '/app/automation', [hidden('version', p.version), checks('Kill switch', 'paused', [{ value: 'on', label: 'Pause all automation' }], p.paused ? ['on'] : []), field('Quiet hours start (0–23)', 'quietStart', { type: 'number', value: p.quietStart }), field('Quiet hours end (0–23)', 'quietEnd', { type: 'number', value: p.quietEnd }), field('Maximum actions per employer day (0 blocks all)', 'dailyLimit', { type: 'number', value: p.dailyLimit }), field('Daily estimated provider budget (USD cents)', 'dailySpendLimitCents', { type: 'number', value: p.dailySpendLimitCents, hint: 'Zero blocks calls with a positive estimated cost. One USD is 100 cents.' })], 'Save automation policy')}`, { id: 'automation-policy' })}
${rules.length ? card('Rule approval', h`<p>Changing a mode creates a policy version and invalidates earlier event approvals. Rule team and unit scopes still apply.</p>${rules.map(rule => form('automation.policy', '/app/automation', [hidden('version', p.version), hidden('kind', rule.kind), hidden('rule', rule.id), select(rule.name, 'mode', [{ value: 'automatic', label: 'Run automatically' }, { value: 'approval', label: 'Owner approval for each event' }], view.controls.find(control => control.kind === rule.kind && control.rule === rule.id)?.mode ?? 'automatic')], 'Save rule mode', { secondary: true }))}`) : ''}
${view.executions.length ? card('Execution history', rows(view.executions.map(execution => ({ title: `${execution.learnerName} · ${execution.outcome.replaceAll('_', ' ')}`, meta: h`${execution.kind} · event ${execution.event_key} · policy ${execution.policy_version} · ${when(execution.updated_at, zone)}${execution.failure ? h`<p>${execution.failure}</p>` : ''}<details><summary>Input and attempts</summary><p>${JSON.stringify(execution.input)}</p>${rows(view.attempts.filter(attempt => attempt.execution_id === execution.id).map(attempt => ({ title: `${attempt.outcome.replaceAll('_', ' ')} · policy ${attempt.policy_version}`, meta: `${when(attempt.at, zone)} · ${attempt.charged ? 'reserved estimate' : 'unreserved estimate'} ${usdCents(attempt.external_spend_cents)}` })))}</details>${execution.state === 'blocked' ? form('automation.approve', '/app/automation', [hidden('execution', execution.id), hidden('version', p.version)], 'Approve current policy', { secondary: true }) : ''}` })))) : ''}`
}
