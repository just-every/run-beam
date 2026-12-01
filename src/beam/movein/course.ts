import { Buffer } from 'node:buffer'
import type { Bindings } from '../../auth.server'
import { requireOwner, type Actor } from '../actor'
import { parseBank, type Parsed } from '../bank-import'
import { BeamError, insist, sha256Hex } from '../core'
import { createImportedCourse, emptyDraft, importCourseReviewers, type Draft } from '../courses'
import { Input } from '../input'
import { kindOf, questionFromInput, type Question } from '../question-types'
import { SourceContent } from '../source-content'
import { extractPdf } from '../source-pdf'
import { ownerPredicate } from './door'
import { readCsv } from './tables'

const fileLimit = 125_000
const encode = (value: string) => new TextEncoder().encode(value)
const draftLimit = 60
const rowLimit = 200
type RowReview = { label: string; outcome: string; reference?: string }
type Plan = { draft: Draft; reviewer: string; unitFile: string; questionFile: string; test: string }

function csvRows(bytes: Uint8Array) {
  const records = readCsv(bytes, 'csv', { strict: true, keepBlankRows: true }).rows
  const [header, ...rows] = records.map((row, index) => ({ row, number: index + 1 })).filter(({ row }) => row.some(cell => cell.trim()))
  const names = header?.row.map(cell => cell.trim()) ?? []
  insist(rows.length <= rowLimit, 'talentlms_course_too_many_rows')
  insist(names.length <= 60 && rows.every(({ row }) => row.length <= 60), 'talentlms_course_too_many_columns')
  insist(names.every(name => name.length <= 160), 'talentlms_course_header_too_long')
  const column = (...aliases: string[]) => {
    const matches = names.flatMap((name, index) => aliases.includes(name.toLowerCase()) ? [index] : [])
    insist(matches.length <= 1, 'talentlms_ambiguous_headers')
    return matches[0] ?? -1
  }
  const cell = (row: string[], index: number) => row[index]?.trim() ?? ''
  const ignored = (row: string[], ...used: number[]) => {
    const fields = row.flatMap((value, index) => !value.trim() || used.includes(index) ? [] : [names[index] || `column ${index + 1}`])
    return fields.length ? [`Fields not used: ${fields.join(', ')}.`] : []
  }
  return { rows, column, cell, ignored }
}

function readUnits(bytes: Uint8Array, testName: string, draft: Draft) {
  const { rows, column, cell, ignored } = csvRows(bytes)
  const name = column('unit name', 'unit', 'name', 'title'), type = column('unit type', 'type', 'activity type')
  const body = column('content', 'body', 'text')
  insist(name >= 0 && type >= 0, 'talentlms_unit_headers_required')
  const units = rows.map(({ row, number }) => ({ row, number, name: cell(row, name), type: cell(row, type), body: cell(row, body) }))
  const tests = units.filter(unit => /^(test|quiz)$/i.test(unit.type) && unit.name && unit.name.length <= 160 && (!testName || unit.name === testName))
  const selected = tests.length === 1 ? tests[0] : undefined
  const review = units.map((unit): RowReview => {
    const label = `Unit row ${unit.number}${unit.name ? ` · ${unit.name.slice(0, 160)}` : ''}`
    const explain = (outcome: string, ...used: number[]) => ({ label, outcome: [outcome, ...ignored(unit.row, name, type, ...used)].join(' ') })
    if (!unit.name || unit.name.length > 160) return { label, outcome: 'Skipped. The unit name must be 1–160 characters.' }
    if (unit === selected) return explain('Becomes the course quiz using the supplied questions. The test name is shown here for reference.')
    if (/^(test|quiz)$/i.test(unit.type)) return { label, outcome: selected ? 'Skipped. A Beam course draft can import one test at a time.' : 'Not selected. Identify one test to import.' }
    if (!/^(content|text|standard content)$/i.test(unit.type)) return { label, outcome: `Skipped. ${unit.type.slice(0, 160) || 'Unknown unit type'} requires separate authoring or source files.` }
    if (unit.body.length > 50_000) return { label, outcome: 'Skipped. The lesson text exceeds 50,000 characters.' }
    if (draft.lessons.length === draftLimit) return { label, outcome: 'Skipped. A Beam draft can hold 60 lessons.' }
    draft.lessons.push({ id: `talentlms-unit-${unit.number}`, title: unit.name, body: unit.body, sources: [] })
    return explain(unit.body ? 'Becomes an editable lesson with plain text.' : 'Becomes an outline lesson. Add its content before submitting for review.', body)
  })
  return { review, selected: selected?.name ?? '', issue: !selected ? 'Identify one Test or Quiz unit by its exact name. If that name occurs more than once, keep only the intended test in the CSV.' : '' }
}

