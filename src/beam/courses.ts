import { assertMicrosoftSources, assertMicrosoftRevision } from './microsoft/rights'
import { normaliseSequence, revisionSequence, type Sequence } from './microlearning'
import { packageRecord, revisionPackages } from './packages/catalog'
import { alternativeFor, scormAlternatives, type ScormAlternative } from './packages/alternatives'
import { revisionXapi } from './packages/xapi-catalog'
import { markLocaleSourceChange } from './course-locales'
// Flow 3: editable courses with one version-checked draft; submission freezes
// an immutable revision that only the course's named reviewer can publish.
import type { Bindings } from '../auth.server'
import { requireOwner, type Actor } from './actor'
import type { D1Sql } from '../modules/import-kit/src/d1/index'
import { prepareRefreshers, reassignAfterPublish } from './assignments'
import { BeamError, all, auditVia, commit, insist, newId, now, one, sha256Hex, stmt, type Row } from './core'
import type { Input } from './input'
import { newCourseUnit, requireCourseRole } from './units'
import { courseAccess } from './course-access'
import { courseUpkeep } from './upkeep'
import { retrainAfterPublish } from './impact'
import { normaliseBlocks, type Block } from './media'

export interface Lesson { id: string; title: string; body: string; sources: string[]; blocks?: Block[] }
import { normaliseQuestion, questionFromInput, type Question } from './question-types'
export type { Question } from './question-types'
export interface Draft {
  sequence?: Sequence
  packages?: string[]
  scormAlternatives?: ScormAlternative[]
  xapiActivities?: string[]
  title: string
  summary: string
  lessons: Lesson[]
  questions: Question[]
  passPercent: number | null
  maxAttempts: number | null
  /** LEARN-018: an optional limit in minutes on the quiz; older drafts have none. */
  timeLimitMinutes?: number | null
  practical: { instructions: string; assessor: string; checklist?: string[] } | null
  /** LIVE-003: the share (1-100%) of a session's scheduled minutes a learner must attend; older drafts have none. */
  attendancePercent?: number | null
  /** LEARN-001: `questions` is the course's bank; each attempt asks `drawCount` of them at random (null: all), in a
   * shuffled order when `shuffle` is set. */
  drawCount?: number | null
  shuffle?: boolean
  /** When learners see which questions they got right: with each attempt, only once they passed or have no attempts
   * left, or never (score only). */
  feedback?: Feedback
  /** The named assessor of written answers when there is no practical (a practical's assessor grades both). */
  assessor?: string | null
  /** The satisfaction survey: never part of passing or completion. */
  survey?: SurveyQuestion[]
}
export type Feedback = 'attempt' | 'final' | 'score'
export const FEEDBACK: Feedback[] = ['attempt', 'final', 'score']
export interface SurveyQuestion { id: string; kind: 'rating' | 'text'; prompt: string }

export const emptyDraft = (title: string, summary: string): Draft => ({ title, summary, lessons: [], questions: [], passPercent: null, maxAttempts: null, timeLimitMinutes: null, practical: null, attendancePercent: null, drawCount: null, shuffle: false, feedback: 'attempt', assessor: null, survey: [] })

export const readCourseFolder = (input: Input) => input.text('folder', { optional: true, max: 80 }) || null

export async function createCourse(env: Bindings, actor: Actor, input: Input) {
  const unit = await newCourseUnit(env, actor, input)
  const title = input.text('title', { max: 160 })
  const summary = input.text('summary', { max: 1000, optional: true })
  const reviewer = input.text('reviewer')
  const folder = readCourseFolder(input)
  insist(await one(env, 'SELECT 1 FROM beam_members WHERE id = ?', reviewer), 'reviewer_not_found', 404)
  const id = newId()
  await commit(env, [stmt(env, 'INSERT INTO beam_courses (id, title, reviewer_id, created_by, created_at, draft_json, draft_version, unit_id, folder) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)', id, title, reviewer, actor.id, now(), JSON.stringify(emptyDraft(title, summary)), unit, folder)], { actor, action: 'course.create', subject: id, detail: { title, reviewer, folder } })
  return { id, draftVersion: 1 }
}

const importReviewerQuery = `FROM beam_members m JOIN oa_operators o ON o.id=m.operator_id
  WHERE o.status IN ('active', 'invited') AND m.employment<>'terminated' AND m.erasure_pending=0 AND m.erased_at IS NULL
  AND (o.role='owner' OR EXISTS(SELECT 1 FROM beam_member_roles r WHERE r.member_id=m.id AND r.role='reviewer'))`

export const importCourseReviewers = (env: Bindings) => all<{ id: string; name: string }>(env,
  `SELECT m.id, m.name ${importReviewerQuery} ORDER BY m.name`)

