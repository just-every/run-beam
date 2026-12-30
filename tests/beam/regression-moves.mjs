import assert from 'node:assert/strict'

// AUTHOR-010: a course with two lessons, a quiz and a practical. One learner is mid-course, one has passed the quiz with
// the practical waiting, one has finished. A typo fix moved to the new revision: the reviewer's preview shows who moves
// and what reopens; the mid-course learner keeps their place, the quiz pass and the waiting practical carry over and its
// acceptance completes the new revision. Then an added lesson and a changed quiz, marked material: only the new lesson
// reopens, the unfinished practical is voided and kept in history, earlier attempts no longer count, and the finished
// learner keeps their completion and certificate and gets a new assignment.
export async function movesCheck(f) {
  const { api, h, cookies, ids } = f
  const page = async (path, role) => (await h.raw(path, { cookie: cookies[role] })).text()
  const c = await api('author', 'course.create', { title: 'Cold room', reviewer: ids.reviewer })
  let draftVersion = c.draftVersion
  const edit = async (action, fields) => { draftVersion = (await api('author', action, { course: c.id, draftVersion, ...fields })).draftVersion }
  await edit('course.lesson', { title: 'Temperatures', body: 'Keep the cold room at 1-4 C.', sources: [] })
  await edit('course.lesson', { title: 'Door seals', body: 'Check the seals evry morning.', sources: [] })
  await edit('course.question', { prompt: 'Highest safe temperature?', choices: '4 C\n8 C', correct: '1' })
  await edit('course.assessment', { passPercent: 100, maxAttempts: 3, practicalInstructions: 'Check a door seal with your assessor watching.', assessor: ids.other })
  const submit = async () => (await api('author', 'course.submit', { course: c.id, draftVersion })).id
  const publish = async (revision, fields) => assert.equal((await h.submit('revision.decide', cookies.reviewer, { revision, decision: 'publish', ...fields })).searchParams.get('error'), null)
  const first = await submit()
  await publish(first, { reassignment: 'none' })
  await api('owner', 'assignment.create', { course: c.id, learners: [ids.learner, ids.author, ids.assessor], dueDate: '2030-10-01', dueTime: '17:00', timezone: 'UTC' })
  const open = async role => (await api(role, 'records/me')).assignments.find(row => row.course === c.id && row.status === 'open')?.id
  const view = async role => api(role, `assignments/${await open(role)}`)
  const done = async (role, count) => { const v = await view(role); for (const lesson of v.lessons.slice(0, count)) await api(role, 'lesson.complete', { assignment: v.assignment.id, lesson: lesson.id }) }
  const pass = async role => { const v = await view(role); return api(role, 'quiz.submit', { assignment: v.assignment.id, [`q_${v.quiz.questions[0].id}`]: ['0'] }) }

  // Mid-course (one lesson), quiz passed with the practical waiting, and finished.
  await done('learner', 1)
  await done('author', 2)
  const carried = await pass('author')
  const waiting = (await api('author', 'practical.submit', { assignment: await open('author'), evidence: 'Checked the seal on door 2' })).id
  await done('assessor', 2)
  await pass('assessor')
  const finishedAttempt = (await api('assessor', 'practical.submit', { assignment: await open('assessor'), evidence: 'Checked all seals' })).id
  await api('other', 'practical.decide', { attempt: finishedAttempt, decision: 'accepted', note: 'Good' })
  const finished = (await api('assessor', 'records/me')).completions.find(row => row.course === c.id)

  // A typo fix: the preview shows who moves and what reopens; publishing moves them.
  await edit('course.lesson', { lesson: (await api('author', `courses/${c.id}`)).draft.lessons[1].id, title: 'Door seals', body: 'Check the seals every morning.', sources: [] })
  const second = await submit()
  let preview = await api('reviewer', `revisions/${second}/moves`)
  const planned = name => preview.moves.find(row => row.learnerName === name)
  assert.deepEqual([planned('learner').kept, planned('learner').reopened, planned('learner').assessment], [['Temperatures'], ['Door seals'], 'unchanged'])
  assert.deepEqual([planned('author').attemptsCarried, preview.finished.map(row => row.learnerName)], [2, ['assessor']])
  assert.equal(preview.refreshers.supported, false, 'a course with a practical cannot assign targeted refreshers')
  assert.equal((await h.submit('revision.decide', cookies.reviewer, { revision: second, decision: 'publish', reassignment: 'refreshers' })).searchParams.get('error'), 'refresher_unsupported')
  await api('learner', `revisions/${second}/moves`, undefined, 403)
  assert.ok((await page(`/app/revisions/${second}`, 'reviewer')).includes('If you move open assignments'))
  await publish(second, { reassignment: 'open' })

  // The mid-course learner keeps their place on the new revision; the move records both revisions, who and when.
  let moved = await view('learner')
  assert.deepEqual([moved.assignment.revision, moved.lessons.map(lesson => lesson.completed), moved.resumeLesson], [second, [true, false], moved.lessons[1].id])
  assert.deepEqual([moved.moves[0].fromRevision, moved.moves[0].toRevision, moved.moves[0].movedByName], [1, 2, 'reviewer'])
  assert.ok((await page(`/app/learn/${moved.assignment.id}`, 'learner')).includes('Revision 1 to revision 2'))
  // The quiz pass and the waiting practical carry over; accepting it completes revision 2.
  moved = await view('author')
  assert.deepEqual([moved.quiz.passed, moved.practical.pending, moved.lessons.map(lesson => lesson.completed)], [true, true, [true, false]])
  const report = async () => (await api('owner', `report?course=${c.id}`)).rows.find(row => row.assignment === moved.assignment.id)
  const pending = await report()
  assert.deepEqual([pending.revision, pending.quizAttempts, pending.quizPassed, pending.practical.state], [second, 1, 1, 'awaiting_review'])
  await done('author', 2)
  const accepted = await api('other', 'practical.decide', { attempt: waiting, decision: 'accepted', note: 'Seal checked properly' })
  const completion = (await api('author', 'records/me')).completions.find(row => row.course === c.id)
  assert.deepEqual([!!accepted.completion, completion.revision, completion.evidence.practicalAttempt], [true, second, waiting])
  assert.equal((await report()).practical.state, 'accepted')
  const issued = await api('author', `certificates/${completion.certificate}`)
  assert.deepEqual([issued.training.assignment, issued.training.quizAttempt, issued.training.practicalAttempt], [moved.assignment.id, carried.id, waiting])
  const original = await api('author', `attempts/${issued.training.quizAttempt}`)
  assert.deepEqual([original.revision, original.responses[0].answerLabels], [first, ['4 C']])
  const transcript = (await api('author', 'transcripts/me')).entries
  const evidence = transcript.find(entry => entry.record === completion.id).references
  assert.deepEqual([evidence.courseRevision, evidence.quizAttempt, evidence.practicalAttempt], [second, carried.id, waiting])
  assert.equal(transcript.find(entry => entry.record === carried.id).references.assessmentRevision, original.assessmentRevision)
  const revised = (await api('owner', `quality?course=${c.id}`)).courses[0].revisions.find(row => row.id === second)
  assert.deepEqual([revised.retries.attempts, revised.questions[0].fullCredit], [1, 1])
  assert.equal((await api('assessor', 'records/me')).assignments.filter(row => row.course === c.id && row.status === 'open').length, 0)

  // A material change: a new lesson and a changed quiz. The learner submits a practical first, which the move voids.
  await done('learner', 2)
  await edit('course.lesson', { title: 'Alarms', body: 'Answer a cold-room alarm within 10 minutes.', sources: [] })
  await edit('course.question', { prompt: 'Who answers an alarm?', choices: 'Whoever is on shift\nNobody', correct: '1' })
  const third = await submit()
  await pass('learner')
  const voided = (await api('learner', 'practical.submit', { assignment: await open('learner'), evidence: 'Seal on door 1' })).id
  preview = await api('reviewer', `revisions/${third}/moves`)
  assert.deepEqual([planned('learner').reopened, planned('learner').assessment, planned('learner').attemptsVoided], [['Alarms'], 'changed', 1])
  await publish(third, { reassignment: 'everyone', dueDays: 21 })
  moved = await view('learner')
  assert.deepEqual([moved.lessons.map(lesson => lesson.completed), moved.quiz.passed, moved.practical.pending], [[true, true, false], false, false])
  assert.equal((await api('other', 'practical.decide', { attempt: voided, decision: 'accepted', note: 'Too late' }, 409)).error, 'attempt_closed_by_reset')
  assert.equal((await api('learner', `attempts/${voided}`)).evidence, 'Seal on door 1')
  assert.ok((await api('learner', 'transcripts/me')).entries.some(entry => entry.kind === 'moved to a new revision' && entry.revision === 2))
  // The finished learner keeps their completion and certificate and has a new assignment on revision 3.
  const after = await api('assessor', 'records/me')
  assert.deepEqual(after.completions.find(row => row.id === finished.id), finished)
  assert.equal((await api('assessor', `certificates/${finished.certificate}`)).revision, 1)
  assert.equal((await view('assessor')).assignment.revision, third)

  await resetThenMoveCheck(f)
  await refreshersCheck(f)
}

