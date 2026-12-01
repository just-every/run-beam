import assert from 'node:assert/strict'
import { fixture } from './regression-fixture.mjs'

export async function assignmentReminderCheck() {
  const clock = (day, hour, minute = 0) => Date.UTC(2030, 2, day, hour, minute)
  const { h, api, ids, course, lessons } = await fixture({ clock: clock(9, 16, 59) })
  try {
    await api('owner', 'person.directory', { member: ids.learner, timeZone: 'America/Los_Angeles' })
    const assigned = async title => (await api('manager', 'assignment.create', {
      course: (await course(title)).id, learners: [ids.learner], dueDate: '2030-03-12', dueTime: '17:00', timezone: 'UTC',
    })).created[0]
    const open = await assigned('Open work'), done = await assigned('Finished work'), cancelled = await assigned('Cancelled work')
    const queued = async assignment => (await h.db.prepare('SELECT kind,state,queued_at FROM beam_assignment_reminders WHERE assignment_id=? ORDER BY queued_at').bind(assignment).all()).results
    const tick = async () => assert.equal((await h.scheduled('*/15 * * * *')).outcome, 'ok')

    await tick()
    assert.deepEqual(await queued(open), [])
    await h.setClock(clock(9, 17))
    await Promise.all([tick(), tick()])
    for (const assignment of [open, done, cancelled]) {
      assert.deepEqual(await queued(assignment), [{ kind: 'due_soon', state: 'pending', queued_at: clock(9, 17) }])
    }
    await lessons(done)
    await api('manager', 'assignment.cancel', { assignment: cancelled, reason: 'Training is no longer required.' })
    await tick()
    for (const assignment of [done, cancelled]) {
      assert.deepEqual(await queued(assignment), [{ kind: 'due_soon', state: 'suppressed', queued_at: clock(9, 17) }])
    }

    await h.setClock(clock(13, 15, 59))
    await tick()
    assert.equal((await queued(open)).length, 1, 'the overdue reminder waits for 9 a.m. after the DST change')
    await h.setClock(clock(13, 16))
    await tick()
    await tick()
    assert.deepEqual(await queued(open), [
      { kind: 'due_soon', state: 'suppressed', queued_at: clock(9, 17) },
      { kind: 'overdue', state: 'pending', queued_at: clock(13, 16) },
    ])
    for (const assignment of [done, cancelled]) assert.equal((await queued(assignment)).length, 1)
  } finally { await h.close() }
}
