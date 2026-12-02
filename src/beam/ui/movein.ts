// Original exports, reviewed retained plans, and one shared import history.
import type { Bindings } from '../../auth.server'
import { requireOwner, type Actor } from '../actor'
import { importCourseReviewers, listCourses } from '../courses'
import { BeamError, insist } from '../core'
import type { Input } from '../input'
import { applyTalentLmsCourse, previewTalentLmsCourse } from '../movein/course'
import { doceboReviewEntries, importJobs, importNamespace, importSettings, legacyUndo, trainualNamespace, trainualReview } from '../movein/door'
import { doceboNamespace } from '../movein/docebo'
import { operatorCall } from '../movein/client'
import { importedHistory } from '../movein/talentlms'
import { portalCourseKind, portalEnrollmentKind, talentLmsPortalNamespace } from '../movein/talentlms-portal'
import type { TrainualReportRow } from '../movein/trainual'
import { business, memberNames } from '../people'
import { answerText } from '../question-types'
import { formatDay, usZone } from '../time'
import { backLink, card, count, describeError, field, fileField, form, h, hidden, page, select, when } from './html'

import { doceboImportForm, doceboMatchPreview } from './movein-docebo'

const JOB_STATES: Record<string, string> = {rolling_back: 'Undoing unfinished import', queued: 'Waiting to apply', applying: 'Applying', completed: 'Applied', failed: 'Stopped before finishing', undoing: 'Undoing', undone: 'Undone', rolled_back: 'Rolled back'}
const DATE_FORMATS = [{value: 'DMY', label: 'Day/month/year (31/12/2025)'}, {value: 'MDY', label: 'Month/day/year (12/31/2025)'}, {value: 'YMD', label: 'Year-month-day (2025-12-31)'}]
const US_FIRST = [DATE_FORMATS[1], DATE_FORMATS[0], DATE_FORMATS[2]]
const doorForm = (action: string, fields: ReturnType<typeof hidden>[], label: string) => h`<form method="post" action="/app/import/${action}">${fields}<button type="submit" class="secondary">${label}</button></form>`
const progressRedirect = () => new Response(null, {status: 303, headers: {location: '/app/import', 'cache-control': 'no-store'}})
const sourceField = (source: string) => hidden('source', source)
const selectedSource = (input: Input) => {
  const source = input.text('source', {optional: true, max: 20}) || importNamespace
  insist(source === importNamespace || source === trainualNamespace || source === doceboNamespace || source === talentLmsPortalNamespace, 'unknown_import_source', 400)
  return source
}
const planFields = (job: {planId: string; fingerprint: string; namespace: string}) =>
  [sourceField(job.namespace), hidden('planId', job.planId), hidden('reviewedFingerprint', job.fingerprint)]
const labels: Record<string, string> = {sourceRecords: 'Source records', created: 'Planned additions', updated: 'Planned replacements', unchanged: 'Unchanged records', gone: 'Missing source records', present: 'Present', explained: 'Explained', nativeTargets: 'Native records', conflicts: 'Conflicts or rejected records'}
const label = (key: string) => labels[key] ?? key.replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase())
const counts = (values: Record<string, unknown>) => h`<dl>${Object.entries(values).filter(([, value]) => typeof value === 'number').map(([key, value]) => h`<dt>${label(key)}</dt><dd>${String(value)}</dd>`)}</dl>`
const recordLabel = (kind: string, id: string) => `${kind.replaceAll('-', ' ')} · ${id}`
const receiptRows = (rows: any[]) => h`<ul>${rows.map((row: any) => h`<li class="import-records">${recordLabel(row.kind, row.sourceId)} — ${row.status}${row.reason ? h`: ${row.reason}` : ''}${row.conflicts?.length ? h`<ul>${row.conflicts.map((conflict: string) => h`<li class="import-records">Changed native record: ${conflict}</li>`)}</ul>` : ''}</li>`)}</ul>`
const reconcileDetails = (result: any) => card('Reconciliation', h`${counts(result.counts)}${result.accounts ? h`<h3>Learner accounts</h3>${counts(result.accounts)}` : ''}${receiptRows(result.sourceIds)}${result.retainedFromPrevious?.length ? h`<details><summary>Retained from earlier workbooks (${result.retainedFromPrevious.length})</summary>${receiptRows(result.retainedFromPrevious)}</details>` : ''}<details><summary>Reviewed source identity</summary><p class="import-records">Fingerprint: ${result.fingerprint}</p><p class="import-records">Original bundle SHA-256: ${result.bundleSha256}</p></details>`)

