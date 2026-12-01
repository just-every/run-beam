import type { Bindings } from '../../auth.server.ts'
import type { ResourceDefinition } from '../../modules/agent-door/index.ts'
import { BeamError, one } from '../core.ts'
import { Input } from '../input.ts'
import { views } from '../views.ts'
import { agentAuthority } from './actor.ts'
import { admitNative, nativeRequest } from './tool-native.ts'
import { revisionRead } from './tool-specs.ts'

const prefix = 'beam://courses/'
const published = { path: 'revisions', name: 'Published course revision' }
const submitted = { path: 'submissions', name: 'Course review submission' }
const isPublished = (state: string) => state === 'published' || state === 'superseded'
const link = ({ path, name }: typeof published, course: string, revision: string) => ({ uri: `${prefix}${course}/${path}/${revision}`, name })

function revisionResource(env: Bindings, { path, name }: typeof published): ResourceDefinition {
  return {
    uriTemplate: `${prefix}{id}/${path}/{revision}`, name,
    description: `Read the exact ${name.toLowerCase()} through current course access.`,
    mimeType: 'application/json', scope: revisionRead.scope, classes: ['standard'],
    classify: () => [{ class: 'standard', facts: { measure: 1 } }],
    async read(uri, ctx) {
      const match = /^beam:\/\/courses\/([\w-]+)\/([a-z]+)\/([\w-]+)$/.exec(uri)
      if (!match || match[2] !== path) return null
      const [, course, , revision] = match
      try {
        const actor = await agentAuthority(env, ctx, revisionRead.name)
        const record = await one<{ state: string }>(env, 'SELECT state FROM beam_course_revisions WHERE id=? AND course_id=?', revision, course)
        if (!record || (path === published.path && !isPublished(record.state))) return null
        await admitNative(env, revisionRead, { id: revision }, actor)
        return { json: await views.revision(env, actor, nativeRequest(env, `revisions/${revision}`), revision), untrusted: true }
      } catch (error) {
        if (error instanceof BeamError && [401, 403, 404].includes(error.status)) return null
        throw error
      }
    },
  }
}

export function courseRevisionResources(env: Bindings) {
  return [revisionResource(env, published), revisionResource(env, submitted)]
}

type Course = { id: string; publishedRevision: string | null }
type Revision = { id: string; state: string }

export function courseRevisionLinks(tool: string, args: Record<string, unknown>, result: unknown, scopes: readonly string[]) {
  if (!scopes.includes(revisionRead.scope)) return []
  if (tool === 'beam.course.submit') {
    return [link(submitted, Input.of(args).text('course'), (result as { id: string }).id)]
  }
  if (tool === revisionRead.name) {
    const { revision } = result as { revision: Revision & { course_id: string } }
    return isPublished(revision.state) ? [link(published, revision.course_id, revision.id)] : []
  }
  if (tool === 'beam.course.read') {
    const course = result as Course & { revisions: Revision[] }
    return course.revisions.filter(revision => isPublished(revision.state)).map(revision => link(published, course.id, revision.id))
  }
  if (tool === 'beam.courses.list' || tool === 'beam.material.search') {
    const courses = tool === 'beam.courses.list' ? result as Course[] : (result as { courses: Course[] }).courses
    return courses.flatMap(course => course.publishedRevision ? [link(published, course.id, course.publishedRevision)] : [])
  }
  return []
}
