/** LEARN-011: each flagged SCO has equivalent lessons and uses the revision's native quiz. */
export interface ScormAlternative {
  package: string
  sco: string
  barrier: string
  lessons: string[]
}

export type ScormRoute = 'scorm' | 'native_alternative'

export function scormAlternatives(value: string | null): ScormAlternative[] {
  return value ? JSON.parse(value) : []
}

export function alternativeFor(alternatives: ScormAlternative[], packageId: string, sco: string) {
  return alternatives.find(alternative => alternative.package === packageId && alternative.sco === sco)
}

export function lessonsForScormRoute<T extends { id: string }>(lessons: T[], alternatives: ScormAlternative[], route: ScormRoute | null) {
  if (route === 'native_alternative' || !alternatives.length) return lessons
  const alternateLessons = new Set(alternatives.flatMap(alternative => alternative.lessons))
  return lessons.filter(lesson => !alternateLessons.has(lesson.id))
}

/** Required lesson totals in the assignment record, training report and session roster. */
export function assignmentLessonCounts(revision: 'r' | 'cr') {
  const required = `(a.scorm_route = 'native_alternative' OR NOT EXISTS (
    SELECT 1 FROM json_each(${revision}.scorm_alternatives_json) alternative, json_each(alternative.value, '$.lessons') lesson
    WHERE lesson.value = l.id))`
  return `
    (SELECT COUNT(*) FROM beam_lesson_progress p JOIN beam_lesson_revisions l ON l.id=p.lesson_revision_id
      WHERE p.assignment_id=a.id AND ${required}) AS lessonsDone,
    (SELECT COUNT(*) FROM beam_lesson_revisions l WHERE l.course_revision_id=a.course_revision_id AND ${required}) AS lessonsTotal`
}