function readKeyedCsv(bytes: Uint8Array): Parsed[] {
  const { rows, column, cell, ignored } = csvRows(bytes)
  const prompt = column('question', 'prompt'), type = column('type', 'question type')
  const answers = column('answers'), correct = column('correct'), points = column('points')
  insist(prompt >= 0 && type >= 0 && answers >= 0, 'talentlms_question_headers_required')
  const kinds: Record<string, string> = { 'multiple choice': 'choice', 'fill the gaps': 'blank', 'fill-the-gap': 'blank', ordering: 'order', 'match the pairs': 'match', 'free text': 'text' }
  return rows.map(({ row, number }) => {
    const source = cell(row, prompt), typeName = cell(row, type).slice(0, 160), kind = kinds[typeName.toLowerCase()]
    const response = (row[answers] ?? '').replace(/\r\n?/g, '\n')
    const rejected = (reason: string) => ({ number, type: typeName, source, question: null, losses: [reason] })
    if (!Object.hasOwn(kinds, typeName.toLowerCase())) return rejected(`Unsupported question type: ${typeName || 'missing type'}.`)
    if (kind === 'choice' && !/^\d+(?:[\s,]+\d+)*$/.test(cell(row, correct))) return rejected('Multiple choice needs explicit correct answer numbers.')
    if (kind !== 'text' && response.split('\n').some(line => !line.trim())) return rejected('The Answers field contains an empty line. Remove it and check the answer positions.')
    if (kind === 'blank' && response.split(/\n|\|/).some(variant => !variant.trim())) return rejected('A blank has an empty answer variant.')
    try {
      const question = questionFromInput(Input.of({ question: `talentlms-question-${number}`, kind, prompt: source, choices: response,
        correct: cell(row, correct), answers: response, items: response, pairs: response, guidance: response, points: cell(row, points) }))
      return { number, type: typeName, source, question, losses: ignored(row, prompt, type, answers, points, ...(kind === 'choice' ? [correct] : [])) }
    } catch (error) {
      if (!(error instanceof BeamError)) throw error
      return rejected(`Invalid ${typeName} question (${error.code.replaceAll('_', ' ')}).`)
    }
  })
}

function showQuestions(bytes: Uint8Array, format: 'csv' | 'gift' | 'aiken', draft: Draft): RowReview[] {
  let items: Parsed[]
  if (format === 'csv') items = readKeyedCsv(bytes)
  else {
    let source: string
    try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw new BeamError('talentlms_question_file_not_utf8') }
    items = parseBank(format, source.replace(/\r\n?/g, '\n'))
    insist(items.length <= rowLimit, 'talentlms_course_too_many_rows')
  }
  return items.map(({ number, question, source, losses }) => {
    const label = `Question ${format === 'csv' ? 'row ' : ''}${number} · ${(question?.prompt ?? source.split('\n')[0]).slice(0, 160)}`
    if (!question) return { label, outcome: `Skipped. ${losses.join(' ')}` }
    if (draft.questions.length === draftLimit) return { label, outcome: 'Skipped. A Beam draft can hold 60 questions.' }
    const carried: Question = { ...question, id: `talentlms-question-${number}` }
    draft.questions.push(carried)
    const guidance = carried.kind === 'text' && !carried.guidance ? ['No grading guidance supplied. Add it in the draft.'] : []
    return { label, outcome: [`Becomes a ${kindOf(carried)} question.`, ...losses, ...guidance].join(' ') }
  })
}