async function trainualPreview(env: Bindings, actor: Actor, planId: string, fingerprint: string) {
  const [entries, names] = await Promise.all([trainualReview(env, actor, planId, fingerprint), memberNames(env)])
  const extraColumns = new Set<string>()
  let unmatched = 0
  const rows = entries.map(entry => {
    const row = entry.source.payload as unknown as TrainualReportRow
    for (const column of row.extraColumns ?? []) extraColumns.add(column.label)
    const number = entry.source.location?.pointer?.split('/').at(-1)
    if ('rejection' in row) return h`<li>Row ${number} · ${entry.rejection ?? row.rejection}</li>`
    const completion = row.completion
    if (!completion.member && !entry.rejection) unmatched++
    const match = completion.member ? `Matched to ${names.get(completion.member) ?? 'Beam member'}` : 'No matching Beam work email'
    return h`<li class="import-records">Row ${number} · ${completion.sourceCourseName} · ${completion.email} · Completed ${completion.reportedCompletionDate}
      ${completion.reportedDueDate ? h` · Due ${completion.reportedDueDate}` : ''} · ${completion.score} · ${entry.rejection ?? match}</li>`
  })
  return {
    unmatched,
    details: card('Trainual report rows', h`
      <p>Matched completions become Trainual history. Unmatched completions stay in the owner’s history. Previous records absent from this report are retained.</p>
      ${extraColumns.size ? h`<p>Columns kept only with the retained report and review plan include ${[...extraColumns].join(', ')}.</p>` : ''}
      <ul>${rows}</ul>
      <p>Course content and certificates move separately.</p>`),
  }
}

