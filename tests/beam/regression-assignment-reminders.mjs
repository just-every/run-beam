import assert from 'node:assert/strict'
import { fixture } from './regression-fixture.mjs'
import { assignmentReminderArchiveCheck } from './regression-archive.mjs'

export async function assignmentReminderCheck() {
  const clock = (day, hour, minute = 0) => Date.UTC(2030, 2, day, hour, minute)
  const { h, api, ids, cookies, course, lessons } = await fixture({ clock: clock(9, 16, 59) })
  try {
    await api('owner', 'person.directory', { member: ids.learner, timeZone: 'America/Los_Angeles' })
    const assigned = async (title, dueDate = '2030-03-12') => (await api('manager', 'assignment.create', {
      course: (await course(title)).id, learners: [ids.learner], dueDate, dueTime: '17:00', timezone: 'UTC',
    })).created[0]
    const open = await assigned('Open work'), done = await assigned('Finished work'), cancelled = await assigned('Cancelled work')
    const queued = async assignment => (await api('owner', 'assignment-reminders')).reminders
      .filter(row => row.assignment_id === assignment).sort((a, b) => a.queued_at - b.queued_at)
    const timeline = async assignment => (await queued(assignment)).map(({ kind, state, queued_at }) => ({ kind, state, queued_at }))
    const tick = async () => assert.equal((await h.scheduled('*/15 * * * *')).outcome, 'ok')
    const notices = () => h.mails.filter(mail => ['Training due soon', 'Training overdue'].includes(mail.subject))
    const attempted = () => h.edge.attempts.filter(mail => ['Training due soon', 'Training overdue'].includes(mail.subject))

    await tick()
    assert.deepEqual(await queued(open), [])
    await h.setClock(clock(9, 17))
    await Promise.all([tick(), tick()])
    for (const assignment of [open, done, cancelled]) {
      assert.deepEqual(await timeline(assignment), [{ kind: 'due_soon', state: 'pending', queued_at: clock(9, 17) }])
    }
    assert.equal(attempted().length, 0, 'the default schedules need owner authorization to use the mail provider')
    await api('manager', 'assignment-reminders', undefined, 403)
    await api('manager', 'assignment-reminders.policy', { version: 0, enabled: true, costCents: 1 }, 403)
    await lessons(done)
    await api('manager', 'assignment.cancel', { assignment: cancelled, reason: 'Training is no longer required.' })

    const controls = () => api('owner', 'automation-controls')
    await api('owner', 'automation.policy', {
      version: (await controls()).policy.version, quietStart: 0, quietEnd: 0, dailyLimit: 100, dailySpendLimitCents: 10,
    })
    const settings = await h.submit('assignment-reminders.policy', cookies.owner, { version: 0, enabled: 'on', costCents: 1 }, '/app/automation')
    assert.equal(settings.searchParams.get('error'), null)
    await Promise.all([tick(), tick()])
    for (const assignment of [done, cancelled]) {
      assert.deepEqual(await timeline(assignment), [{ kind: 'due_soon', state: 'suppressed', queued_at: clock(9, 17) }])
      await api('owner', 'assignment-reminders.replay', { reminder: (await queued(assignment))[0].id }, 409)
    }
    assert.deepEqual(notices().map(mail => mail.subject), ['Training due soon'])
    assert.equal(attempted().length, 1, 'completion and cancellation both suppressed pending mail')
    const path = `/app/learn/${open}`, link = `${h.origin}${path}`
    assert.deepEqual(notices()[0].to, ['learner@example.test'])
    assert.ok(notices()[0].text.includes('Training is paid work time.'))
    assert.ok(notices()[0].text.includes('Los Angeles time'))
    assert.ok(notices()[0].html.includes(`href="${link}"`))
    const signedOut = await h.raw(link)
    assert.equal(new URL(signedOut.headers.get('location')).searchParams.get('returnTo'), path)
    const signedIn = await h.signIn('learner@example.test', { returnTo: path })
    const learnerPage = await h.raw(link, { cookie: signedIn })
    assert.equal(learnerPage.status, 200)
    assert.match(await learnerPage.text(), /Open work/)
    assert.equal((await h.raw(link, { cookie: cookies.assessor })).status, 404)

    await api('owner', 'automation.policy', {
      version: (await controls()).policy.version, kind: 'notification', rule: 'assignment-reminders', mode: 'approval',
    })

    await h.setClock(clock(13, 15, 59))
    await tick()
    assert.equal((await queued(open)).length, 1, 'the overdue reminder waits for 9 a.m. after the DST change')
    await h.setClock(clock(13, 16))
    await tick()
    await tick()
    assert.deepEqual(await timeline(open), [
      { kind: 'due_soon', state: 'accepted', queued_at: clock(9, 17) },
      { kind: 'overdue', state: 'pending', queued_at: clock(13, 16) },
    ])
    const [, overdue] = await queued(open)
    const executions = async () => (await controls()).executions.find(row => row.event_key === overdue.id)
    assert.equal((await executions()).outcome, 'approval_required')
    assert.equal(attempted().length, 1)
    await api('owner', 'automation.approve', { execution: (await executions()).id, version: (await controls()).policy.version })
    await api('owner', 'person.directory', { member: ids.learner, email: 'learner-new@example.test' })
    const replay = () => api('owner', 'assignment-reminders.replay', { reminder: overdue.id })
    assert.equal((await replay()).outcome, 'approval_required')
    assert.equal(attempted().length, 1, 'approval cannot carry over to a changed work email')
    await api('owner', 'automation.approve', { execution: (await executions()).id, version: (await controls()).policy.version })
    h.edge.refuse = true
    await replay()
    assert.equal((await queued(open))[1].state, 'rejected')
    assert.match((await executions()).failure, /^mail_rejected:/)
    h.edge.refuse = false
    await tick()
    assert.equal(attempted().length, 2, 'the scheduler does not retry a provider rejection')
    await api('owner', 'person.directory', { member: ids.learner, email: 'learner@example.test' })
    assert.equal((await replay()).outcome, 'approval_required')
    assert.equal(attempted().length, 2, 'a rejected attempt cannot carry approval over either')
    await api('owner', 'automation.approve', { execution: (await executions()).id, version: (await controls()).policy.version })
    const replayed = await replay()
    assert.equal(replayed.outcome, 'mail_accepted')
    await tick()
    assert.equal(attempted().length, 3)
    assert.deepEqual(notices().map(mail => mail.subject), ['Training due soon', 'Training overdue'])
    assert.deepEqual(notices()[1].to, ['learner@example.test'])
    assert.ok(notices()[1].html.includes(`href="${link}"`))
    const settingsPage = await h.raw('/app/automation', { cookie: cookies.owner })
    assert.match(await settingsPage.text(), /id="assignment-reminders".*action="\/app\/do\/assignment-reminders\.policy"/s)
    for (const assignment of [done, cancelled]) assert.equal((await queued(assignment)).length, 1)

    await api('owner', 'automation.policy', {
      version: (await controls()).policy.version, kind: 'notification', rule: 'assignment-reminders', mode: 'automatic',
    })
    await api('owner', 'automation.policy', {
      version: (await controls()).policy.version, quietStart: 0, quietEnd: 0, dailyLimit: 100, dailySpendLimitCents: 0,
    })
    const overBudget = await assigned('Budget held work', '2030-03-16')
    await tick()
    assert.equal((await queued(overBudget))[0].outcome, 'spend_limited')
    assert.equal(attempted().length, 3, 'the shared USD ceiling stops a positive-cost provider call')
    await assignmentReminderArchiveCheck(h, cookies.owner, clock(13, 16))

    const local = await assigned('Local work', '2030-03-16')
    h.vars.AUTH_LOCAL = 'true'
    delete h.vars.MAIL_FROM
    await h.setClock(clock(13, 16))
    await tick()
    await tick()
    const captures = (await h.db.prepare('SELECT message FROM rer_mail_development_outbox').all()).results
      .map(row => JSON.parse(row.message)).filter(mail => mail.text.includes(`/app/learn/${local}`))
    assert.equal(captures.length, 1)
    assert.equal(attempted().length, 3, 'local reminders use the existing outbox without calling the provider')
  } finally { await h.close() }
}
