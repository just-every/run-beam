// One course's supplied unit list and answer-keyed question file. Parsing is independent of storage.
import { parseBank, type Parsed } from '../bank-import'
import { BeamError, insist } from '../core'
import type { Lesson } from '../courses'
import { Input } from '../input'
import { questionFromInput, type Question } from '../question-types'
import { readCsv, readXlsx } from './tables'

export interface Original { filename: string; bytes: Uint8Array }
export interface PreviewRow<T> { row: number; label: string; item: T | null; notes: string[] }

function table(file: Original, sheetName: string) {
  if (/\.csv$/i.test(file.filename)) return readCsv(file.bytes).rows
  insist(/\.xlsx$/i.test(file.filename), 'choose_csv_or_xlsx')
  const sheets = readXlsx(file.bytes)
  const sheet = sheets.length === 1 ? sheets[0] : sheets.find(s => s.name.toLowerCase() === sheetName)
  insist(sheet, sheetName === 'units' ? 'units_sheet_required' : 'questions_sheet_required')
  return sheet.rows
}

function entries(file: Original, sheet: string, required: string[][]) {
  const [header = [], ...rows] = table(file, sheet)
  const names = header.map(name => name.trim().toLowerCase())
  insist(required.every(aliases => aliases.some(name => names.includes(name))), sheet === 'units' ? 'unit_list_headers' : 'question_export_headers')
  insist(rows.length <= 500, 'course_import_row_limit')
  return rows.map((cells, index) => ({
    row: index + 2,
    get: (...aliases: string[]) => cells[names.findIndex(name => aliases.includes(name))]?.trim() ?? '',
  }))
}

function units(file: Original, course: string): PreviewRow<Lesson>[] {
  return entries(file, 'units', [['unit', 'name', 'title', 'unit name'], ['type', 'unit type']]).map(({ row, get }) => {
    const title = get('unit', 'name', 'title', 'unit name'), type = get('type', 'unit type')
    const body = get('content', 'body', 'text'), label = title || '(untitled unit)'
    const skip = (reason: string) => ({ row, label, item: null, notes: [reason] })
    if (get('course id') && get('course id') !== course) return skip('This unit belongs to another TalentLMS course.')
    if (!['text', 'content'].includes(type.toLowerCase())) {
      return skip(type.toLowerCase() === 'test' ? 'Test unit. Its questions must be supplied in the separate question export.' : `Unsupported unit type “${type || '(missing)'}”. Supply its content separately.`)
    }
    if (!title || title.length > 160 || body.length > 50_000) return skip('Beam needs a title of 1–160 characters and at most 50,000 characters of lesson text.')
    return { row, label, item: { id: `unit-${row}`, title, body, sources: [] }, notes: body ? [] : ['Only the title was supplied. Add the lesson text in the editor.'] }
  })
}

const questionKinds = new Map([
  ['multiple choice', 'choice'], ['fill the gap', 'blank'], ['ordering', 'order'],
  ['match the pairs', 'match'], ['free text', 'text'],
])

function questions(file: Original, course: string, format: string): PreviewRow<Question>[] {
  if (format === 'gift' || format === 'aiken') {
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes) } catch { throw new BeamError('question_file_not_utf8') }
    const parsed = parseBank(format, text.replace(/\r\n?/g, '\n'))
    insist(parsed.length <= 500, 'course_import_row_limit')
    return parsed.map(({ number, source, question, losses }: Parsed) => ({
      row: number, label: question?.prompt ?? source.split('\n')[0], item: question, notes: losses,
    }))
  }
  insist(format === 'table', 'unknown_question_format')
  return entries(file, 'questions', [['question', 'prompt'], ['type', 'question type']]).map(({ row, get }) => {
    const prompt = get('question', 'prompt'), type = get('type', 'question type'), label = prompt || '(untitled question)'
    const skip = (reason: string) => ({ row, label, item: null, notes: [reason] })
    if (get('course id') && get('course id') !== course) return skip('This question belongs to another TalentLMS course.')
    const kind = questionKinds.get(type.toLowerCase().replace(/-/g, ' '))
    if (!kind) return skip(`Unsupported question type “${type || '(missing)'}”.`)
    const answer = get('answer', 'correct answer'), choices = get('choices', 'options')
    try {
      const item = questionFromInput(Input.of({ question: `question-${row}`, kind, prompt, choices, correct: answer,
        answers: answer, items: choices, pairs: answer, guidance: answer, points: get('points') }))
      return { row, label, item, notes: [] }
    } catch (error) {
      if (!(error instanceof BeamError)) throw error
      return skip(`Cannot convert ${type}: ${error.code.replaceAll('_', ' ')}.`)
    }
  })
}

export function courseMaterial(course: string, unitList: Original, questionFile: Original | null, format: string) {
  const lessons = units(unitList, course)
  const quiz = questionFile ? questions(questionFile, course, format) : []
  // Diagnose every excess row in the preview instead of failing later at draft creation.
  function bound<T>(rows: PreviewRow<T>[], span: string) {
    let count = 0
    for (const row of rows) {
      if (row.item && ++count > 60) { row.item = null; row.notes.push(`Beam supports up to 60 ${span} per course.`) }
    }
    return rows
  }
  return { lessons: bound(lessons, 'lessons'), questions: bound(quiz, 'questions') }
}
