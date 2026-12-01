// NOTICE-001: the scheduler captures a deadline, never a recipient address.
import type { Bindings } from '../auth.server'
import { all, newId, now, stmt } from './core'
import { EXCEPTED } from './exceptions'
import { addDays, DAY, localDate, zonedInstant } from './time'

export const ASSIGNMENT_REMINDER_CRON = '*/15 * * * *'

const ELIGIBLE = `a.status='open' AND m.employment='active' AND o.status='active'
  AND m.email IS NOT NULL AND NOT ${EXCEPTED('a.id', '?1')}`
const SOURCE = `FROM beam_assignments a JOIN beam_members m ON m.id=a.learner_id
  JOIN oa_operators o ON o.id=m.operator_id`
const KIND = `CASE WHEN a.due_at>?1 THEN 'due_soon' ELSE 'overdue' END`

interface Candidate {
  id: string
  kind: 'due_soon' | 'overdue'
  zone: string
  due_at: number
}

export async function queueAssignmentReminders(env: Bindings) {
  const at = now()
  await stmt(env, `UPDATE beam_assignment_reminders AS n SET state='suppressed'
    WHERE n.state='pending' AND (n.kind='due_soon' AND n.due_at<=? OR NOT EXISTS(
      SELECT 1 ${SOURCE} WHERE a.id=n.assignment_id AND a.status='open' AND a.due_at=n.due_at
      AND o.status='active' AND m.employment<>'terminated' AND m.email IS NOT NULL))`, at).run()

  const candidates = await all<Candidate>(env, `SELECT a.id,a.due_at,COALESCE(m.time_zone,a.timezone) AS zone,${KIND} AS kind
    ${SOURCE} WHERE ${ELIGIBLE} AND a.due_at<=?2 AND NOT EXISTS(
      SELECT 1 FROM beam_assignment_reminders n WHERE n.assignment_id=a.id AND n.due_at=a.due_at AND n.kind=(${KIND}))`, at, at + 4 * DAY)

  const inserts = []
  for (const row of candidates) {
    const day = addDays(localDate(row.due_at, row.zone), row.kind === 'due_soon' ? -3 : 1)
    if (at < zonedInstant(day, '09:00', row.zone)) continue
    inserts.push(stmt(env, `INSERT OR IGNORE INTO beam_assignment_reminders (id,assignment_id,kind,due_at,queued_at)
      SELECT ?2,a.id,?3,a.due_at,?1 ${SOURCE}
      WHERE ${ELIGIBLE} AND a.id=?4 AND a.due_at=?5 AND COALESCE(m.time_zone,a.timezone)=?6`,
    at, newId(), row.kind, row.id, row.due_at, row.zone))
  }
  for (let i = 0; i < inserts.length; i += 40) await env.DB.batch(inserts.slice(i, i + 40))
}