/** Create the exact approved TalentLMS draft once, even when approval posts overlap. */
export async function createImportedCourse(env: Bindings, actor: Actor, proposed: Draft, reviewer: string, fingerprint: string, authority: D1Sql) {
  requireOwner(actor)
  const id = `talentlms-${fingerprint}`
  const draft = await normaliseDraft(env, proposed, id)
  const params = authority.params ?? []
  const [insert] = await env.DB.batch([
    stmt(env, `INSERT INTO beam_courses (id, title, reviewer_id, created_by, created_at, draft_json, draft_version)
      SELECT ?, ?, ?, ?, ?, ?, 1 WHERE (${authority.sql}) AND EXISTS(SELECT 1 ${importReviewerQuery} AND m.id=?)
      ON CONFLICT(id) DO NOTHING`, id, draft.title, reviewer, actor.id, now(), JSON.stringify(draft), ...params, reviewer),
    stmt(env, `INSERT INTO beam_audit (at, actor, action, subject, detail, via)
      SELECT ?, ?, 'course.import.talentlms', ?, ?, ? WHERE changes() = 1`, now(), actor.id, id,
    JSON.stringify({ reviewer, fingerprint, lessons: draft.lessons.length, questions: draft.questions.length }), auditVia(actor)),
  ])
  if (insert.meta.changes === 1) return { id, replayed: false }
  const replay = await one<{ present: number }>(env, `SELECT EXISTS(SELECT 1 FROM beam_courses WHERE id=?) AS present WHERE (${authority.sql})`, id, ...params)
  insist(replay, 'owner_required', 403)
  insist(replay.present, 'talentlms_reviewer_unavailable', 409)
  return { id, replayed: true }
}

export async function loadCourse(env: Bindings, id: string) {
  const course = await one(env, 'SELECT * FROM beam_courses WHERE id = ?', id)
  insist(course, 'course_not_found', 404)
  await assertMicrosoftSources(env, JSON.parse(course.draft_json))
  return { ...course, draft: JSON.parse(course.draft_json) as Draft } as Row & { draft: Draft }
}

