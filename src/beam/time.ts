// Explicit time zones: due dates are wall-clock times in a named IANA zone.
import { insist } from './core'

export function validTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0)
    return zone.length <= 64 && /^[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)*$/.test(zone)
  } catch {
    return false
  }
}

function zoneOffset(instant: number, zone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(instant).map(part => [part.type, part.value]))
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second))
  return wall - Math.floor(instant / 1000) * 1000
}

function wallTime(date: string, time: string, zone: string) {
  insist(/^\d{4}-\d{2}-\d{2}$/.test(date), 'invalid_due_date')
  insist(/^([01]\d|2[0-3]):[0-5]\d$/.test(time), 'invalid_due_time')
  insist(validTimezone(zone), 'invalid_timezone')
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  const check = new Date(wall)
  insist(check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day, 'invalid_due_date')
  return wall
}

/** The UTC instant of a local date and time for an assignment due date. */
export function zonedInstant(date: string, time: string, zone: string, { requireExistingTime = false } = {}): number {
  const wall = wallTime(date, time, zone)
  let instant = wall - zoneOffset(wall, zone)
  instant = wall - zoneOffset(instant, zone)
  insist(!requireExistingTime || instant + zoneOffset(instant, zone) === wall, 'nonexistent_local_time')
  return instant
}

/** Use the later instant for a repeated time and move a skipped time forward by the gap. */
export function scheduledInstant(date: string, time: string, zone: string): number {
  const wall = wallTime(date, time, zone)
  const before = wall - zoneOffset(wall - DAY, zone)
  const after = wall - zoneOffset(wall + DAY, zone)
  const later = Math.max(before, after), earlier = Math.min(before, after)
  if (later === earlier || later + zoneOffset(later, zone) === wall) return later
  if (earlier + zoneOffset(earlier, zone) === wall) return earlier
  // A skipped time has no exact match. The later instant moves it forward.
  return later
}

// The IANA zones of the United States, whose people write dates month first.
const US_ZONES = /^(America\/(New_York|Detroit|Chicago|Denver|Boise|Phoenix|Los_Angeles|Anchorage|Juneau|Sitka|Metlakatla|Yakutat|Nome|Adak|Menominee|Indiana\/\w+|Kentucky\/\w+|North_Dakota\/\w+|Puerto_Rico)|Pacific\/Honolulu|US\/\w+)$/
export const usZone = (zone: string) => US_ZONES.test(zone)

export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10)
}

/** Calendar months, clamping anniversaries to the last day of the destination month. */
export function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number)
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate()
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, last))).toISOString().slice(0, 10)
}

export function localDate(instant: number, zone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant)
}

// One time style everywhere people read a time: "9:12 a.m.".
const meridiem = (text: string) => text.replace(/[\s\u202f]?([AP])M\b/g, (_match, half: string) => ` ${half.toLowerCase()}.m.`)

/** Wall-clock date and time in the zone, without naming it: "Oct 16, 2026, 5:00 p.m.". */
export function formatLocal(instant: number, zone: string, locale = 'en-US'): string {
  return meridiem(new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' }).format(instant))
}

/** A clock time in the zone: "6:05 a.m.". */
export function formatClock(instant: number, zone: string, locale = 'en-US'): string {
  return meridiem(new Intl.DateTimeFormat(locale, { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(instant))
}

/** A date with its weekday, as the manager's queues show it: "Fri Oct 16, 2026". */
export function formatWeekday(instant: number, zone: string, locale = 'en-US'): string {
  return new Intl.DateTimeFormat(locale, { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(instant).replace(/,(?= [A-Z])/, '')
}

/** A zone as people say it: "America/Los_Angeles" is "Los Angeles time". */
export const zoneName = (zone: string, locale = 'en-US') => {
  const city = zone.split('/').pop()!.replace(/_/g, ' ')
  return locale.startsWith('es') ? `hora de ${city}` : `${city} time`
}

/** Wall-clock date and time in the zone; the zone is named only when it differs from the business's own. */
export function formatInstant(instant: number, zone: string, home = zone, locale = 'en-US'): string {
  return zone === home ? formatLocal(instant, zone, locale) : `${formatLocal(instant, zone, locale)} (${zoneName(zone, locale)})`
}

export function formatDate(instant: number, zone: string, locale = 'en-US'): string {
  return new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: 'medium' }).format(instant)
}

export const DAY = 86_400_000

/** Whole calendar days from one instant's date to another's, on the zone's calendar (negative when `to` is earlier). */
export const calendarDays = (from: number, to: number, zone: string) => Math.round((Date.parse(localDate(to, zone)) - Date.parse(localDate(from, zone))) / DAY)

/** A calendar date (YYYY-MM-DD, no time zone) as people read it: "Mar 24, 2025". */
export function formatDay(date: string, locale = 'en-US'): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Intl.DateTimeFormat(locale, { timeZone: 'UTC', dateStyle: 'medium' }).format(Date.parse(`${date}T00:00:00Z`)) : date
}
