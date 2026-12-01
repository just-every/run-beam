import type { Bindings } from '../auth.server'
import { operatorMail } from '../mail.server.mjs'
import { dashboardAuthority, isManager, requireOwner, type Actor } from './actor'
import { MAX_AUTOMATION_CENTS } from './automation-budget'
import { controlledExecution } from './automation-execution'
import { all, commit, insist, newId, now, one, sha256Hex, stmt } from './core'
import { activeDashboard, dashboardCsv, dashboardReport, dashboardScope } from './dashboards'
import type { Input } from './input'
import { addDays, DAY, localDate, validTimezone, zonedInstant } from './time'

export const REPORT_CRON = '*/15 * * * *'
const DOWNLOAD_LIFETIME = 7 * DAY
const HISTORY_PATH = '/app/reports/scheduled'
const downloadPath = (id: string) => `${HISTORY_PATH}/${id}.csv`

interface Schedule {
  id: string; dashboard: string; recipient: string; owner: string; weekday: number;
  time: string; timezone: string; costCents: number; nextAt: number; stoppedAt: number | null;
}
interface Run {
  id: string; schedule: string; scheduledAt: number; claimedAt: number;
  expiresAt: number; releasedAt: number | null; withheld: string | null;
}
const SCHEDULE = `s.id,s.dashboard_id AS dashboard,s.recipient_id AS recipient,s.created_by AS owner,
  s.weekday,s.local_time AS time,s.timezone,s.cost_cents AS costCents,s.next_at AS nextAt,s.stopped_at AS stoppedAt`
const RUN = `r.id,r.schedule_id AS schedule,r.scheduled_at AS scheduledAt,r.claimed_at AS claimedAt,
  r.expires_at AS expiresAt,r.released_at AS releasedAt,r.withheld`

function human(actor: Actor) { insist(!actor.agent && !actor.viewAs, 'human_session_required', 403) }

function weeklySlot({ weekday, time, timezone }: Pick<Schedule, 'weekday' | 'time' | 'timezone'>, at: number, next: boolean) {
  const today = localDate(at, timezone)
  const day = new Date(today).getUTCDay()
  const date = addDays(today, next ? (weekday - day + 7) % 7 : -(day - weekday + 7) % 7)
  function instant(date: string) {
    const candidate = zonedInstant(date, time, timezone)
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(candidate)
    // If the chosen minute is skipped by a spring-forward gap, keep the slot on the later side of the gap.
    const expectedWallTime = Date.parse(`${date}T${time}:00Z`)
    const actualWallTime = Date.parse(`${localDate(candidate, timezone)}T${clock}:00Z`)
    return candidate + Math.max(0, expectedWallTime - actualWallTime)
  }
  const slot = instant(date)
  if (next && slot <= at) return instant(addDays(date, 7))
  if (!next && slot > at) return instant(addDays(date, -7))
  return slot
}

async function liveRecipient(env: Bindings, id: string) {
  const member = await one<{ email: string | null }>(env, `SELECT email FROM beam_members WHERE id=?
    AND employment='active' AND erasure_pending=0 AND erased_at IS NULL`, id)
  const actor = member && await dashboardAuthority(env, id)
  return actor && !actor.owner && isManager(actor) ? { actor, address: member.email } : null
}

async function reportAccess(env: Bindings, dashboardId: string, recipientId: string) {
  const [dashboard, recipient] = await Promise.all([activeDashboard(env, dashboardId), liveRecipient(env, recipientId)])
  if (!dashboard || !recipient) return null
  const people = await dashboardScope(env, recipient.actor, dashboard)
  return people ? { dashboard, people, ...recipient } : null
}

export async function createReportSchedule(env: Bindings, actor: Actor, input: Input) {
  human(actor)
  requireOwner(actor)
  const dashboard = input.text('dashboard'), recipient = input.text('recipient')
  const weekday = input.integer('weekday', { max: 6 })!, time = input.text('time'), timezone = input.text('timezone')
  insist(validTimezone(timezone), 'invalid_timezone')
  const costCents = input.integer('costCents', { max: MAX_AUTOMATION_CENTS, optional: true }) ?? 0
  const id = newId(), nextAt = weeklySlot({ weekday, time, timezone }, now(), true)
  insist(await reportAccess(env, dashboard, recipient), 'scheduled_report_scope_unavailable', 403)
  await commit(env, [stmt(env, `INSERT INTO beam_report_schedules
    (id,dashboard_id,recipient_id,created_by,weekday,local_time,timezone,cost_cents,next_at) VALUES(?,?,?,?,?,?,?,?,?)`,
    id, dashboard, recipient, actor.id, weekday, time, timezone, costCents, nextAt)],
  { actor, action: 'report.schedule', subject: id, detail: { dashboard, recipient, weekday, time, timezone, costCents, nextAt } })
  return { id, nextAt }
}

