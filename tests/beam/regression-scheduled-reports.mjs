import assert from 'node:assert/strict'
import { fixture } from './regression-fixture.mjs'

// REPORT-004 through the emitted Worker's form, scheduled handler, Reports and CSV doors.
export async function scheduledReportsCheck() {
  const instant = value => Date.parse(value)
  const f = await fixture({ clock: instant('2030-03-03T16:50:00Z') })
  const { h, api, cookies, ids } = f
  try {
    const course = await f.course('Weekly safety training')
    const otherCourse = await f.course('Outside report scope')
    await api('owner', 'assignment.create', { course: course.id, learners: [ids.learner], dueDate: '2030-04-01', timezone: 'UTC' })
    await api('owner', 'assignment.create', { course: otherCourse.id, learners: [ids.other], dueDate: '2030-04-01', timezone: 'UTC' })
    const dashboard = (await api('owner', 'dashboard.create', { name: 'Floor report', team: ids.team, status: 'all', fields: ['course', 'status'] })).id
    const zone = 'America/Los_Angeles'
    const form = { dashboard, recipient: ids.manager, weekday: 1, time: '09:00', timezone: zone, costCents: 0 }
    const history = (role = 'owner') => api(role, 'scheduled-reports')
    const reports = '/app/reports/scheduled'
    const page = async (path, cookie) => {
      const response = await h.raw(path, { cookie })
      return { status: response.status, text: await response.text(), headers: response.headers }
    }
    const tick = async () => assert.equal((await h.scheduled('*/15 * * * *')).outcome, 'ok')
    const attempts = () => h.edge.attempts.filter(message => message.subject === 'Your weekly Beam report is ready')
    const deliveries = () => h.mails.filter(message => message.subject === 'Your weekly Beam report is ready')
    assert.match((await page('/app/reports', cookies.owner)).text, /href="\/app\/reports\/scheduled"/)
    assert.match((await page(reports, cookies.owner)).text, /name="recipient"/)
    await api('manager', 'report.schedule', form, 403)
    await api('owner', 'report.schedule', { ...form, recipient: ids.learner }, 403)
    await api('owner', 'report.schedule', { ...form, timezone: 'Somewhere/Invalid' }, 400)
    const submitted = await h.submit('report.schedule', cookies.owner, form, reports)
    assert.equal(submitted.pathname, reports)
    assert.equal(submitted.searchParams.get('error'), null)
    const [schedule] = (await history()).schedules
    assert.equal(schedule.nextAt, instant('2030-03-04T17:00:00Z'))

    await h.setClock(schedule.nextAt - 1)
    await tick()
    assert.deepEqual((await history()).runs, [])
    await h.setClock(schedule.nextAt)
    await Promise.all([tick(), tick()]); await tick()
    assert.equal(attempts().length, 1)
    assert.equal(deliveries().length, 1)
    assert.deepEqual(deliveries()[0].to, ['manager@example.test'])
    assert.doesNotMatch(deliveries()[0].text, /Weekly safety training|Floor report/)
    const first = (await history()).runs[0]
    assert.equal(first.outcome, 'mail_accepted')
    assert.equal((await history()).runs.length, 1)
    const managerRuns = (await history('manager')).runs
    assert.equal(managerRuns.length, 1)
    const { download } = managerRuns[0]
    assert.ok(deliveries()[0].text.includes(`${h.origin}${download}`))
    assert.ok((await page(reports, cookies.manager)).text.includes(download))
    assert.equal((await page(download)).status, 303)
    assert.equal((await page(download, cookies.owner)).status, 404)
    assert.equal((await page(download, cookies.other)).status, 404)
    const csv = await page(`${download}?team=other&status=overdue&fields=name`, cookies.manager)
    assert.equal(csv.status, 200)
    assert.match(csv.headers.get('cache-control'), /no-store/)
    assert.equal(csv.text.split('\r\n')[0], 'Course,Status,As of (UTC),Data,Saved filters')
    assert.match(csv.text, /Weekly safety training/)
    assert.doesNotMatch(csv.text, /Outside report scope/)

    // U.S. daylight saving starts on March 10. The slot stays at 09:00 locally.
    const nextAt = (await history()).schedules[0].nextAt
    assert.equal(nextAt, instant('2030-03-11T16:00:00Z'))
    await h.setClock(nextAt - 1)
    cookies.owner = await h.signIn('owner@example.test')
    cookies.manager = await h.signIn('manager@example.test')
    await api('owner', 'team.managers', { team: ids.team, members: [] })
    await api('owner', 'person.roles', { member: ids.manager, roles: ['learner'] })
    assert.equal((await page(download, cookies.manager)).status, 403, 'the unexpired earlier release is also closed to the former manager')
    await tick()
    await h.setClock(nextAt)
    await Promise.all([tick(), tick()])
    const withheld = (await history()).runs[0]
    assert.equal(withheld.scheduledAt, nextAt)
    assert.equal(withheld.withheld, 'report_access_changed')
    assert.equal(withheld.releasedAt, null)
    assert.equal(attempts().length, 1, 'the scheduler never contacts the provider for the former manager')
    assert.match((await page(reports, cookies.owner)).text, /Withheld/)
    await api('manager', 'scheduled-reports', undefined, 403)
    await api('owner', 'team.managers', { team: ids.team, members: [ids.manager] })
    assert.equal((await page(`${reports}/${withheld.id}.csv`, cookies.manager)).status, 404, 'restoring scope does not release the withheld run')
    await h.setClock(first.expiresAt)
    assert.equal((await page(download, cookies.manager)).status, 404)

    const paid = await api('owner', 'report.schedule', { ...form, time: '10:15', costCents: 2 })
    const controls = () => api('owner', 'automation-controls')
    const policy = async changes => api('owner', 'automation.policy', { version: (await controls()).policy.version,
      paused: false, quietStart: 0, quietEnd: 0, dailyLimit: 1000, ...changes })
    await h.setClock(paid.nextAt)
    await tick()
    const held = (await history()).runs[0]
    assert.equal(held.outcome, 'spend_limited')
    assert.equal(held.releasedAt, null)
    assert.equal(attempts().length, 1)
    await policy({ dailySpendLimitCents: 4 })
    await policy({ kind: 'report', rule: paid.id, mode: 'approval' })
    const replay = () => api('owner', 'report.run-replay', { run: held.id })
    assert.equal((await replay()).outcome, 'approval_required')
    const execution = (await controls()).executions.find(row => row.event_key === held.id)
    await api('owner', 'automation.approve', { execution: execution.id, version: (await controls()).policy.version })
    h.edge.refuse = true
    assert.equal((await replay()).outcome, 'failed')
    assert.match((await page(reports, cookies.owner)).text, /Email rejected by the provider/)
    assert.equal((await page((await history('manager')).runs[0].download, cookies.manager)).status, 200)
    await tick()
    assert.equal(attempts().length, 2, 'duplicate ticks never retry rejected mail')
    await api('owner', 'person.directory', { member: ids.manager, email: 'manager-new@example.test' })
    assert.equal((await replay()).outcome, 'approval_required')
    const updated = (await controls()).executions.find(row => row.id === execution.id)
    assert.ok(updated.input.addressDigest !== execution.input.addressDigest, 'approval must show the current work email fingerprint')
    assert.equal(updated.approved_version, null)
    await api('owner', 'automation.approve', { execution: updated.id, version: (await controls()).policy.version })
    h.edge.refuse = false
    assert.equal((await replay()).outcome, 'mail_accepted')
    assert.equal(attempts().length, 3)
    assert.equal(deliveries().length, 2)
    assert.deepEqual(deliveries()[1].to, ['manager-new@example.test'])
    const paidDownload = (await history('manager')).runs[0].download
    await api('owner', 'report.schedule-stop', { schedule: paid.id })
    assert.equal((await page(paidDownload, cookies.manager)).status, 404)
    await api('owner', 'report.schedule-stop', { schedule: schedule.id })

    const insideBeam = await api('owner', 'report.schedule', { ...form, time: '10:30' })
    h.vars.MAIL_PROVIDER = 'none'
    await h.setClock(insideBeam.nextAt)
    await tick()
    const localRun = (await history('manager')).runs[0]
    assert.equal(localRun.outcome, 'mail_not_configured')
    assert.equal((await page(localRun.download, cookies.manager)).status, 200)
    assert.equal(attempts().length, 3, 'Beam releases the download without a configured email adapter')
    await api('owner', 'report.schedule-stop', { schedule: insideBeam.id })

    // The 01:30 slot repeats when clocks fall back. Use only its later occurrence.
    h.vars.MAIL_PROVIDER = 'resend'
    await h.setClock(instant('2030-11-03T08:00:00Z'))
    cookies.owner = await h.signIn('owner@example.test')
    const repeated = await api('owner', 'report.schedule', { ...form, weekday: 0, time: '01:30' })
    assert.equal(repeated.nextAt, instant('2030-11-03T09:30:00Z'))
    await h.setClock(instant('2030-11-03T08:30:00Z'))
    await tick()
    assert.equal(attempts().length, 3)
    await h.setClock(repeated.nextAt)
    await Promise.all([tick(), tick()])
    assert.equal(attempts().length, 4)
  } finally { await h.close() }
}