export async function importPage(env: Bindings, actor: Actor, url: URL) {
  requireOwner(actor)
  const [jobs, history, names, settings, courses, reviewers] = await Promise.all([importJobs(env, actor), importedHistory(env, actor), memberNames(env), importSettings(env, actor), listCourses(env), importCourseReviewers(env)])
  const uploads = [1, 2, 3].map(slot => h`<fieldset><legend>Course report ${slot} (.xlsx)</legend>${field('TalentLMS course ID', `report${slot}Course`, {required: false})}${fileField('Report file', `report${slot}`, {accept: '.xlsx'})}${select('Beam course that replaces it (optional)', `report${slot}Mapping`, courses.map(course => ({value: course.id, label: course.title})), '', {required: false, blank: 'Not mapped'})}</fieldset>`)
  const zone = actor.business ? (await business(env))!.timezone : 'UTC'
  const uploadStatus = h`<p data-import-progress role="status" aria-live="polite"></p><noscript><p>Enable JavaScript to upload files in bounded parts.</p></noscript>`
  const body = h`<h1>Move in</h1><p class="lede">Bring training history into Beam or import a TalentLMS course as an editable draft. Preview each import before applying it. Imported completions remain linked to their source and separate from current assignments.</p>
${courseImportForm(actor, reviewers)}
<section class="card settings"><h2>TalentLMS portal workbook</h2><p>In TalentLMS, go to Account &amp; Settings → Import - Export and download the Excel export. Eligible learners keep their access status and receive no invitations. Catalog metadata and enrollments are kept as TalentLMS history.</p><form method="post" action="/app/import/preview" data-import-upload="${talentLmsPortalNamespace}">${sourceField(talentLmsPortalNamespace)}${fileField('TalentLMS portal export (.xlsx)', talentLmsPortalNamespace + 'Report', {required: true, accept: '.xlsx'})}<label><input type="checkbox" name="catchup" value="true"> Compare with the previous portal export</label><button type="submit">Preview portal workbook</button>${uploadStatus}</form></section>
<section class="card settings"><h2>TalentLMS course reports</h2><form method="post" action="/app/import/preview" data-import-upload="${importNamespace}">${sourceField(importNamespace)}${fileField('Course list (.csv)', 'courseList', {required: true, accept: '.csv'})}${uploads}${select('Dates in these files', 'dateFormat', usZone(zone) ? US_FIRST : DATE_FORMATS, usZone(zone) ? 'MDY' : 'DMY')}<label><input type="checkbox" name="catchup" value="true"> Update the previous TalentLMS import with this export</label><button type="submit">Preview import</button>${uploadStatus}</form></section>
<section class="card settings"><h2>Move in from Trainual</h2><p>In Trainual, open Reports → Content report, choose a subject, then select By user → Download .csv.</p><form method="post" action="/app/import/preview" data-import-upload="${trainualNamespace}">${sourceField(trainualNamespace)}${fileField('Trainual By user report (.csv)', 'trainualReport', {required: true, accept: '.csv'})}<label><input type="checkbox" name="catchup" value="true"> Add a new report to the previous Trainual import</label><button type="submit">Preview Trainual import</button>${uploadStatus}</form></section>
${doceboImportForm()}
${card('Imports', jobs.length ? h`<ul class="rows">${jobs.map(job => h`<li class="row"><span class="row-text"><span class="row-title">Imported ${when(job.appliedAt, zone)}</span><span class="row-meta">${JOB_STATES[job.state] ?? job.state} · ${count(job.effects)} source records · ${job.namespace === trainualNamespace ? h`Trainual · ` : ''}${job.caption}${job.failureCode ? h` · ${job.failureCode}` : ''}${job.retained.length ? h` · ${count(job.retained.length)} kept after undo` : ''}</span>${!job.legacy && ['queued', 'applying'].includes(job.state) ? doorForm('apply', planFields(job), 'Continue reviewed import') : ''}${job.legacy ? (!['undone', 'rolled_back'].includes(job.state) ? doorForm('undo', [hidden('legacyJobId', job.id)], ['undoing', 'rolling_back'].includes(job.state) ? 'Continue undo' : 'Undo legacy import') : '') : (['completed', 'failed', 'undoing'].includes(job.state) ? doorForm('undo', [sourceField(job.namespace), hidden('planId', job.planId)], job.state === 'undoing' ? 'Continue undo' : 'Undo this import') : '')}${job.namespace === talentLmsPortalNamespace && job.state === 'completed' ? doorForm('activate-people', planFields(job), 'Provision reviewed learners') : ''}${!job.legacy && job.state === 'completed' ? doorForm('reconcile', [sourceField(job.namespace), hidden('planId', job.planId)], 'Check native records') : ''}</span></li>`)}</ul>` : h`<p class="muted">No imports yet.</p>`)}
${card('Business imports', h`<p>Business grants are ${settings.enabled ? 'enabled' : 'disabled'}. Your own imports and undo remain available.</p>${form('import.settings', '/app/import', [hidden('enabled', settings.enabled ? 'false' : 'true')], settings.enabled ? 'Disable Business imports' : 'Enable Business imports', {secondary: true})}${form('import.settings', '/app/import', [hidden('enabled', settings.enabled ? 'true' : 'false'), field('Key ID to revoke permanently', 'revokeKey')], 'Revoke key', {secondary: true})}<p class="muted">Revoked keys stay revoked when imports are enabled again.${!settings.configured ? ' A trusted Business key ring has not been configured.' : ''}</p><p>Revoked keys: ${settings.revokedKeys.join(', ') || 'none'}.</p>`)}
${history.some(row => row.kind === portalCourseKind) ? card('TalentLMS course inventory', h`<ul class="rows">${history.filter(row => row.kind === portalCourseKind).map(row => h`<li><details><summary>${row.name} · ${row.code} · ${row.active === 'NO' ? 'Inactive' : row.active}</summary><dl>${row.fields.filter((field: {value: string}) => field.value).map((field: {label: string; value: string}) => h`<dt>${field.label}</dt><dd class="import-records">${field.value}</dd>`)}</dl></details></li>`)}</ul>`) : ''}
${history.some(row => row.kind === portalEnrollmentKind) ? card('TalentLMS enrollment history', h`<ul class="rows">${history.filter(row => row.kind === portalEnrollmentKind).map(row => h`<li><a href="/app/records/${row.member}">${row.name}</a> · ${row.sourceCourseName} · ${row.reportedStatus}</li>`)}</ul>`) : ''}
${card('Imported history', h`<ul class="rows">${history.filter(row => row.kind === 'completion').map(row => h`<li class="row"><span class="row-text"><span class="row-title">${row.name || row.email} — ${row.sourceCourseName}</span><span class="row-meta">completed ${formatDay(row.completedOn)} <span class="tag">${row.source} history</span>${row.member ? '' : h` <span class="tag">no matching person</span>`}${row.reportedCompletionDate ? h` · Reported time ${row.reportedCompletionDate}${row.score ? h` · Score ${row.score}` : ''}` : ''}${row.accepted ? h` <span class="tag">reviewed by ${names.get(row.accepted.by)}</span>` : ''}</span>${row.accepted ? '' : form('history.accept', '/app/import', [hidden('history', row.id), field('Review note', 'note')], 'Mark reviewed', {secondary: true})}</span></li>`)}</ul>${history.length ? '' : h`<p class="muted">Nothing imported.</p>`}`)}`
  const response = page('Move in', actor, body, {current: '/app/import', url, script: '/app/import/client.js'})
  response.headers.set('Content-Security-Policy', response.headers.get('Content-Security-Policy') + "; connect-src 'self'")
  return response
}