async function reviewKey(env: Bindings) {
  return crypto.subtle.importKey('raw', encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function previewPrintedTest(bytes: Uint8Array): Promise<RowReview[]> {
  const content = new SourceContent('TalentLMS printed test')
  await extractPdf(bytes, content)
  return content.uncertainties.map(page => ({ label: page.location, reference: page.text,
    outcome: page.requiresOcr ? 'No extractable text. Refer to the original page.' : 'Reference only. Verify the text and answers against the original test.' }))
}

const signedReview = (env: Bindings, actor: Actor, payload: string) => encode(JSON.stringify([
  'beam-talentlms-course-v2', env.AUTH_ORIGIN, env.RER_OWNER_CLAIM_INSTALLATION_ID ?? null, actor.id, actor.sessionId, payload,
]))

export async function previewTalentLmsCourse(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  insist(!actor.agent && actor.business, 'human_owner_required', 403)
  const title = input.text('title', { max: 160 }), reviewer = input.text('reviewer')
  const reviewers = await importCourseReviewers(env)
  const named = reviewers.find(member => member.id === reviewer)
  insist(named, 'talentlms_reviewer_unavailable', 409)
  const format = input.text('questionFormat')
  insist(format === 'csv' || format === 'gift' || format === 'aiken' || format === 'pdf', 'invalid_question_format')
  const [unitFile, questionFile] = await Promise.all([input.file('units', { maxBytes: fileLimit }), input.file('questions', { maxBytes: format === 'pdf' ? 500_000 : fileLimit })])
  insist(unitFile && questionFile, 'talentlms_course_files_required')
  const draft = emptyDraft(title, '')
  draft.passPercent = input.integer('passPercent', { min: 1, max: 100, optional: true }) ?? 100
  draft.maxAttempts = input.integer('maxAttempts', { min: 1, max: 20, optional: true }) ?? 1
  const units = readUnits(unitFile.bytes, input.text('testName', { max: 160, optional: true }), draft)
  if (format === 'pdf') return { draft, reviewer: named.name, units: units.review, questions: await previewPrintedTest(questionFile.bytes),
    issue: 'To create a draft, preview the unit list again with a question file that includes verified answers or written-answer grading guidance.', approval: '' }
  insist(new TextDecoder().decode(questionFile.bytes.subarray(0, 5)) !== '%PDF-', 'talentlms_printed_test_format')
  const questions = showQuestions(questionFile.bytes, format, draft)
  const issue = units.issue || (!draft.questions.length ? 'Supply at least one supported question with its answer information.' : '')
  const [unitHash, questionHash] = await Promise.all([sha256Hex(unitFile.bytes), sha256Hex(questionFile.bytes)])
  const plan: Plan = { draft, reviewer, unitFile: unitHash, questionFile: questionHash, test: units.selected }
  const payload = Buffer.from(JSON.stringify(plan)).toString('base64url')
  insist(payload.length <= 499_956, 'talentlms_course_preview_too_large')
  const signature = issue ? '' : Buffer.from(await crypto.subtle.sign('HMAC', await reviewKey(env), signedReview(env, actor, payload))).toString('base64url')
  return { draft, reviewer: named.name, units: units.review, questions, issue, approval: signature ? `${payload}.${signature}` : '' }
}

export async function applyTalentLmsCourse(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  insist(!actor.agent && actor.business, 'human_owner_required', 403)
  const approval = input.text('approval', { max: 500_000 })
  const match = approval.match(/^([\w-]+)\.([\w-]{43})$/)
  insist(match && await crypto.subtle.verify('HMAC', await reviewKey(env), new Uint8Array(Buffer.from(match[2], 'base64url')), signedReview(env, actor, match[1])), 'talentlms_course_preview_required', 409)
  const { draft, reviewer } = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) as Plan
  return createImportedCourse(env, actor, draft, reviewer, await sha256Hex(encode(match[1])), ownerPredicate(actor))
}