/** Validates a complete draft, as edited in the UI or proposed through the API. */
export async function normaliseDraft(env: Bindings, value: unknown, course: string, { admit = true } = {}): Promise<Draft> {
  insist(value && typeof value === 'object', 'invalid_draft')
  await assertMicrosoftSources(env, value)
  const draft = value as Draft
  insist(typeof draft.title === 'string' && draft.title.trim().length > 0 && draft.title.length <= 160, 'invalid_draft_title')
  insist(typeof draft.summary === 'string' && draft.summary.length <= 1000, 'invalid_draft_summary')
  insist(Array.isArray(draft.lessons) && draft.lessons.length <= 60 && Array.isArray(draft.questions) && draft.questions.length <= 60, 'invalid_draft_shape')
  const lessons: Lesson[] = []
  for (const lesson of draft.lessons) {
    insist(lesson && typeof lesson.title === 'string' && lesson.title.trim() && lesson.title.length <= 160 && typeof lesson.body === 'string' && lesson.body.length <= 50_000 && Array.isArray(lesson.sources), 'invalid_lesson')
    const blocks = await normaliseBlocks(env, lesson.blocks, { admit, course })
    const sources = [...new Set([...lesson.sources, ...blocks.flatMap(block => [block.source, block.captions?.source].filter((source): source is string => !!source))])]
    for (const version of sources) insist(typeof version === 'string' && await one(env, `SELECT 1 FROM beam_source_versions v JOIN beam_sources s ON s.id=v.source_id WHERE v.id=? AND s.erased_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM beam_erasure_jobs e WHERE e.kind='source' AND e.subject_id=s.id AND e.state!='complete')`, version), 'source_version_not_found', 404)
    lessons.push({ ...(blocks.length ? { blocks } : {}), id: typeof lesson.id === 'string' && lesson.id ? lesson.id : newId(), title: lesson.title.trim(), body: lesson.body, sources })
  }
  const packages = draft.packages ?? []
  insist(Array.isArray(packages) && packages.length <= 20 && packages.every(id => typeof id === 'string'), 'invalid_packages')
  const packageRecords = new Map<string, Awaited<ReturnType<typeof packageRecord>>>()
  for (const id of new Set(packages)) {
    const pkg = await packageRecord(env, id)
    insist(pkg.course_id === course, 'package_course_mismatch', 403)
    packageRecords.set(id, pkg)
  }
  const alternatives: ScormAlternative[] = []
  const proposedAlternatives = draft.scormAlternatives ?? []
  insist(Array.isArray(proposedAlternatives) && proposedAlternatives.length <= 60, 'invalid_scorm_alternatives')
  for (const alternative of proposedAlternatives) {
    insist(alternative && typeof alternative.package === 'string' && typeof alternative.sco === 'string'
      && typeof alternative.barrier === 'string' && alternative.barrier.trim() && alternative.barrier.length <= 1000
      && Array.isArray(alternative.lessons) && alternative.lessons.length <= lessons.length, 'invalid_scorm_alternative')
    const pkg = packageRecords.get(alternative.package)
    insist(pkg && pkg.standard !== 'cmi5' && pkg.manifest.scos.some(sco => sco.id === alternative.sco), 'scorm_activity_not_in_draft')
    insist(!alternativeFor(alternatives, alternative.package, alternative.sco), 'duplicate_scorm_alternative')
    const ids = [...new Set(alternative.lessons)]
    insist(ids.every(id => lessons.filter(lesson => lesson.id === id).length === 1), 'alternative_lesson_not_in_draft')
    alternatives.push({ package: alternative.package, sco: alternative.sco, barrier: alternative.barrier.trim(), lessons: ids })
  }
  const xapiActivities = draft.xapiActivities ?? []
  insist(Array.isArray(xapiActivities) && xapiActivities.length <= 20 && xapiActivities.every(id => typeof id === 'string'), 'invalid_xapi_activities')
  for (const id of xapiActivities) insist(await one(env, 'SELECT 1 FROM beam_xapi_activities WHERE id=? AND course_id=?', id, course), 'xapi_activity_course_mismatch', 403)
  const questions: Question[] = []
  for (const question of draft.questions) questions.push(normaliseQuestion(question))
  const passPercent = draft.passPercent === null || draft.passPercent === undefined ? null : draft.passPercent
  const maxAttempts = draft.maxAttempts === null || draft.maxAttempts === undefined ? null : draft.maxAttempts
  insist(passPercent === null || (Number.isInteger(passPercent) && passPercent >= 1 && passPercent <= 100), 'invalid_pass_percent')
  insist(maxAttempts === null || (Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 20), 'invalid_max_attempts')
  const timeLimitMinutes = draft.timeLimitMinutes === null || draft.timeLimitMinutes === undefined ? null : draft.timeLimitMinutes
  insist(timeLimitMinutes === null || (Number.isInteger(timeLimitMinutes) && timeLimitMinutes >= 1 && timeLimitMinutes <= 600), 'invalid_time_limit_minutes')
  const attendancePercent = draft.attendancePercent === null || draft.attendancePercent === undefined ? null : draft.attendancePercent
  insist(attendancePercent === null || (Number.isInteger(attendancePercent) && attendancePercent >= 1 && attendancePercent <= 100), 'invalid_attendance_percent')
  const drawCount = draft.drawCount === null || draft.drawCount === undefined ? null : draft.drawCount
  insist(drawCount === null || (Number.isInteger(drawCount) && drawCount >= 1 && drawCount <= 60), 'invalid_draw_count')
  const feedback = draft.feedback ?? 'attempt'
  insist(FEEDBACK.includes(feedback), 'invalid_feedback')
  const assessor = draft.assessor || null
  insist(assessor === null || (typeof assessor === 'string' && await one(env, 'SELECT 1 FROM beam_members WHERE id = ?', assessor)), 'assessor_not_found', 404)
  insist(draft.survey === undefined || (Array.isArray(draft.survey) && draft.survey.length <= 10), 'invalid_survey')
  const survey = (draft.survey ?? []).map(item => {
    insist(item && (item.kind === 'rating' || item.kind === 'text') && typeof item.prompt === 'string' && item.prompt.trim() && item.prompt.length <= 500, 'invalid_survey')
    return { id: typeof item.id === 'string' && item.id ? item.id : newId(), kind: item.kind, prompt: item.prompt.trim() }
  })
  let practical: Draft['practical'] = null
  if (draft.practical) {
    insist(typeof draft.practical.instructions === 'string' && draft.practical.instructions.trim() && draft.practical.instructions.length <= 5000 && typeof draft.practical.assessor === 'string', 'invalid_practical')
    insist(await one(env, 'SELECT 1 FROM beam_members WHERE id = ?', draft.practical.assessor), 'assessor_not_found', 404)
    const items = draft.practical.checklist ?? []
    insist(Array.isArray(items) && items.length <= 20 && items.every(item => typeof item === 'string' && item.trim() && item.length <= 240 && !/[\r\n]/.test(item)), 'invalid_practical_checklist')
    const checklist = items.map(item => item.trim())
    insist(new Set(checklist).size === checklist.length, 'invalid_practical_checklist')
    practical = { instructions: draft.practical.instructions.trim(), assessor: draft.practical.assessor, ...(checklist.length ? { checklist } : {}) }
  }
  const sequence = normaliseSequence(draft.sequence, lessons)
  insist(!sequence?.days.some(day => alternatives.some(alternative => alternative.lessons.includes(day.lesson))), 'alternative_lesson_in_sequence')
  return { ...(sequence ? { sequence } : {}), ...(xapiActivities.length ? { xapiActivities: [...new Set(xapiActivities)] } : {}), ...(packages.length ? { packages: [...new Set(packages)] } : {}), ...(alternatives.length ? { scormAlternatives: alternatives } : {}), title: draft.title.trim(), summary: draft.summary.trim(), lessons, questions, passPercent, maxAttempts, timeLimitMinutes, practical, attendancePercent, drawCount, shuffle: draft.shuffle === true, feedback, assessor: practical ? null : assessor, survey }
}

const toolResources = (draft: Draft) => new Set(draft.lessons.flatMap(lesson => (lesson.blocks ?? []).flatMap(block => block.kind === 'lti' ? [block.resource] : [])))
/** PACK-006: an external-tool block enters a draft only through the owner's lti.attach (`attach`, its resource). Every
 * other change keeps, moves, duplicates or removes the external-tool blocks the draft already has. */
export function keepsTools(before: Draft, after: Draft, attach?: string, xapiAttach: string[] = []) {
  insist((after.xapiActivities ?? []).every(id => xapiAttach.includes(id) || (before.xapiActivities ?? []).includes(id)), 'xapi_attach_required', 403)
  const kept = toolResources(before)
  insist([...toolResources(after)].every(resource => resource === attach || kept.has(resource)), 'lti_attach_required', 403)
}