function courseImportForm(actor: Actor, reviewers: { id: string; name: string }[]) {
  return card('Import a course and quiz', h`<p>Upload one TalentLMS unit list CSV and the questions for one test. A text unit without lesson content becomes an outline you can fill in before review.</p>
<details><summary>Prepare your files</summary>
<p>Prepare a UTF-8 CSV from the TalentLMS course editor’s unit list, in course order. Use the headers <code>Unit Name,Type,Content</code>. Content is optional and takes plain lesson text.</p>
<p>You can preview the printed test PDF for reference. To build a quiz, use the original GIFT or Aiken question file or copy questions and their verified answers into a UTF-8 CSV. TalentLMS’s printed test omits the answer key. <a href="https://help.talentlms.com/hc/en-us/articles/9652304042780-How-to-print-or-export-a-test-in-TalentLMS">TalentLMS test export instructions</a></p>
<p>Use CSV headers <code>Question,Type,Answers,Correct,Points</code>. In Answers, enter multiple-choice options or ordering items one per line with no empty lines. For fill the gaps, use one line per blank and separate accepted variants with <code>|</code>. For match the pairs, use one <code>left = right</code> pair per line. For free text, enter grading guidance. Quote cells with commas or line breaks. For multiple choice, enter the 1-based correct option numbers in Correct. Points is optional.</p></details>
<form method="post" action="/app/import/course/preview" enctype="multipart/form-data">
${field('Course title', 'title')}${select('Reviewer', 'reviewer', reviewers.map(person => ({value: person.id, label: person.name})), actor.id)}
${fileField('TalentLMS unit list (.csv)', 'units', {required: true, accept: '.csv'})}
${field('Test unit name', 'testName', {required: false, hint: 'Enter the exact name when the unit list contains more than one test.'})}
${select('Question file format', 'questionFormat', [{value: 'csv', label: 'CSV with answer key'}, {value: 'gift', label: 'GIFT'}, {value: 'aiken', label: 'Aiken'}, {value: 'pdf', label: 'Printed test PDF (preview only)'}])}
${fileField('Test question file', 'questions', {required: true, accept: '.csv,.gift,.txt,.pdf'})}
${field('Pass percentage', 'passPercent', {type: 'number', value: 100})}${field('Maximum attempts', 'maxAttempts', {type: 'number', value: 1})}
<button type="submit">Preview course and quiz</button></form>`)
}