// REPORT-003: after a reset and an assessment move, each event names only the work done in its own run, in the
// transcript and both downloads. Finishing the other lesson on the new revision does not change that history.
async function resetThenMoveCheck({ api, h, cookies, ids }) {
  const course = await api('author', 'course.create', { title: 'Ladder checks', reviewer: ids.reviewer })
  let draftVersion = course.draftVersion
  const edit = async (action, fields) => { draftVersion = (await api('author', action, { course: course.id, draftVersion, ...fields })).draftVersion }
  const publish = async fields => {
    const revision = (await api('author', 'course.submit', { course: course.id, draftVersion })).id
    assert.equal((await h.submit('revision.decide', cookies.reviewer, { revision, decision: 'publish', ...fields })).searchParams.get('error'), null)
  }
  const view = async () => {
    const { assignments } = await api('learner', 'records/me')
    return api('learner', `assignments/${assignments.find(row => row.course === course.id && row.status === 'open').id}`)
  }
  const done = (state, index) => api('learner', 'lesson.complete', { assignment: state.assignment.id, lesson: state.lessons[index].id })
  await edit('course.lesson', { title: 'Inspect the ladder', body: 'Check every rung.', sources: [] })
  await edit('course.lesson', { title: 'Set the angle', body: 'One foot out for every four up.', sources: [] })
  await edit('course.question', { prompt: 'What do you check first?', choices: 'Every rung\nThe paint', correct: '1' })
  await edit('course.assessment', { passPercent: 100, maxAttempts: 3 })
  await publish({ reassignment: 'none' })
  await api('manager', 'assignment.create', { course: course.id, learners: [ids.learner], dueDate: '2030-10-01' })
  const source = await view(), [inspect, angle] = source.lessons.map(lesson => lesson.id)
  await done(source, 0)
  await done(source, 1)
  await api('manager', 'assignment.reset', { assignment: source.assignment.id, reason: 'Repeat after an incident' })
  await done(source, 0)
  await edit('course.question', { prompt: 'How far out is the foot?', choices: 'One in four\nOne in ten', correct: '1' })
  await publish({ reassignment: 'open' })

  const { resets } = await api('learner', `assignments/${source.assignment.id}`)
  const run = kind => resets.find(row => row.kind === kind).id
  const expected = [[run('reset'), [inspect, angle]], [run('move'), [inspect]]]
  const path = `/app/records/${ids.learner}/transcript`
  const listed = cell => (cell?.match(/Lesson revisions: ([^;"<]+)/)?.[1] ?? '').split(',').filter(Boolean).sort()
  const cell = (row, pattern) => row.match(pattern).find(value => value.includes('Lesson revisions: '))
  const check = async () => {
    const { entries } = await api('learner', 'transcripts/me')
    const csv = await (await h.raw(`${path}.csv`, { cookie: cookies.manager })).text()
    const book = Buffer.from(await (await h.raw(`${path}.xlsx`, { cookie: cookies.manager })).arrayBuffer()).toString('utf8')
    for (const [record, lessons] of expected) {
      const sorted = [...lessons].sort()
      assert.deepEqual([...entries.find(entry => entry.record === record).references.lessonRevisions].sort(), sorted)
      assert.deepEqual(listed(cell(csv.split('\r\n').find(row => row.endsWith(`,${record}`)), /"(?:[^"]|"")*"|[^,]+/g)), sorted)
      assert.deepEqual(listed(cell(book.match(/<row\b.*?<\/row>/gs).find(row => row.includes(`>${record}</t>`)), /<c\b.*?<\/c>/gs)), sorted)
    }
  }
  await check()
  const moved = await view()
  assert.deepEqual(moved.lessons.map(lesson => lesson.completed), [true, false])
  await done(moved, 1)
  assert.ok((await view()).lessons[1].completed)
  await check()
}

async function refreshersCheck({ api, h, cookies, ids, course: createCourse }) {
  const course = await api('author', 'course.create', { title: 'Loading dock safety', reviewer: ids.reviewer })
  let draftVersion = course.draftVersion
  const edit = async (action, fields) => {
    draftVersion = (await api('author', action, { course: course.id, draftVersion, ...fields })).draftVersion
  }
  const submit = async () => (await api('author', 'course.submit', { course: course.id, draftVersion })).id
  const publish = async (revision, reassignment) => {
    const result = await h.submit('revision.decide', cookies.reviewer, { revision, decision: 'publish', reassignment, dueDays: 21 })
    assert.equal(result.searchParams.get('error'), null)
  }
  const records = () => api('learner', 'records/me')
  const open = async () => (await records()).assignments.find(row => row.course === course.id && row.status === 'open')
  const view = id => api('learner', `assignments/${id}`)
  const done = (assignment, lesson) => api('learner', 'lesson.complete', { assignment, lesson })
  await edit('course.lesson', { title: 'Check the dock plate', body: 'Set the dock plate before loading.', sources: [] })
  await edit('course.lesson', { title: 'Signal to the driver', body: 'Use the yellow flag.', sources: [] })
  await edit('course.question', { prompt: 'When do you set the dock plate?', choices: 'Before loading\nAfter loading', correct: '1' })
  await edit('course.question', { prompt: 'Which flag signals the driver?', choices: 'Yellow\nRed', correct: '1', points: 2 })
  await edit('course.assessment', { passPercent: 60, maxAttempts: 3, feedback: 'score' })
  const first = await submit()
  await publish(first, 'none')
  const prerequisite = await createCourse('Dock induction')
  const path = (await api('owner', 'path.create', { name: 'Dock training', team: ids.team })).id
  const pathRevision = (await api('owner', 'path.revise', { path, courses: [prerequisite.id, course.id], prerequisites: ['', prerequisite.id], dueDays: ['14', '21'], renewalDays: ['', '14'] })).id
  await api('owner', 'path.assign', { path })
  const induction = await view((await records()).assignments.find(row => row.course === prerequisite.id).id)
  await done(induction.assignment.id, induction.lessons[0].id)
  const original = await view((await open()).id)
  for (const lesson of original.lessons) await done(original.assignment.id, lesson.id)
  const answers = Object.fromEntries(original.quiz.questions.map(question => [`q_${question.id}`, ['0']]))
  const graduated = await api('learner', 'quiz.submit', { assignment: original.assignment.id, ...answers })
  assert.equal((await api('learner', `attempts/${graduated.id}`)).feedback, 'withheld')
  const oldCompletion = (await records()).completions.find(row => row.id === graduated.completion.id)
  const oldCertificate = await api('learner', `certificates/${oldCompletion.certificate}`)

  const enrolled = await api('owner', 'assignment.create', { course: course.id, learners: [ids.assessor], dueDate: '2030-10-01', timezone: 'UTC' })
  const partial = await api('assessor', `assignments/${enrolled.created[0]}`)
  for (const lesson of partial.lessons) await api('assessor', 'lesson.complete', { assignment: partial.assignment.id, lesson: lesson.id })
  assert.ok((await api('assessor', 'quiz.submit', { assignment: partial.assignment.id, [`q_${partial.quiz.questions[1].id}`]: ['0'] })).completion)

  const { draft } = await api('author', `courses/${course.id}`)
  await edit('course.lesson', { lesson: draft.lessons[1].id, title: 'Signal to the driver', body: 'Use the red flag.', sources: [] })
  await edit('course.question', { question: draft.questions[1].id, prompt: 'Which flag now signals the driver?', choices: 'Yellow\nRed', correct: '2', points: 2 })
  const second = await submit()
  const preview = (await api('reviewer', `revisions/${second}/moves`)).refreshers
  assert.deepEqual(preview.eligible.map(item => item.learner), [ids.learner])
  assert.equal(preview.skipped.find(item => item.learner === ids.assessor)?.reason, 'unearned_quiz_credit')
  const [plan] = preview.eligible
  assert.deepEqual([plan.learner, plan.lessons, plan.questions], [ids.learner, ['Signal to the driver'], ['Which flag now signals the driver?']])
  assert.match(await (await h.raw(`/app/revisions/${second}`, { cookie: cookies.reviewer })).text(), /value="refreshers"/)
  await publish(second, 'refreshers')

  const assigned = await open()
  const refresher = await view(assigned.id)
  assert.equal(refresher.assignment.revision, second)
  assert.deepEqual([refresher.assignment.pathRevision, refresher.prerequisite], [pathRevision, prerequisite.id])
  assert.ok(!(await api('assessor', 'records/me')).assignments.some(row => row.course === course.id && row.status === 'open'))
  assert.deepEqual([assigned.lessonsDone, assigned.lessonsTotal, refresher.lessons.map(lesson => lesson.title)], [1, 2, ['Signal to the driver']])
  assert.deepEqual(refresher.quiz.questions.map(question => question.id), [draft.questions[1].id])
  const overview = await (await h.raw(`/app/learn/${assigned.id}`, { cookie: cookies.learner })).text()
  assert.ok(overview.includes(`/app/learn/${assigned.id}/lessons/${refresher.lessons[0].id}`))
  assert.ok(!overview.includes('Check the dock plate'))
  const newRevision = await api('reviewer', `revisions/${second}`)
  assert.equal((await h.raw(`/app/learn/${assigned.id}/lessons/${newRevision.lessons[0].id}`, { cookie: cookies.learner })).status, 404)
  const response = { assignment: assigned.id, [`q_${draft.questions[1].id}`]: ['1'] }
  assert.equal((await api('learner', 'quiz.submit', response, 409)).error, 'lessons_incomplete')
  assert.equal((await done(assigned.id, refresher.lessons[0].id)).completion, null)
  const quizPage = await (await h.raw(`/app/learn/${assigned.id}/quiz`, { cookie: cookies.learner })).text()
  assert.ok(quizPage.includes(plan.questions[0]) && !quizPage.includes('When do you set the dock plate?'))
  const wrong = await api('learner', 'quiz.submit', { ...response, [`q_${draft.questions[1].id}`]: ['0'], [`q_${draft.questions[0].id}`]: ['0'] })
  assert.deepEqual([wrong.passed, wrong.completion], [false, null])
  await api('owner', 'assignment.reset', { assignment: assigned.id, reason: 'Restart the refresher' })
  const reset = await view(assigned.id)
  assert.deepEqual(reset.lessons.map(lesson => [lesson.id, lesson.completed]), [[refresher.lessons[0].id, false]])
  assert.deepEqual(reset.quiz.questions.map(question => question.id), [draft.questions[1].id])
  await done(assigned.id, reset.lessons[0].id)
  const result = await api('learner', 'quiz.submit', response)
  const attempt = await api('learner', `attempts/${result.id}`)
  assert.deepEqual(attempt.responses.map(item => item.question), [draft.questions[1].id])
  const after = (await records()).completions
  const refreshed = after.find(row => row.id === result.completion.id)
  assert.deepEqual([refreshed.revision, refreshed.assessmentRevision, refreshed.evidence.refresher.completion, refreshed.evidence.quizAttempt],
    [second, newRevision.assessment.id, oldCompletion.id, result.id])
  assert.deepEqual(after.find(row => row.id === oldCompletion.id), oldCompletion)
  assert.deepEqual(await api('learner', `certificates/${oldCompletion.certificate}`), oldCertificate)
  const exported = await (await h.raw('/app/data-export.json', { cookie: cookies.owner })).json()
  const exportedPlan = exported.records.beam_assignments.rows.find(row => row.id === assigned.id).refresher_json
  const { questionCredit, ...lineage } = JSON.parse(exportedPlan)
  assert.deepEqual(questionCredit, { [draft.questions[0].id]: 1 })
  assert.deepEqual(refreshed.evidence.refresher, lineage)
  const enrollmentAudit = (await api('owner', `audit?q=${assigned.id}`)).events.find(event => event.action === 'assignment.revision' && event.subject === assigned.id)
  assert.deepEqual(enrollmentAudit.detail.refresher, lineage)

  // A further lesson-only change credits both previously completed questions.
  await edit('course.lesson', { lesson: draft.lessons[0].id, title: 'Check the dock plate', body: 'Inspect and set the dock plate before loading.', sources: [] })
  const third = await submit()
  await publish(third, 'refreshers')
  const lessonOnly = await view((await open()).id)
  assert.deepEqual([lessonOnly.lessons.map(lesson => lesson.title), lessonOnly.quiz, lessonOnly.refresher.completion],
    [['Check the dock plate'], null, refreshed.id])
  assert.ok((await done(lessonOnly.assignment.id, lessonOnly.lessons[0].id)).completion)

  // Question-only refreshers ask their fixed subset through the timed quiz door, too.
  await edit('course.question', { question: draft.questions[0].id, prompt: 'When must you inspect the dock plate?', choices: 'Before loading\nAfter loading', correct: '1' })
  await edit('course.assessment', { passPercent: 60, maxAttempts: 3, timeLimitMinutes: 10, feedback: 'score' })
  const fourth = await submit()
  await publish(fourth, 'refreshers')
  const timed = await view((await open()).id)
  assert.deepEqual(timed.lessons, [])
  assert.equal(timed.lessonsComplete, true)
  await api('learner', 'quiz.start', { assignment: timed.assignment.id })
  const running = await view(timed.assignment.id)
  assert.deepEqual(running.quiz.questions.map(question => question.id), [draft.questions[0].id])
  const saved = await api('learner', 'quiz.save', { assignment: timed.assignment.id, [`q_${draft.questions[0].id}`]: ['0'], [`q_${draft.questions[1].id}`]: ['1'] })
  assert.equal(saved.saved, 1)
  assert.ok((await api('learner', 'quiz.submit', { assignment: timed.assignment.id })).completion)

  const fifth = await submit()
  const unchanged = (await api('reviewer', `revisions/${fifth}/moves`)).refreshers
  assert.deepEqual(unchanged.eligible, [])
  assert.equal(unchanged.skipped.find(row => row.learner === ids.learner)?.reason, 'no_changes')
  await publish(fifth, 'refreshers')
  assert.equal(await open(), undefined)
}