export async function editDraft(env: Bindings, actor: Actor, input: Input, action: string, change: (draft: Draft) => void | Promise<void>, detail: Record<string, unknown> = {}, version?: number, attach?: string) {
  await requireCourseRole(env, actor, input.text('course'), 'author')
  const course = await loadCourse(env, input.text('course'))
  const expected = version ?? input.integer('draftVersion', { min: 1, max: 1_000_000 })
  insist(expected === course.draft_version, 'stale_draft', 409, { draftVersion: course.draft_version })
  const before = structuredClone(course.draft)
  await change(course.draft)
  const draft = await normaliseDraft(env, course.draft, course.id, { admit: false })
  const admittedXapi = action === 'xapi.attach' && actor.owner && !actor.agent ? draft.xapiActivities?.slice(-1) ?? []
    : action === 'course.restore' && !actor.agent ? (await all(env, 'SELECT x.activity_id FROM beam_revision_xapi x JOIN beam_course_revisions r ON r.id=x.course_revision_id WHERE r.id=? AND r.course_id=?', input.text('revision'), course.id)).map(row => row.activity_id as string) : []
  keepsTools(before, draft, attach, admittedXapi)
  const sourceIds = JSON.stringify([...new Set(draft.lessons.flatMap(lesson => lesson.sources))])
  const result = await env.DB.batch([
    stmt(env, `UPDATE beam_courses SET draft_json = ?, draft_version = draft_version + 1, title = ? WHERE id = ? AND draft_version = ?
      AND NOT EXISTS(SELECT 1 FROM json_each(?) ref LEFT JOIN beam_source_versions v ON v.id=ref.value LEFT JOIN beam_sources s ON s.id=v.source_id
        WHERE v.id IS NULL OR s.id IS NULL OR s.erased_at IS NOT NULL OR EXISTS(SELECT 1 FROM beam_erasure_jobs e WHERE e.kind='source' AND e.subject_id=s.id AND e.state!='complete'))`, JSON.stringify(draft), draft.title, course.id, expected, sourceIds),
    stmt(env, 'INSERT INTO beam_audit (at, actor, action, subject, detail, via) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1', now(), actor.id, action, course.id, JSON.stringify({ from: expected, ...detail }), auditVia(actor)),
  ])
  insist(result[0].meta.changes === 1, 'stale_draft', 409)
  return { id: course.id, draftVersion: expected! + 1, draft }
}

export const saveDetails = (env: Bindings, actor: Actor, input: Input) => editDraft(env, actor, input, 'course.details', draft => {
  draft.title = input.text('title', { max: 160 })
  draft.summary = input.text('summary', { max: 1000, optional: true })
})

/** AUTHOR-003: a lesson save made from an older draft still applies when that lesson is as its editor saw it (another
 * coauthor changed something else); when someone changed the same lesson meanwhile, both texts are kept as a conflict
 * for a coauthor to resolve (collab.ts). */
export async function saveLesson(env: Bindings, actor: Actor, input: Input, version?: number) {
  let current: number | undefined = version
  const id = input.text('lesson', { optional: true })
  if (current === undefined && id && input.has('base')) {
    await requireCourseRole(env, actor, input.text('course'), 'author')
    const course = await loadCourse(env, input.text('course'))
    const expected = input.integer('draftVersion', { min: 1, max: 1_000_000 })
    if (expected !== course.draft_version) {
      const theirs = course.draft.lessons.find(lesson => lesson.id === id)
      insist(theirs, 'lesson_not_found', 404)
      if (await lessonHash(theirs) !== input.text('base', { max: 64 })) throw new BeamError('lesson_conflict', 409, { conflict: await recordConflict(env, actor, course, theirs, { id, title: input.text('title', { max: 160 }), body: input.text('body', { max: 50_000 }), sources: input.list('sources'), blocks: theirs.blocks }) })
      current = course.draft_version
    }
  }
  return await editDraft(env, actor, input, 'course.lesson', draft => {
    const lesson: Lesson = { id: id || newId(), title: input.text('title', { max: 160 }), body: input.text('body', { max: 50_000 }), sources: input.list('sources') }
    const index = draft.lessons.findIndex(existing => existing.id === lesson.id)
    if (index >= 0) draft.lessons[index] = { ...lesson, blocks: draft.lessons[index].blocks }
    else {
      insist(!input.has('lesson'), 'lesson_not_found', 404)
      draft.lessons.push(lesson)
    }
  }, { lesson: id || null }, current)
}

/** What an editor saw of a lesson, so a later save can tell whether someone changed it meanwhile. */
export const lessonHash = (lesson: Lesson) => sha256Hex(new TextEncoder().encode(JSON.stringify([lesson.title, lesson.body, lesson.sources, lesson.blocks ?? []])))

