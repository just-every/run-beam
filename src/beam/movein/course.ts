import { Buffer } from 'node:buffer'
import type { Bindings } from '../../auth.server'
import { requireOwner, type Actor } from '../actor'
import { parseBank } from '../bank-import'
import { BeamError, insist, sha256Hex } from '../core'
import { createImportedCourse, emptyDraft, type Draft } from '../courses'
import { Input } from '../input'
import { membersWithRole } from '../people'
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
  const [headers = [], ...rows] = readCsv(bytes).rows
  const names = headers.map(cell => cell.trim().toLowerCase())
  insist(rows.length <= rowLimit, 'talentlms_course_too_many_rows')
  const column = (...aliases: string[]) => {
    const matches = names.flatMap((name, index) => aliases.includes(name) ? [index] : [])
    insist(matches.length <= 1, 'talentlms_ambiguous_headers')
    return matches[0] ?? -1
  }
  const cell = (row: string[], index: number) => row[index]?.trim() ?? ''
  return { rows, column, cell }
}

function readUnits(bytes: Uint8Array, testName: string, draft: Draft) {
  const { rows, column, cell } = csvRows(bytes)
  const name = column('unit name', 'unit', 'name', 'title'), type = column('unit type', 'type', 'activity type')
  const body = column('content', 'body', 'text')
  insist(name >= 0 && type >= 0, 'talentlms_unit_headers_required')
  const units = rows.map((row, index) => ({ row: index + 2, name: cell(row, name), type: cell(row, type), body: cell(row, body) }))
  const tests = units.filter(unit => /^(test|quiz)$/i.test(unit.type) && unit.name && unit.name.length <= 160 && (!testName || unit.name === testName))
  const selected = tests.length === 1 ? tests[0] : undefined
  const review = units.map((unit): RowReview => {
    const label = `Unit row ${unit.row}${unit.name ? ` · ${unit.name}` : ''}`
    if (!unit.name || unit.name.length > 160) return { label, outcome: 'Skipped. The unit name must be 1–160 characters.' }
    if (unit === selected) return { label, outcome: 'Becomes the course quiz using the supplied questions.' }
    if (/^(test|quiz)$/i.test(unit.type)) return { label, outcome: 'Skipped. A Beam course draft can import one test at a time.' }
    if (!/^(content|text|standard content)$/i.test(unit.type)) return { label, outcome: `Skipped. ${unit.type || 'Unknown unit type'} requires separate authoring or source files.` }
    if (unit.body.length > 50_000) return { label, outcome: 'Skipped. The lesson text exceeds 50,000 characters.' }
    if (draft.lessons.length === draftLimit) return { label, outcome: 'Skipped. A Beam draft can hold 60 lessons.' }
    draft.lessons.push({ id: `talentlms-unit-${unit.row}`, title: unit.name, body: unit.body, sources: [] })
    return { label, outcome: unit.body ? 'Becomes an editable lesson with plain text.' : 'Becomes an outline lesson. Add its content before submitting for review.' }
  })
  return { review, selected: selected?.name ?? '', issue: !selected ? 'Identify exactly one Test unit by its name in the unit list.' : '' }
}

function readKeyedCsv(bytes: Uint8Array) {
  const { rows, column, cell } = csvRows(bytes)
  const prompt = column('question', 'prompt'), type = column('type', 'question type')
  const answers = column('answers'), correct = column('correct'), points = column('points')
  insist(prompt >= 0 && type >= 0 && answers >= 0, 'talentlms_question_headers_required')
  const kinds: Record<string, string> = { 'multiple choice': 'choice', 'fill the gaps': 'blank', 'fill-the-gap': 'blank', ordering: 'order', 'match the pairs': 'match', 'free text': 'text' }
  return rows.map((row, index) => {
    const source = cell(row, prompt), kind = kinds[cell(row, type).toLowerCase()], response = cell(row, answers)
    const number = index + 2
    const rejected = (reason: string) => ({ number, source, question: null, losses: [reason] })
    if (!kind || !Object.hasOwn(kinds, cell(row, type).toLowerCase())) return rejected(`Unsupported question type: ${cell(row, type) || 'missing type'}.`)
    if (kind === 'choice' && !/^\d+(?:[\s,]+\d+)*$/.test(cell(row, correct))) return rejected('Multiple choice needs explicit correct answer numbers.')
    try {
      const question = questionFromInput(Input.of({ question: `talentlms-question-${number}`, kind, prompt: source, choices: response,
        correct: cell(row, correct), answers: response, items: response, pairs: response, guidance: response, points: cell(row, points) }))
      return { number, source, question, losses: [] }
    } catch (error) {
      if (!(error instanceof BeamError)) throw error
      return rejected(`Invalid ${cell(row, type)} question (${error.code.replaceAll('_', ' ')}).`)
    }
  })
}

function showQuestions(bytes: Uint8Array, format: 'csv' | 'gift' | 'aiken', draft: Draft): RowReview[] {
  let items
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
    return { label, outcome: `Becomes a ${kindOf(carried)} question.${losses.length ? ` ${losses.join(' ')}` : ''}` }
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

const signedReview = (actor: Actor, payload: string) => encode(`beam-talentlms-course-v1\0${actor.id}\0${actor.sessionId}\0${payload}`)

export async function previewTalentLmsCourse(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  insist(!actor.agent && actor.business, 'human_owner_required', 403)
  const title = input.text('title', { max: 160 }), reviewer = input.text('reviewer')
  const reviewers = await membersWithRole(env, 'reviewer')
  const named = reviewers.find(member => member.id === reviewer)
  insist(named, 'reviewer_not_found', 404)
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
  const signature = issue ? '' : Buffer.from(await crypto.subtle.sign('HMAC', await reviewKey(env), signedReview(actor, payload))).toString('base64url')
  return { draft, reviewer: named.name, units: units.review, questions, issue, approval: signature ? `${payload}.${signature}` : '' }
}

export async function applyTalentLmsCourse(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  insist(!actor.agent && actor.business, 'human_owner_required', 403)
  const approval = input.text('approval', { max: 500_000 })
  const match = approval.match(/^([\w-]+)\.([\w-]{43})$/)
  insist(match && await crypto.subtle.verify('HMAC', await reviewKey(env), new Uint8Array(Buffer.from(match[2], 'base64url')), signedReview(actor, match[1])), 'talentlms_course_preview_required', 409)
  const { draft, reviewer } = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) as Plan
  insist((await membersWithRole(env, 'reviewer')).some(member => member.id === reviewer), 'reviewer_not_found', 404)
  return createImportedCourse(env, actor, draft, reviewer, await sha256Hex(encode(match[1])), ownerPredicate(actor))
}