export async function courseImportPage(env: Bindings, actor: Actor, input: Input, url: URL, action: string) {
  const back = backLink('/app/import', 'Move in')
  try {
    if (action === 'apply') {
      const result = await applyTalentLmsCourse(env, actor, input)
      return new Response(null, {status: 303, headers: {location: `/app/courses/${result.id}`, 'cache-control': 'no-store'}})
    }
    const preview = await previewTalentLmsCourse(env, actor, input)
    const list = (rows: typeof preview.questions) => h`<ul>${rows.map(row => h`<li><strong>${row.label}</strong> — ${row.outcome}${row.reference ? h`<details><summary>Extracted text</summary><pre class="import-records">${row.reference}</pre></details>` : ''}</li>`)}</ul>`
    const approval = preview.issue ? h`<p role="alert">${preview.issue}</p>` : doorForm('course/apply', [hidden('approval', preview.approval)], 'Approve and create draft')
    const body = h`${back}<h1>Course and quiz import preview</h1><p class="subtitle">Nothing has been saved. Review the draft and the rows that need follow-up.</p>
${card(preview.draft.title, h`<p>${count(preview.draft.lessons.length)} lessons · ${count(preview.draft.questions.length)} quiz questions · Reviewer: ${preview.reviewer}</p><p>${preview.draft.passPercent}% to pass · ${preview.draft.maxAttempts} maximum attempts</p>${preview.draft.lessons.length === 0 ? h`<p>Add at least one lesson before submitting this draft for review.</p>` : ''}${preview.draft.questions.some(question => question.kind === 'text') ? h`<p>Name an assessor for written answers in the course editor before submitting for review.</p>` : ''}`)}
${card('Unit rows', list(preview.units))}${card('Question rows', list(preview.questions))}
${card('Draft content', h`${preview.draft.lessons.filter(lesson => lesson.body).map(lesson => h`<details><summary>${lesson.title}</summary><p>${lesson.body}</p></details>`)}${preview.draft.questions.map(question => h`<details><summary>${question.prompt}</summary><pre>${answerText(question)}</pre></details>`)}`)}
${card('Owner approval', h`<p>Approval creates an editable draft. Submit it for human review when it is ready to publish.</p>${approval}`)}`
    return page('Course and quiz import preview', actor, body, {current: '/app/import', url})
  } catch (error) {
    if (!(error instanceof BeamError) || error.status >= 500) throw error
    return page('Course import stopped', actor, h`${back}<h1>Course import stopped</h1><p>${describeError(error.code)}</p>`, {status: error.status, current: '/app/import', url})
  }
}

export async function previewPage(env: Bindings, actor: Actor, input: Input, url: URL, request: Request) {
  requireOwner(actor)
  const requestedSource = selectedSource(input)
  let preview: Awaited<ReturnType<typeof operatorCall>>
  try {
    preview = await operatorCall(env, request, 'plan', {uploadId: input.text('uploadId', {max: 100}), ...(input.flag('catchup') ? {catchup: true} : {})})
  } catch (error) {
    if (requestedSource !== trainualNamespace || !(error instanceof BeamError) || !['source_raw_reader_failed', 'source_erased'].includes(error.code)) throw error
    const guidance = error.code === 'source_erased'
      ? 'Beam removed this upload because it contains an erased identity. Exclude that person from the Trainual report before uploading again.'
      : 'Upload the original UTF-8 CSV from Reports → Content report → By user. The header must include subject title, user email, completion score and date completed.'
    return page('Trainual report could not be read', actor, h`
      ${backLink('/app/import', 'Move in')}<h1>Trainual report could not be read</h1>
      <p>${guidance}</p>`, {status: error.status, current: '/app/import', url})
  }
  const source = preview.namespace
  const portal = source === talentLmsPortalNamespace
  const docebo = source === doceboNamespace
    ? doceboMatchPreview(await doceboReviewEntries(env, actor, preview.planId, preview.fingerprint), await memberNames(env))
    : ''
  const trainual = source === trainualNamespace ? await trainualPreview(env, actor, preview.planId, preview.fingerprint) : null
  const summary = trainual ? {...preview.summary, 'Unmatched people rows': trainual.unmatched} : preview.summary
  const body = h`${backLink('/app/import', 'Move in')}<h1>Import preview</h1><p class="subtitle"><mark class="hl">No native records have been written. Original files and this plan are retained for review.</mark></p>
${card('Summary', counts(summary))}
${docebo}
${trainual?.details ?? h`
${card('Differences', h`<dl>${Object.entries(preview.differences as Record<string, string[]>).map(([key, values]) => h`<dt>${label(key)}</dt><dd>${values.length}${values.length ? h`<ul>${values.map(value => h`<li class="import-records">${value}</li>`)}</ul>` : ''}</dd>`)}</dl>`)}
${card('Gaps', h`<p>${portal ? 'Provision reviewed learners after applying the workbook. Learners receive no invitations. Review held rows and fields below. Catalog and enrollment evidence is historical. Published course materials, live assignments and certificate files need separate review.' : docebo ? 'The Docebo report imports matched, dated completions. The preview lists excluded enrollments and columns kept only in the original. Course materials, certificates and Beam course mappings are outside this import.' : 'Progress, duplicate completions and non-completion timeline events remain explained omissions. Unmatched people remain unresolved history. Certificate files and course content move separately. Courses without reports carry no completions.'}</p>`)}`}
${!trainual || preview.diagnostics.length ? card('Rejections and diagnostics', h`<ul>${!trainual ? preview.rejected.map((row: any) => h`<li class="import-records">${row.sourceId}: ${row.reason}</li>`) : ''}${preview.diagnostics.map((row: any) => h`<li class="import-records">${row.severity}: ${row.message}${row.location?.pointer ? h` · ${row.location.pointer}` : ''}</li>`)}</ul>${!preview.rejected.length && !preview.diagnostics.length ? h`<p>No rejected rows or parser diagnostics.</p>` : ''}`) : ''}
${card('2. Apply', h`<p>Review the counts, rejections and differences above. Apply uses exactly this retained plan and fingerprint.${portal ? ' Undo preserves provisioned accounts. Manage their access in People.' : ''}</p>${doorForm('apply', [sourceField(source), hidden('planId', preview.planId), hidden('reviewedFingerprint', preview.fingerprint)], 'Apply reviewed import')}${doorForm('undo', [sourceField(source), hidden('planId', preview.planId)], 'Discard this plan')}`)}`
  return page('Import preview', actor, body, {current: '/app/import', url})
}

