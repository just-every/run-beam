import { randomUUID } from 'node:crypto'
import { syntheticVideo } from './fixtures.mjs'
import { file } from './harness.mjs'

export async function assignedVideoFixture(f, title) {
  const course = await f.api('author', 'course.create', { title, reviewer: f.ids.reviewer })
  const first = await f.api('author', 'course.lesson', { course: course.id, draftVersion: course.draftVersion, title: 'Before training', body: 'Check your workstation.', sources: [] })
  const second = await f.api('author', 'course.lesson', { course: course.id, draftVersion: first.draftVersion, title: 'Watch the demonstration', body: 'Watch the workstation demonstration.', sources: [] })
  const source = await f.api('author', 'source.create', { title: 'Demonstration video', licence: 'owned', licenceEvidence: 'Original synthetic Beam video', reviewer: f.ids.reviewer, provenance: 'Synthetic Beam fixture', file: file('demonstration.webm', syntheticVideo) })
  const media = await f.api('author', 'course.block', { course: course.id, draftVersion: second.draftVersion, lesson: second.draft.lessons[1].id, content: { kind: 'video', source: source.versionId, text: 'Workstation demonstration' } })
  await f.publish((await f.api('author', 'course.submit', { course: course.id, draftVersion: media.draftVersion })).id)
  const assignment = await f.assign(course)
  const { lessons: [firstLesson, lesson] } = await f.view(assignment)
  return { assignment, lesson: lesson.id, firstLesson: firstLesson.id, source }
}

export async function saveVideoFixture(f, title) {
  const { assignment, lesson } = await assignedVideoFixture(f, title)
  const writer = randomUUID(), positionMs = 250
  await f.api('learner', 'lesson.video-checkpoint', { assignment, lesson, block: 0, resets: 0, writer, sequence: 1, positionMs })
  return { assignment_id: assignment, lesson_revision_id: lesson, block_position: 0, position_ms: positionMs, sample_writer: writer, sample_sequence: 1 }
}