export async function stopReportSchedule(env: Bindings, actor: Actor, input: Input) {
  human(actor)
  requireOwner(actor)
  const id = input.text('schedule'), stoppedAt = now()
  insist(await one(env, 'SELECT 1 FROM beam_report_schedules WHERE id=?', id), 'report_schedule_not_found', 404)
  await commit(env, [stmt(env, 'UPDATE beam_report_schedules SET stopped_at=? WHERE id=? AND stopped_at IS NULL', stoppedAt, id)],
    { actor, action: 'report.schedule-stop', subject: id })
  return { id }
}

async function withhold(env: Bindings, run: Run, schedule: Schedule, reason: string) {
  await commit(env, [stmt(env, 'UPDATE beam_report_runs SET withheld=? WHERE id=? AND withheld IS NULL', reason, run.id)],
    { actor: schedule.owner, action: 'report.withheld', subject: run.id, detail: { schedule: schedule.id, reason } })
  return reason
}

async function deliver(env: Bindings, run: Run, schedule: Schedule, manual: boolean) {
  const owner = await dashboardAuthority(env, schedule.owner)
  if (!owner?.owner) return withhold(env, run, schedule, 'owner_access_changed')
  const access = await reportAccess(env, schedule.dashboard, schedule.recipient)
  if (!access) return withhold(env, run, schedule, 'report_access_changed')
  const provider = env.MAIL_PROVIDER, from = env.MAIL_FROM
  const sender = from && provider !== 'none'
    && (env.MAIL_API_KEY || env.AUTH_LOCAL === 'true' || env.RER_DEMO === '1') ? operatorMail(env) : undefined
  const address = sender ? access.address : null
  const addressDigest = address ? await sha256Hex(new TextEncoder().encode(address)) : null
  return controlledExecution(env, {
    kind: 'report', rule: schedule.id, event: run.id, learner: schedule.recipient, authority: schedule.owner, unit: null, manual,
    input: { dashboard: schedule.dashboard, scheduledAt: run.scheduledAt,
      addressDigest, provider: address ? provider : null, externalSpendCents: address ? schedule.costCents : 0 },
    authorized: async () => (await dashboardAuthority(env, schedule.owner))?.owner === true,
  }, async artifact => {
    const live = await reportAccess(env, schedule.dashboard, schedule.recipient)
    if (!live) return withhold(env, run, schedule, 'report_access_changed')
    insist(!sender || live.address === access.address, 'report_recipient_address_changed', 409)
    const released = await stmt(env, `UPDATE beam_report_runs SET released_at=COALESCE(released_at,?1)
      WHERE id=?2 AND expires_at>?1 AND withheld IS NULL
      AND EXISTS(SELECT 1 FROM beam_report_schedules s JOIN beam_dashboards d ON d.id=s.dashboard_id
        WHERE s.id=beam_report_runs.schedule_id AND s.stopped_at IS NULL AND d.revoked_at IS NULL)
      AND EXISTS(SELECT 1 FROM beam_automation_executions x JOIN beam_automation_policy p ON p.id=1
        WHERE x.kind='report' AND x.rule_id=?3 AND x.event_key=?2 AND x.state='running' AND x.policy_version=p.version AND p.paused=0)`,
      now(), run.id, schedule.id).run()
    insist(released.meta.changes === 1, 'report_schedule_or_policy_changed', 409)
    if (!sender || !from) return 'mail_not_configured'
    if (!address) return 'mail_no_address'
    const link = new URL(downloadPath(run.id), env.AUTH_ORIGIN).href
    const subject = 'Your weekly Beam report is ready'
    const text = `Open your weekly dashboard CSV in Beam: ${link}\nSign in with your work account. The download expires ${new Date(run.expiresAt).toISOString()}.`
    let status: string
    try {
      const result = await sender.send({ deliveryId: artifact, from, to: [address], subject, text,
        html: `<p>Your weekly Beam report is ready.</p><p><a href="${link}">Download the dashboard CSV in Beam</a></p><p>Sign in with your work account. The download expires ${new Date(run.expiresAt).toISOString()}.</p>`, headers: {} })
      status = result.status
    } catch { return 'mail_outcome_unknown' }
    if (status === 'accepted' || status === 'development') return `mail_${status}`
    insist(status !== 'rejected', 'report_mail_rejected', 502)
    insist(status !== 'rate_limited', 'report_mail_rate_limited', 502)
    return 'mail_outcome_unknown'
  })
}

export async function runScheduledReports(env: Bindings, tick: number) {
  const due = await all<Schedule>(env, `SELECT ${SCHEDULE} FROM beam_report_schedules s
    WHERE s.stopped_at IS NULL AND s.next_at<=? ORDER BY s.next_at LIMIT 50`, tick)
  for (const schedule of due) {
    const scheduledAt = Math.max(schedule.nextAt, weeklySlot(schedule, tick, false))
    const nextAt = weeklySlot(schedule, tick, true)
    const run = { id: newId(), schedule: schedule.id, scheduledAt, claimedAt: now(), expiresAt: scheduledAt + DOWNLOAD_LIFETIME, releasedAt: null, withheld: null }
    const [claimed] = await env.DB.batch([
      stmt(env, `INSERT OR IGNORE INTO beam_report_runs(id,schedule_id,scheduled_at,claimed_at,expires_at)
        SELECT ?,id,?,?,? FROM beam_report_schedules WHERE id=? AND stopped_at IS NULL AND next_at=?`,
        run.id, scheduledAt, run.claimedAt, run.expiresAt, schedule.id, schedule.nextAt),
      stmt(env, 'UPDATE beam_report_schedules SET next_at=? WHERE id=? AND changes()=1', nextAt, schedule.id),
    ])
    if (claimed.meta.changes === 1) {
      if (run.expiresAt <= now()) await withhold(env, run, schedule, 'report_run_expired')
      else await deliver(env, run, schedule, false)
    }
  }
}

