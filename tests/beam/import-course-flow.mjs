import assert from 'node:assert/strict'
import { courseUnitListCsv, keyedTestCsv } from './fixtures.mjs'
import { sourceViewerPdf } from './source-pdf-fixtures.mjs'

export async function importCourseFlow({h, people, ids, publish}) {
  const title = 'Probe safety from TalentLMS'
  const uploads = (format = 'csv', filename = 'test.csv', content = keyedTestCsv) => {
    const form = new FormData()
    for (const [key, value] of Object.entries({ title, reviewer: ids.reviewer, questionFormat: format })) form.set(key, value)
    form.set('units', new Blob([courseUnitListCsv]), 'units.csv')
    form.set('questions', new Blob([content]), filename)
    return form
  }
  const preview = (cookie = people.owner, form = uploads()) => h.raw('/app/import/course/preview', {cookie, form})
  const apply = (approval, cookie = people.owner) => h.raw('/app/import/course/apply', {cookie, form: new URLSearchParams({approval})})
  const snapshot = async () => Promise.all(['courses', 'history', 'imports', 'audit'].map(path => h.api(path, people.owner)))
  const screen = await h.raw('/app/import', {cookie: people.owner})
  assert.equal(screen.status, 200)
  assert.match(await screen.text(), /action="\/app\/import\/course\/preview"/)
  assert.equal((await preview(people.author)).status, 403)
  const before = await snapshot()
  const print = await preview(people.owner, uploads('pdf', 'printed-test.pdf', sourceViewerPdf()))
  assert.equal(print.status, 200)
  const printed = await print.text()
  assert.match(printed, /Inspect the clean probe\./)
  assert.doesNotMatch(printed, /name="approval"/, 'an unkeyed printout cannot create a quiz')

  const aiken = await preview(people.owner, uploads('aiken', 'questions.txt', 'What is sanitized?\nc. The cart\nb. The probe\nANSWER: b\n'))
  assert.equal(aiken.status, 200)
  assert.match(await aiken.text(), /\[correct\] The probe/, 'Aiken honors the explicit option letter')

  const malformedAiken = await preview(people.owner, uploads('aiken', 'malformed.txt', 'Unclear key?\nA. One\nB. Two\nANSWER: AB\n\nWhich tool is sanitized?\nA. The probe\nB. The cart\nANSWER: A\n'))
  const aikenHtml = await malformedAiken.text()
  assert.match(aikenHtml, /Unclear key\?<\/strong> — Skipped/)
  assert.match(aikenHtml, /\[correct\] The probe/, 'an invalid answer line does not consume the next question')

  const gift = await preview(people.owner, uploads('gift', 'questions.gift', String.raw`Which printed characters belong on the label? {=\\n ~none}`))
  assert.equal(gift.status, 200)
  assert.ok((await gift.text()).includes(String.raw`[correct] \n`), 'GIFT preserves a literal backslash followed by n')

  const malformedCsv = await preview(people.owner, uploads('csv', 'malformed.csv', 'Question,Type,Answers,Correct\n"Broken prompt"suffix,Multiple choice,"First\nSecond",2\n'))
  assert.equal(malformedCsv.status, 400)

  const reviewed = await preview()
  assert.equal(reviewed.status, 200)
  const html = await reviewed.text()
  assert.match(html, /Private walkthrough<\/strong> — Skipped\. Video/)
  assert.match(html, /Choose three from this pool\.<\/strong> — Skipped\. Unsupported question type/)
  assert.match(html, /Which report applies\?<\/strong> — Skipped\. Multiple choice needs explicit correct answer numbers/)
  assert.match(html, /Question row 10 · Which key applies\?<\/strong> — Skipped\. The Answers field contains an empty line/)
  assert.match(html, /Storage checklist<\/strong> — Becomes an outline lesson/)
  assert.match(html, /Clean equipment<\/strong>[^<]+Fields not used: Unit ID, Attachment URL, column 6/)
  assert.match(html, /Probe test<\/strong>[^<]+Fields not used: Content/)
  assert.match(html, /sanitize\?<\/strong>[^<]+Fields not used: Feedback, &lt;b&gt;Imported label&lt;\/b&gt;/)
  assert.match(html, /Store the probe in its ___\.<\/strong>[^<]+Fields not used: Correct/)
  const approval = html.match(/name="approval" value="([\w.-]+)"/)?.[1]
  assert.ok(approval)
  const tampered = `${approval[0] === 'A' ? 'B' : 'A'}${approval.slice(1)}`
  assert.equal((await apply(tampered)).status, 409)
  assert.equal((await apply(approval, people.reviewer)).status, 403)
  assert.equal((await apply(approval, await h.signIn(h.vars.OWNER_EMAIL))).status, 409, 'approval belongs to the reviewing session')
  assert.deepEqual(await snapshot(), before, 'previews and refused approvals write no courses, history, import jobs or audit events')

  await h.api('person.roles', people.owner, {member: ids.reviewer, roles: ['learner']})
  assert.equal((await apply(approval)).status, 409, 'a reviewer removed after preview cannot receive a new import')
  assert.deepEqual(await h.api('courses', people.owner), before[0])
  await h.api('person.roles', people.owner, {member: ids.reviewer, roles: ['reviewer', 'learner']})

  const [first, concurrent] = await Promise.all([apply(approval), apply(approval)])
  assert.equal(first.status, 303)
  assert.equal(concurrent.status, 303)
  const location = first.headers.get('location')
  assert.equal(concurrent.headers.get('location'), location)
  assert.equal((await h.raw(location, {cookie: people.owner})).status, 200)
  const course = location.split('/').at(-1)
  assert.deepEqual((await h.api('courses', people.owner)).filter(item => item.title === title).map(item => item.id), [course])
  assert.deepEqual((await h.api('audit?q=course.import.talentlms', people.owner)).events.map(event => event.subject), [course])
  const { draft, draftVersion, publishedRevision } = await h.api(`courses/${course}`, people.owner)
  assert.equal(publishedRevision, null)
  assert.deepEqual(draft.lessons.map(lesson => [lesson.title, lesson.body]), [['Clean equipment', 'Rinse the probe, then sanitize it.'], ['Storage checklist', '']])
  assert.deepEqual(draft.questions.map(question => question.kind ?? 'choice'), ['choice', 'blank', 'order', 'match', 'text'])
  assert.equal((await h.api('course.submit', people.owner, {course, draftVersion}, 400)).error, 'talentlms_outline_needs_content')
  const saved = await h.api('course.lesson', people.owner, {course, draftVersion, lesson: draft.lessons[1].id, title: 'Storage checklist', body: 'Dry the probe before returning it to its case.'})
  await h.api('person.roles', people.owner, {member: ids.reviewer, roles: ['learner']})
  assert.equal((await apply(approval)).headers.get('location'), location, 'replay reopens the existing draft after reviewer removal')
  await h.api('person.roles', people.owner, {member: ids.reviewer, roles: ['reviewer', 'learner']})
  assert.equal((await h.api(`courses/${course}`, people.owner)).draftVersion, saved.draftVersion, 'replay preserves owner edits')
  const assessed = await h.api('course.assessment', people.owner, {course, draftVersion: saved.draftVersion, passPercent: 100, maxAttempts: 1, assessor: ids.manager})
  const revision = await h.api('course.submit', people.owner, {course, draftVersion: assessed.draftVersion})
  await h.api('revision.decide', people.reviewer, {revision: revision.id, decision: 'publish'}, 403)
  await publish(revision.id)

  const {created: [assignment]} = await h.api('assignment.create', people.owner, {course, learners: [ids.lee], dueDate: '2030-03-01'})
  const readAssignment = () => h.api(`assignments/${assignment}`, people.lee)
  for (const lesson of (await readAssignment()).lessons) await h.api('lesson.complete', people.lee, {assignment, lesson: lesson.id})
  const [choice, blank, order, match, written] = (await readAssignment()).quiz.questions.map(question => `q_${question.id}`)
  const attempt = await h.api('quiz.submit', people.lee, {assignment, [choice]: ['1'], [`${blank}_0`]: 'sleeve',
    [`${order}_0`]: '0', [`${order}_1`]: '1', [`${match}_0`]: '0', [`${match}_1`]: '1', [written]: 'Drying prevents contamination.'})
  assert.equal(attempt.pending, true)
  await h.api('quiz.grade', people.manager, {attempt: attempt.id, [`points_${written.slice(2)}`]: 2, note: 'Explains contamination.'})
  const passed = await h.api(`attempts/${attempt.id}`, people.lee)
  assert.equal(passed.passed, 1)
  assert.ok(passed.responses.every(row => row.points === row.weight))
  const done = await readAssignment()
  assert.equal(done.assignment.status, 'completed')
  assert.equal(done.completion.method, 'assessed')
}
