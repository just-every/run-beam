import type { Bindings } from '../../auth.server.ts'
import type { ResourceDefinition } from '../../modules/agent-door/index.ts'
import { BeamError, one } from '../core.ts'
import { views } from '../views.ts'
import { agentAuthority } from './actor.ts'
import { admitNative, nativeRequest } from './tool-native.ts'
import { revisionRead } from './tool-specs.ts'

const prefix = 'beam://courses/'
const uriTemplate = `${prefix}{id}/revisions/{revision}`
const publishedStates = ['published', 'superseded']
const name = 'Published course revision'
const link = (course: string, revision: string) => ({ uri: `${prefix}${course}/revisions/${revision}`, name })

export function courseRevisionResource(env: Bindings): ResourceDefinition {
  return {
    uriTemplate, name, description: 'Read an exact published course revision through current course access.',
    mimeType: 'application/json', scope: revisionRead.scope, classes: ['standard'],
    classify: () => [{ class: 'standard', facts: { measure: 1 } }],
    async read(uri, ctx) {
      const match = /^beam:\/\/courses\/([\w-]+)\/revisions\/([\w-]+)$/.exec(uri)
      if (!match) return null
      const [, course, revision] = match
      try {
        const actor = await agentAuthority(env, ctx, revisionRead.name)
        if (!await one(env, 'SELECT 1 FROM beam_course_revisions WHERE id=? AND course_id=? AND state IN (?, ?)', revision, course, ...publishedStates)) return null
        await admitNative(env, revisionRead, { id: revision }, actor)
        return { json: await views.revision(env, actor, nativeRequest(env, `revisions/${revision}`), revision), untrusted: true }
      } catch (error) {
        if (error instanceof BeamError && [401, 403, 404].includes(error.status)) return null
        throw error
      }
    },
  }
}

type Course = { id: string; publishedRevision: string | null }
type Revision = { id: string; state: string }

export function courseRevisionLinks(tool: string, result: unknown, scopes: readonly string[]) {
  if (!scopes.includes(revisionRead.scope)) return []
  if (tool === revisionRead.name) {
    const { revision } = result as { revision: Revision & { course_id: string } }
    return publishedStates.includes(revision.state) ? [link(revision.course_id, revision.id)] : []
  }
  if (tool === 'beam.course.read') {
    const course = result as Course & { revisions: Revision[] }
    return course.revisions.filter(revision => publishedStates.includes(revision.state)).map(revision => link(course.id, revision.id))
  }
  if (tool === 'beam.courses.list' || tool === 'beam.material.search') {
    const courses = tool === 'beam.courses.list' ? result as Course[] : (result as { courses: Course[] }).courses
    return courses.flatMap(course => course.publishedRevision ? [link(course.id, course.publishedRevision)] : [])
  }
  return []
}