export async function importProgressPage(env: Bindings, actor: Actor, input: Input, url: URL, request: Request, action: string) {
  requireOwner(actor)
  insist(['apply', 'reconcile', 'undo', 'activate-people'].includes(action), 'not_found', 404)
  if (input.has('legacyJobId')) {
    insist(action === 'undo' && !input.has('planId') && !input.has('reviewedFingerprint'), 'legacy_import_undo_only', 400)
    const legacyJobId = input.text('legacyJobId', {max: 100})
    await legacyUndo(env, actor, legacyJobId)
    return progressRedirect()
  }
  const planId = input.text('planId', {max: 100})
  const activation = action === 'activate-people'
  const reviewedFingerprint = action === 'apply' || activation ? input.text('reviewedFingerprint', {max: 64}) : undefined
  const offset = activation ? Number(input.text('offset', {optional: true, max: 7}) || '0') : undefined
  const result = await operatorCall(env, request, action, {planId, reviewedFingerprint, offset})
  if (activation) return page('Provision reviewed learners', actor, h`${backLink('/app/import', 'Move in')}<h1>Provision reviewed learners</h1>
<p>${count(result.people.filter((person: {status: string}) => person.status === 'present').length)} reviewed learner accounts are present in this batch.</p>
<ul>${result.people.filter((person: {status: string}) => person.status === 'held').map((person: {id: string; reason: string}) => h`<li>${person.id} · ${person.reason}</li>`)}</ul>
${result.nextOffset === null ? doorForm('reconcile', [sourceField(result.namespace), hidden('planId', planId)], 'Check native records')
  : doorForm('activate-people', [sourceField(result.namespace), hidden('planId', planId), hidden('reviewedFingerprint', reviewedFingerprint!), hidden('offset', result.nextOffset)], 'Provision next batch')}`,
  {current: '/app/import', url})
  // The imports list reads the retained job state and offers Continue for a
  // bounded job. Reloading it must never replay apply or undo.
  if (action !== 'reconcile') return progressRedirect()
  return page('Native record check', actor, h`${backLink('/app/import', 'Move in')}<h1>Native record check</h1><p>${result.ok ? 'All source records are present or explained.' : 'Some native records differ from the import.'}</p>${reconcileDetails(result)}`, {current: '/app/import', url})
}
