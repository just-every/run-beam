import type { Bindings } from '../../auth.server'
import type { Actor } from '../actor'
import { all, now } from '../core'
import { listDashboards } from '../dashboards'
import { requireBusiness } from '../people'
import { scheduledReportCsv, scheduledReportHistory } from '../scheduled-reports'
import { formatInstant } from '../time'
import { card, field, form, h, hidden, page, select, type Html } from './html'

const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const path = '/app/reports/scheduled'
const withholdingReasons: Record<string, string> = {
  owner_access_changed: 'The scheduling owner’s access changed.',
  report_access_changed: 'The manager or dashboard no longer has the required report access.',
  report_run_expired: 'The scheduled run expired before it could be processed.',
}
const mailOutcomes: Record<string, string> = {
  mail_accepted: 'Email accepted by the provider',
  mail_development: 'Email recorded in development',
  mail_not_configured: 'Email is off or unconfigured',
  mail_no_address: 'Manager has no work email',
  mail_outcome_unknown: 'Email outcome unknown. Check the provider before taking further action.',
}

export async function scheduledReportsPage(env: Bindings, actor: Actor, url: URL) {
  const { schedules, runs } = await scheduledReportHistory(env, actor)
  const at = now()
  let settings: Html | '' = ''
  if (actor.owner) {
    const [dashboards, managers, { timezone }] = await Promise.all([
      listDashboards(env, actor),
      all<{ id: string; name: string; email: string | null }>(env, `SELECT m.id,m.name,m.email FROM beam_members m
        JOIN oa_operators o ON o.id=m.operator_id WHERE o.status='active' AND o.role<>'owner'
        AND m.employment='active' AND m.erasure_pending=0 AND m.erased_at IS NULL
        AND (EXISTS(SELECT 1 FROM beam_member_roles r WHERE r.member_id=m.id AND r.role='manager')
          OR EXISTS(SELECT 1 FROM beam_team_managers g WHERE g.member_id=m.id AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>?)))
        ORDER BY m.name,m.id`, at),
      requireBusiness(env),
    ])
    const choices = dashboards.filter(dashboard => dashboard.available).map(dashboard => ({ value: dashboard.id, label: dashboard.name }))
    settings = card('Schedule a weekly report', choices.length && managers.length ? h`
<p>The named manager receives a signed-in download of the dashboard’s live fields for seven days from the scheduled time. Beam also sends the link when email is configured. The scheduler checks every 15 minutes.</p>
${form('report.schedule', path, [select('Saved dashboard', 'dashboard', choices, '', { blank: 'Choose a dashboard' }),
  select('Named manager', 'recipient', managers.map(manager => ({ value: manager.id, label: manager.email ? `${manager.name} (${manager.email})` : manager.name })), '', { blank: 'Choose a manager' }),
  select('Day of the week', 'weekday', days.map((label, day) => ({ value: String(day), label })), '1'),
  field('Local time', 'time', { type: 'time', value: '09:00' }),
  field('Time zone', 'timezone', { value: timezone, hint: 'Use an IANA time zone, such as America/Chicago.' }),
  field('Estimated email cost (USD cents)', 'costCents', { type: 'number', value: 0, hint: 'Use 0 when the provider charges no additional fee for this email.' })], 'Schedule report')}` : h`<p><a href="/app/dashboards">Save a dashboard</a> and give a manager report access to its scope before scheduling.</p>`)
  }
  const body = h`<h1>Scheduled reports</h1><p><a href="/app/reports">Training report</a>${actor.owner ? h` · <a href="/app/dashboards">Saved dashboards</a> · <a href="/app/automation#automation-policy">Automation policy</a>` : ''}</p>
${actor.owner ? h`${settings}${card('Weekly schedules', schedules.length ? h`${schedules.map(schedule => h`<article><h3>${schedule.dashboardName}</h3>
<p>${schedule.recipientName} · ${days[schedule.weekday]} at ${schedule.time} · ${schedule.timezone}</p>
<p>${schedule.stoppedAt !== null ? 'Stopped' : schedule.revokedAt !== null ? 'Dashboard revoked' : `Next scheduled for ${formatInstant(schedule.nextAt, schedule.timezone)}`}</p>
${schedule.stoppedAt === null ? form('report.schedule-stop', path, hidden('schedule', schedule.id), 'Stop schedule', { secondary: true }) : ''}</article>`)}` : h`<p>No weekly reports are scheduled.</p>`)}` : ''}
${card(actor.owner ? 'Recent runs' : 'Available downloads', runs.length ? h`${runs.map(run => {
    const closed = run.stoppedAt !== null || run.revokedAt !== null || run.expiresAt <= at
    const downloadStatus = run.withheld ? `Withheld. ${withholdingReasons[run.withheld] ?? ''}`
      : run.releasedAt !== null ? closed ? 'Download closed' : 'Available in Beam'
      : run.state === 'blocked' ? 'Held by automation policy'
      : run.state === 'failed' ? 'Release failed'
      : at - run.claimedAt < 60_000 ? 'Preparing download' : 'Run outcome unknown'
    const emailStatus = mailOutcomes[run.outcome ?? '']
      ?? (run.failure?.startsWith('report_mail_rejected:') ? 'Email rejected by the provider'
      : run.failure?.startsWith('report_mail_rate_limited:') ? 'Email rate limited by the provider'
      : run.state === 'running' && run.releasedAt !== null ? at - run.releasedAt < 60_000 ? 'Sending email' : mailOutcomes.mail_outcome_unknown
      : '')
    return h`<article><h3>${run.dashboardName}</h3><p>${formatInstant(run.scheduledAt, run.timezone)} (${run.timezone})${actor.owner ? ` · ${run.recipientName}` : ''}</p>
<p>${downloadStatus}${emailStatus ? ` · ${emailStatus}` : ''}</p>
${actor.owner && run.failure ? h`<p>${run.failure}</p>` : ''}
${run.download ? h`<p><a href="${run.download}" download>Download dashboard CSV</a> · Expires ${formatInstant(run.expiresAt, run.timezone)} (${run.timezone})</p>` : ''}
${run.replayable ? form('report.run-replay', path, hidden('run', run.id), 'Replay run', { secondary: true }) : ''}</article>`
  })}` : h`<p>${actor.owner ? 'No scheduled reports have run yet.' : 'You have no scheduled reports available to download.'}</p>`)}
`
  return page('Scheduled reports', actor, body, { current: '/app/reports', url })
}

export async function scheduledReportCsvResponse(env: Bindings, actor: Actor, id: string) {
  return new Response(await scheduledReportCsv(env, actor, id), { headers: {
    'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="beam-weekly-dashboard.csv"',
    'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
  } })
}
