import type { PortalSessions } from '../portal-sessions'
import { formatLocal } from '../time'
import { card, field, h, hidden, rows, select } from './html'

function sessionDetails(session: { startsAt: number; timezone: string; location: string; minutes: number }) {
  return h`<span>${formatLocal(session.startsAt, session.timezone)} (${session.timezone}) · ${session.minutes} minutes</span><br><span>${session.location}</span>`
}

export function portalSessionsFragment(base: string, data: PortalSessions) {
  const path = `${base}/sessions`
  if (data.view === 'learner') {
    const learning = `/portal/${base.split('/').at(-1)}`, query = `?enrollment=${data.enrollment}`
    return h`<p><a href="${learning}/learning${query}">Back to enrolled lessons</a> · <a href="${learning}/completion${query}">Review course completion</a></p>
      ${card('Classroom sessions', data.sessions.length ? rows(data.sessions.map(session => ({
        title: session.title,
        meta: h`${sessionDetails(session)}${session.requiredPercent !== null ? h`<br><span>Attendance required: ${session.requiredPercent}%</span>` : ''}
          ${session.registration ? h`<br><span>${session.attendanceMinutes === null ? 'Registered' : `${session.attendanceMinutes} of ${session.minutes} minutes attended`}</span>` : ''}`,
        aside: session.registration ? '' : h`<form method="post" action="${path}">${hidden('operation', 'register')}${hidden('enrollment', data.enrollment)}${hidden('session', session.id)}<button type="submit">Register</button></form>`,
      }))) : h`<p>No classroom sessions are available for this revision.</p>`)}`
  }
  if (data.view === 'roster') {
    const { session } = data
    return h`<p><a href="${path}">All classroom sessions</a> · <a href="${base}/report">Progress report</a></p>
      ${card(session.title, h`<p>${session.courseTitle} · Revision ${session.revisionNumber}</p><p>${sessionDetails(session)}</p>
        ${session.requiredPercent === null ? '' : h`<p>Attendance required: ${session.requiredPercent}%</p>`}`)}
      ${card('Session roster', h`
        ${data.owner && data.at < session.startsAt + session.minutes * 60_000 ? h`<p>Record attendance after the session ends.</p>` : ''}
        ${data.roster.length ? rows(data.roster.map(row => ({
          title: row.learner,
          meta: h`<p>${row.attendanceMinutes === null ? 'Attendance pending' : `${row.attendanceMinutes} of ${session.minutes} minutes attended`}</p>
            ${data.owner && data.at >= session.startsAt + session.minutes * 60_000 ? h`<form method="post" action="${path}">
              ${hidden('operation', 'attendance')}${hidden('session', session.id)}${hidden('registration', row.registration)}${hidden('version', row.version ?? 0)}
              <label>Minutes attended<input name="minutes" type="number" min="0" max="${session.minutes}" value="${row.attendanceMinutes ?? ''}" required></label>
              ${row.version ? field('Reason for correction', 'reason') : ''}
              <button type="submit">${row.version ? 'Correct attendance' : 'Record attendance'}</button>
            </form>` : ''}`,
        }))) : h`<p>No current consenting registrations.</p>`}`)}`
  }
  return h`<p><a href="${base}/catalog">Shared catalog</a> · <a href="${base}/report">Progress report</a></p>
    ${card('Classroom sessions', data.sessions.length ? rows(data.sessions.map(session => ({
      title: session.title,
      meta: h`<span>${session.courseTitle} · Revision ${session.revisionNumber}</span><br>${sessionDetails(session)}`,
      aside: h`<a href="${path}?session=${session.id}" aria-label="Open roster for ${session.title}">Open roster</a>`,
    }))) : h`<p>No classroom sessions are scheduled.</p>`)}
    ${data.owner ? card('Schedule a classroom session', data.revisions.length ? h`<form method="post" action="${path}">
      ${hidden('operation', 'schedule')}
      ${select('Shared course revision', 'revision', data.revisions.map(revision => ({ value: revision.id, label: `${revision.title} · Revision ${revision.number}` })))}
      ${field('Session title', 'title')}${field('Location', 'location')}
      ${field('Date', 'date', { type: 'date' })}${field('Start time', 'time', { type: 'time' })}
      ${field('Time zone (IANA)', 'timezone', { value: data.timezone })}
      <label>Scheduled minutes<input type="number" name="minutes" min="15" max="720" value="60" required></label>
      <button type="submit">Schedule session</button>
    </form>` : h`<p>Share an approved course revision with this portal to schedule a session.</p>`) : ''}`
}