async function recordConflict(env: Bindings, actor: Actor, course: Row, theirs: Lesson, mine: Lesson) {
  const id = newId()
  await commit(env, [stmt(env, 'INSERT INTO beam_draft_conflicts (id, course_id, lesson_id, author_id, mine_json, theirs_json, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, course.id, theirs.id, actor.id, JSON.stringify(mine), JSON.stringify(theirs), course.draft_version, now())],
    { actor, action: 'course.conflict', subject: course.id, detail: { conflict: id, lesson: theirs.id } })
  return id
}

export const removeLesson = (env: Bindings, actor: Actor, input: Input) => editDraft(env, actor, input, 'course.lesson.remove', draft => {
  const id = input.text('lesson')
  insist(draft.lessons.some(lesson => lesson.id === id), 'lesson_not_found', 404)
  draft.lessons = draft.lessons.filter(lesson => lesson.id !== id)
  for (const alternative of draft.scormAlternatives ?? []) alternative.lessons = alternative.lessons.filter(lesson => lesson !== id)
})

export function saveScormAlternative(env: Bindings, actor: Actor, input: Input) {
  const packageId = input.text('package'), sco = input.text('sco', { max: 1000 })
  return editDraft(env, actor, input, 'package.alternative', draft => {
    const alternatives = draft.scormAlternatives ?? []
    draft.scormAlternatives = alternatives.filter(alternative => alternative.package !== packageId || alternative.sco !== sco)
    if (!input.flag('remove')) {
      draft.scormAlternatives.push({ package: packageId, sco, barrier: input.text('barrier', { max: 1000 }), lessons: input.list('lessons') })
    }
  }, { package: packageId, sco, remove: input.flag('remove') })
}

export const moveLesson = (env: Bindings, actor: Actor, input: Input) => editDraft(env, actor, input, 'course.lesson.move', draft => {
  const index = draft.lessons.findIndex(lesson => lesson.id === input.text('lesson'))
  insist(index >= 0, 'lesson_not_found', 404)
  const target = input.text('direction') === 'up' ? index - 1 : index + 1
  if (target < 0 || target >= draft.lessons.length) return
  ;[draft.lessons[index], draft.lessons[target]] = [draft.lessons[target], draft.lessons[index]]
})

export const saveQuestion = (env: Bindings, actor: Actor, input: Input) => editDraft(env, actor, input, 'course.question', draft => {
  const question = questionFromInput(input)
  const index = draft.questions.findIndex(existing => existing.id === question.id)
  if (index >= 0) draft.questions[index] = question
  else {
    insist(!input.has('question'), 'question_not_found', 404)
    draft.questions.push(question)
  }
})

export const removeQuestion = (env: Bindings, actor: Actor, input: Input) => editDraft(env, actor, input, 'course.question.remove', draft => {
  const id = input.text('question')
  insist(draft.questions.some(question => question.id === id), 'question_not_found', 404)
  draft.questions = draft.questions.filter(question => question.id !== id)
})

export const saveAssessment = (env: Bindings, actor: Actor, input: Input) => editDraft(env, actor, input, 'course.assessment', draft => {
  draft.passPercent = input.integer('passPercent', { min: 1, max: 100, optional: true })
  draft.maxAttempts = input.integer('maxAttempts', { min: 1, max: 20, optional: true })
  draft.timeLimitMinutes = input.integer('timeLimitMinutes', { min: 1, max: 600, optional: true })
  const instructions = input.text('practicalInstructions', { max: 5000, optional: true })
  const assessor = input.text('assessor', { optional: true }) || null
  const checklist = input.provided('practicalChecklist')
    ? input.text('practicalChecklist', { max: 5000, optional: true }).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    : instructions ? draft.practical?.checklist ?? [] : []
  insist(instructions || !checklist.length, 'checklist_instructions_required')
  draft.practical = instructions ? { instructions, assessor: input.text('assessor'), ...(checklist.length ? { checklist } : {}) } : null
  draft.assessor = assessor
  // LEARN-001: the bank's draw, its order and when learners see which answers were right.
  draft.drawCount = input.integer('drawCount', { min: 1, max: 60, optional: true })
  draft.shuffle = input.has('shuffle')
  draft.feedback = (input.text('feedback', { optional: true }) || 'attempt') as Feedback
})

/** LEARN-001: the satisfaction survey, one question per line; a line starting `rating:` asks for a 1-5 rating. */
export const saveSurvey = (env: Bindings, actor: Actor, input: Input) => editDraft(env, actor, input, 'course.survey', draft => {
  const lines = (input.text('survey', { max: 6000, optional: true }) ?? '').split('\n').map(line => line.trim()).filter(Boolean)
  const earlier = new Map((draft.survey ?? []).map(item => [`${item.kind}:${item.prompt}`, item.id]))
  draft.survey = lines.map(line => {
    const rating = /^rating:/i.test(line), prompt = rating ? line.slice(7).trim() : line
    const kind = rating ? 'rating' as const : 'text' as const
    return { id: earlier.get(`${kind}:${prompt}`) ?? newId(), kind, prompt }
  })
})

/** LIVE-003: the revision requires attending a session of the course, reviewed and published with it. */
export const saveAttendance = (env: Bindings, actor: Actor, input: Input) => editDraft(env, actor, input, 'course.attendance', draft => {
  draft.attendancePercent = input.integer('attendancePercent', { min: 1, max: 100, optional: true })
})

export async function submitForReview(env: Bindings, actor: Actor, input: Input) {
  await requireCourseRole(env, actor, input.text('course'), 'author')
  const course = await loadCourse(env, input.text('course'))
  insist(input.integer('draftVersion', { min: 1, max: 1_000_000 }) === course.draft_version, 'stale_draft', 409, { draftVersion: course.draft_version })
  const draft = await normaliseDraft(env, course.draft, course.id)
  insist(draft.lessons.length > 0 || draft.packages?.length || draft.xapiActivities?.length, 'lessons_required')
  const alternatives = draft.scormAlternatives ?? []
  if (alternatives.length) {
    insist(alternatives.every(alternative => alternative.lessons.length > 0), 'scorm_alternative_lessons_required')
    insist(draft.questions.length > 0, 'scorm_alternative_quiz_required')
    const alternateLessons = new Set(alternatives.flatMap(alternative => alternative.lessons))
    insist(draft.lessons.every(lesson => !alternateLessons.has(lesson.id) ||
      ((lesson.body.trim() || lesson.blocks?.length) && !lesson.blocks?.some(block => block.kind === 'lti' || block.kind === 'embed'))),
    'scorm_alternative_native_content_required')
  }
  insist(!draft.lessons.some(lesson => lesson.id.startsWith('talentlms-unit-') && !lesson.body.trim() && !lesson.blocks?.length), 'talentlms_outline_needs_content')
  insist(draft.questions.length === 0 || (draft.passPercent !== null && draft.maxAttempts !== null), 'quiz_rules_required')
  insist(!draft.drawCount || draft.drawCount <= draft.questions.length, 'draw_exceeds_bank')
  insist(!draft.drawCount || draft.drawCount >= draft.questions.filter(question => question.always).length, 'draw_below_always_asked')
  // One named assessor grades written answers and practical evidence alike.
  const assessor = draft.practical?.assessor ?? draft.assessor ?? null
  insist(!draft.questions.some(question => question.kind === 'text') || assessor, 'assessor_required')
  insist(!await one(env, "SELECT 1 FROM beam_course_revisions WHERE course_id = ? AND state = 'in_review'", course.id), 'revision_in_review', 409)
  const latest = await one<{ number: number }>(env, 'SELECT MAX(number) AS number FROM beam_course_revisions WHERE course_id = ?', course.id)
  const id = newId(), number = (latest?.number ?? 0) + 1
  const assessed = draft.questions.length > 0 || draft.practical
  const lessonIds = new Map(draft.lessons.map(lesson => [lesson.id, newId()]))
  const reviewedAlternatives = alternatives.length
    ? JSON.stringify(alternatives.map(alternative => ({ ...alternative, lessons: alternative.lessons.map(lesson => lessonIds.get(lesson)!) })))
    : null
  await commit(env, [
    stmt(env, "INSERT INTO beam_course_revisions (id, course_id, number, title, summary, draft_version, state, submitted_by, submitted_at, attendance_percent, survey_json, scorm_alternatives_json) VALUES (?, ?, ?, ?, ?, ?, 'in_review', ?, ?, ?, ?, ?)", id, course.id, number, draft.title, draft.summary, course.draft_version, actor.id, now(), draft.attendancePercent ?? null, draft.survey?.length ? JSON.stringify(draft.survey) : null, reviewedAlternatives),
    ...(draft.sequence ? [stmt(env, 'INSERT INTO beam_revision_sequences VALUES(?,?)', id, JSON.stringify({ ...draft.sequence, days: draft.sequence.days.map(day => ({ ...day, lesson: lessonIds.get(day.lesson) })) }))] : []),
    ...(draft.xapiActivities ?? []).map((activityId, position) => stmt(env, 'INSERT INTO beam_revision_xapi(course_revision_id,activity_id,position) VALUES(?,?,?)', id, activityId, position)),
    ...(draft.packages ?? []).map((packageId, position) => stmt(env, 'INSERT INTO beam_revision_packages(course_revision_id,package_id,position) VALUES(?,?,?)', id, packageId, position)),
    ...draft.lessons.map((lesson, position) => stmt(env, 'INSERT INTO beam_lesson_revisions (id, course_revision_id, position, title, body, source_version_ids, blocks_json) VALUES (?, ?, ?, ?, ?, ?, ?)', lessonIds.get(lesson.id), id, position, lesson.title, lesson.body, JSON.stringify(lesson.sources), JSON.stringify(lesson.blocks ?? []))),
    ...(assessed ? [stmt(env, 'INSERT INTO beam_assessment_revisions (id, course_revision_id, questions_json, pass_percent, max_attempts, time_limit_minutes, practical_instructions, assessor_id, draw_count, shuffle, feedback, practical_checklist_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', newId(), id, JSON.stringify(draft.questions), draft.passPercent, draft.maxAttempts, draft.questions.length ? draft.timeLimitMinutes ?? null : null, draft.practical?.instructions ?? null, assessor, draft.questions.length ? draft.drawCount ?? null : null, draft.shuffle ? 1 : 0, draft.feedback ?? 'attempt', JSON.stringify(draft.practical?.checklist ?? []))] : []),
  ], { actor, action: 'revision.submit', subject: id, detail: { course: course.id, number, draftVersion: course.draft_version } })
  return { id, number }
}

export async function decideRevision(env: Bindings, actor: Actor, input: Input) {
  const revision = await one(env, 'SELECT r.*, c.reviewer_id, c.published_revision_id, c.unit_id, c.self_review FROM beam_course_revisions r JOIN beam_courses c ON c.id = r.course_id WHERE r.id = ?', input.text('revision'))
  insist(revision, 'revision_not_found', 404)
  insist(!await one(env, 'SELECT 1 FROM beam_course_locales WHERE revision_id=?', revision.id), 'locale_review_required', 409)
  // ORG-003: the named reviewer holds the reviewer role, or, where the owner allows self-review, administers the
  // course's unit. Deciding one's own submission needs that allowance (the owner's own is always allowed), and is recorded.
  const named = revision.reviewer_id === actor.id && (actor.roles.has('reviewer') || (revision.self_review === 1 && actor.adminUnits.includes(revision.unit_id)))
  insist(actor.owner || named, 'named_reviewer_required', 403)
  const self = revision.submitted_by === actor.id ? 1 : 0
  insist(!self || actor.owner || revision.self_review === 1, 'self_review_not_allowed', 403)
  insist(revision.state === 'in_review', 'revision_not_in_review', 409)
  const decision = input.text('decision')
  const note = input.text('note', { max: 2000, optional: true })
  if (decision === 'return') {
    insist(note, 'note_required')
    await commit(env, [stmt(env, "UPDATE beam_course_revisions SET state = 'returned', reviewed_by = ?, reviewed_at = ?, review_note = ?, self_reviewed = ? WHERE id = ? AND state = 'in_review'", actor.id, now(), note, self, revision.id)], { actor, action: 'revision.return', subject: revision.id, detail: { note } })
    return { id: revision.id, state: 'returned' }
  }
  insist(decision === 'publish', 'invalid_decision')
  const alternatives = scormAlternatives(revision.scorm_alternatives_json)
  if (alternatives.length) {
    insist(revision.reviewer_id === actor.id, 'named_reviewer_required', 403)
    insist(input.flag('scormAlternativesApproved'), 'scorm_alternative_approval_required', 409)
  }
  await assertMicrosoftRevision(env, revision.id)
  const reassignment = input.text('reassignment', { optional: true }) || 'none'
  insist(['none', 'open', 'everyone', 'refreshers'].includes(reassignment), 'invalid_reassignment')
  const dueDays = input.integer('dueDays', { min: 1, max: 365, optional: true }) ?? 14
  const refreshers = reassignment === 'refreshers' ? await prepareRefreshers(env, actor, revision.course_id, revision.id, revision.published_revision_id, dueDays) : []
  const [, published, , , enrolled] = await env.DB.batch<{ id: string }>([
    stmt(env, "UPDATE beam_course_revisions SET state = 'superseded' WHERE course_id = ? AND state = 'published' AND id NOT IN (SELECT revision_id FROM beam_course_locales WHERE revision_id IS NOT NULL) AND EXISTS (SELECT 1 FROM beam_course_revisions WHERE id=? AND state='in_review')", revision.course_id, revision.id),
    stmt(env, "UPDATE beam_course_revisions SET state = 'published', reviewed_by = ?, reviewed_at = ?, review_note = ?, reassignment = ?, self_reviewed = ? WHERE id = ? AND state = 'in_review' RETURNING id", actor.id, now(), note || null, reassignment, self, revision.id),
    stmt(env, 'UPDATE beam_courses SET published_revision_id = ? WHERE id = ? AND changes()=1', revision.id, revision.course_id),
    stmt(env, "INSERT INTO beam_audit (at, actor, action, subject, detail, via) SELECT ?, ?, 'revision.publish', ?, ?, ? WHERE changes()=1",
      now(), actor.id, revision.id, JSON.stringify({ reassignment, previous: revision.published_revision_id, selfReviewed: self === 1,
        ...(alternatives.length ? { scormAlternativesApproved: true } : {}) }), auditVia(actor)),
    ...refreshers,
  ])
  insist(published.results.length === 1, 'revision_not_in_review', 409)
  await markLocaleSourceChange(env, { course: revision.course_id, baseRevision: revision.id })
  const reassigned = revision.published_revision_id ? await reassignAfterPublish(env, actor, revision.course_id, revision.id, reassignment, dueDays, enrolled?.results ?? []) : 0
  // AGENT-004: retraining the named reviewer required on a source change.
  const retrained = await retrainAfterPublish(env, actor, revision.course_id, revision.id)
  return { id: revision.id, state: 'published', reassigned, retrained }
}

/** Every course, or only those in the given units (a learning administrator's catalog, ORG-002) and the given
 * courses (a course's own author, ORG-003). */
/** AUTHOR-005: a course's catalog details, outside its reviewed revisions. */
export const catalogOf = (row: Row) => ({ folder: row.folder ?? null, tags: JSON.parse(row.tags ?? '[]') as string[], objectives: JSON.parse(row.objectives ?? '[]') as string[], language: row.language ?? 'en', durationMinutes: row.duration_minutes ?? null, owner: row.owner_id ?? null, template: row.is_template === 1, archivedAt: row.archived_at ?? null, enrollmentMode: row.enrollment_mode ?? 'assigned', catalogTeams: row.catalog_teams ? JSON.parse(row.catalog_teams) as string[] : [] })

export async function listCourses(env: Bindings, within: { units: string[]; courses?: string[] } | null = null) {
  const units = within && JSON.stringify(within.units), courses = within && JSON.stringify(within.courses ?? [])
  return (await all(env, `SELECT c.id, c.title, c.unit_id AS unit, c.reviewer_id AS reviewer, c.draft_version AS draftVersion, c.published_revision_id AS publishedRevision, c.retired_at AS retiredAt, c.cloned_from AS clonedFrom, c.archived_at AS archivedAt, c.folder, c.tags, c.objectives, c.language, c.duration_minutes AS durationMinutes, c.owner_id AS owner, c.is_template AS template,
    r.number AS publishedNumber, r.title AS publishedTitle,
    (SELECT COUNT(*) FROM beam_course_revisions WHERE course_id = c.id AND state = 'in_review') AS inReview
    FROM beam_courses c LEFT JOIN beam_course_revisions r ON r.id = c.published_revision_id
    WHERE (? IS NULL OR c.unit_id IN (SELECT value FROM json_each(?)) OR c.id IN (SELECT value FROM json_each(?))) ORDER BY c.title`, units, units, courses)).map(row => ({ ...row, tags: JSON.parse(row.tags), objectives: JSON.parse(row.objectives), template: row.template === 1 }) as Row)
}

export async function revisionDetail(env: Bindings, id: string) {
  const revision = await one(env, 'SELECT * FROM beam_course_revisions WHERE id = ?', id)
  if (!revision) throw new BeamError('revision_not_found', 404)
  const lessons = (await all(env, 'SELECT id, position, title, body, source_version_ids, blocks_json FROM beam_lesson_revisions WHERE course_revision_id = ? ORDER BY position', id)).map(lesson => ({ id: lesson.id, position: lesson.position, title: lesson.title, body: lesson.body, sources: JSON.parse(lesson.source_version_ids) as string[], blocks: JSON.parse(lesson.blocks_json) as Block[] }))
  await assertMicrosoftSources(env, lessons)
  const assessment = await one(env, 'SELECT * FROM beam_assessment_revisions WHERE course_revision_id = ?', id)
  return { revision, lessons, sequence: await revisionSequence(env, id), xapiActivities: await revisionXapi(env, id), packages: await revisionPackages(env, id), scormAlternatives: scormAlternatives(revision.scorm_alternatives_json), survey: revision.survey_json ? JSON.parse(revision.survey_json) as SurveyQuestion[] : [], assessment: assessment ? { ...assessment, questions: JSON.parse(assessment.questions_json) as Question[], checklist: JSON.parse(assessment.practical_checklist_json) as string[] } as Row & { questions: Question[]; checklist: string[] } : null }
}

export async function courseDetail(env: Bindings, actor: Actor, id: string) {
  await requireCourseRole(env, actor, id, 'author', 'reviewer', 'manager')
  const course = await loadCourse(env, id)
  const revisions = await all(env, 'SELECT id, number, title, state, submitted_by AS submittedBy, submitted_at AS submittedAt, reviewed_by AS reviewedBy, reviewed_at AS reviewedAt, review_note AS reviewNote, reassignment, self_reviewed AS selfReviewed FROM beam_course_revisions WHERE course_id = ? ORDER BY number DESC', id)
  const notices = await all(env, 'SELECT n.*, s.title AS source_title, pv.number AS previous_number, nv.number AS new_number FROM beam_source_notices n JOIN beam_sources s ON s.id = n.source_id JOIN beam_source_versions pv ON pv.id = n.previous_version_id JOIN beam_source_versions nv ON nv.id = n.new_version_id WHERE n.course_id = ? ORDER BY n.created_at DESC', id)
  const proposals = await all(env, `SELECT p.id, p.base_draft_version AS baseDraftVersion, p.input_version_ids AS inputs, p.prepared_by AS preparedBy, p.agent, p.summary, p.draft_json AS draft, p.passages_json AS passages, p.missing_json AS missing, p.state, p.decided_by AS decidedBy, p.created_at AS createdAt, r.model, r.estimate_cents AS modelEstimateCents, json_extract(r.usage_json,'$.estimatedCostCents') AS modelUsageEstimateCents FROM beam_proposals p LEFT JOIN beam_model_runs r ON r.result_id=p.id AND r.kind='course' AND r.state='completed' WHERE p.course_id = ? ORDER BY p.created_at DESC`, id)
  return { id: course.id, title: course.title, unit: course.unit_id ?? null, retired: course.retired_at ? { at: course.retired_at, by: course.retired_by, reason: course.retire_reason } : null, clonedFrom: course.cloned_from ?? null, catalog: catalogOf(course), selfReview: course.self_review === 1, ...await courseAccess(env, id), reviewer: course.reviewer_id, draftVersion: course.draft_version, draft: course.draft,
    // AUTHOR-003: each draft lesson as its editor sees it, sent back as `base` with a lesson save to detect conflicts.
    lessonBases: Object.fromEntries(await Promise.all(course.draft.lessons.map(async lesson => [lesson.id, await lessonHash(lesson)]))), publishedRevision: course.published_revision_id, revisions, notices, upkeep: await courseUpkeep(env, course), proposals: proposals.map(proposal => ({ ...proposal, inputs: JSON.parse(proposal.inputs), draft: JSON.parse(proposal.draft), passages: JSON.parse(proposal.passages), missing: JSON.parse(proposal.missing) })) }
}