export async function replayReportRun(env: Bindings, actor: Actor, input: Input) {
  human(actor)
  requireOwner(actor)
  const id = input.text('run')
  const run = await one<Run>(env, `SELECT ${RUN} FROM beam_report_runs r WHERE r.id=?`, id)
  insist(run, 'report_run_not_found', 404)
  const schedule = await one<Schedule>(env, `SELECT ${SCHEDULE} FROM beam_report_schedules s WHERE s.id=?`, run.schedule)
  insist(schedule && schedule.stoppedAt === null && !run.withheld && run.expiresAt > now(), 'report_run_closed', 409)
  const execution = await one(env, "SELECT state FROM beam_automation_executions WHERE kind='report' AND rule_id=? AND event_key=?", schedule.id, id)
  insist(execution && ['blocked', 'failed'].includes(execution.state), 'report_run_closed', 409)
  return { id, outcome: await deliver(env, run, schedule, true) }
}

interface HistoryRun extends Run {
  dashboard: string; dashboardName: string; recipient: string; recipientName: string; timezone: string;
  stoppedAt: number | null; revokedAt: number | null; state: string | null; outcome: string | null; failure: string | null;
}

export async function scheduledReportHistory(env: Bindings, actor: Actor) {
  human(actor)
  insist(isManager(actor), 'forbidden', 403)
  const history = await all<HistoryRun>(env, `SELECT ${RUN},s.dashboard_id AS dashboard,d.name AS dashboardName,
    s.recipient_id AS recipient,m.name AS recipientName,s.timezone,s.stopped_at AS stoppedAt,d.revoked_at AS revokedAt,
    x.state,x.outcome,x.failure FROM beam_report_runs r JOIN beam_report_schedules s ON s.id=r.schedule_id
    JOIN beam_dashboards d ON d.id=s.dashboard_id JOIN beam_members m ON m.id=s.recipient_id
    LEFT JOIN beam_automation_executions x ON x.kind='report' AND x.rule_id=s.id AND x.event_key=r.id
    WHERE ?=1 OR (s.recipient_id=? AND r.released_at IS NOT NULL AND r.withheld IS NULL AND r.expires_at>?
      AND s.stopped_at IS NULL AND d.revoked_at IS NULL) ORDER BY r.scheduled_at DESC,r.id LIMIT 200`, Number(actor.owner), actor.id, now())
  const runs = []
  const scoped = new Map<string, boolean>()
  for (const run of history) {
    if (!actor.owner) {
      if (!scoped.has(run.dashboard)) scoped.set(run.dashboard, !!await reportAccess(env, run.dashboard, actor.id))
      if (!scoped.get(run.dashboard)) continue
    }
    runs.push({ ...run, download: actor.owner ? null : downloadPath(run.id),
      replayable: actor.owner && !run.withheld && run.stoppedAt === null && run.revokedAt === null
        && run.expiresAt > now() && (run.state === 'blocked' || run.state === 'failed') })
  }
  const schedules = actor.owner ? await all<Schedule & { dashboardName: string; recipientName: string; revokedAt: number | null }>(env,
    `SELECT ${SCHEDULE},d.name AS dashboardName,m.name AS recipientName,d.revoked_at AS revokedAt
      FROM beam_report_schedules s JOIN beam_dashboards d ON d.id=s.dashboard_id JOIN beam_members m ON m.id=s.recipient_id
      ORDER BY s.stopped_at IS NOT NULL,s.next_at,s.id`) : []
  return { schedules, runs }
}

export async function scheduledReportCsv(env: Bindings, actor: Actor, id: string) {
  human(actor)
  const run = await one<{ dashboard: string }>(env, `SELECT s.dashboard_id AS dashboard FROM beam_report_runs r
    JOIN beam_report_schedules s ON s.id=r.schedule_id WHERE r.id=? AND s.recipient_id=?
    AND r.released_at IS NOT NULL AND r.withheld IS NULL AND r.expires_at>? AND s.stopped_at IS NULL`, id, actor.id, now())
  insist(run, 'report_run_not_found', 404)
  const access = await reportAccess(env, run.dashboard, actor.id)
  insist(access, 'scheduled_report_scope_unavailable', 403)
  return dashboardCsv(await dashboardReport(env, access.actor, access.dashboard, access.people))
}
