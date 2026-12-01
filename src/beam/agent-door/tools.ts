import type { Bindings } from '../../auth.server.ts'
import { ToolRefusal, type ToolContext, type ToolDefinition } from '../../modules/agent-door/index.ts'
import { BeamError, insist } from '../core.ts'
import { assignTeamEnrollment, publishedCourse, requireEnrollmentTeam, teamEnrollment, type TeamEnrollment } from '../assignments.ts'
import { Input } from '../input.ts'
import { actorFor } from './actor.ts'
import { nativeFacts } from './tool-facts.ts'
import { admitNative, runNative } from './tool-native.ts'
import { nativeRecord, nativeSummary, nativeTargetFor } from './tool-records.ts'
import { requireLocalMaterial } from './tool-material.ts'
import { toolSpecs, type ToolSpec } from './tool-specs.ts'

export { toolSpecs, legacyMcpScopes } from './tool-specs.ts'

async function refusal<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation() }
  catch (error) {
    if (error instanceof BeamError) {
      const details = error.detail && typeof error.detail === 'object' && !Array.isArray(error.detail) ? error.detail as Record<string, unknown> : {}
      throw new ToolRefusal(error.code, error.code, { ...details, native_status: error.status })
    }
    throw error
  }
}

function enrollmentTool(env: Bindings, spec: ToolSpec): ToolDefinition {
  // The door instance is request-local. Reuse the snapshot from classification
  // for the approval summary and check it again before the native write.
  const plans = new Map<string, TeamEnrollment>()
  const expectedRevisions = new Map<string, string>()
  async function resolve(args: Record<string, unknown>, actor: Awaited<ReturnType<typeof actorFor>>) {
    const plan = await teamEnrollment(env, actor, Input.of(args))
    await requireLocalMaterial(env, spec, { revisions: [plan.revision, ...new Set(plan.learners.map(learner => learner.revision))] })
    return plan
  }
  return {
    ...spec,
    target: args => ({ kind: 'beam.team', id: String(args.team) }),
    revisionType: 'string',
    revision: (args, ctx) => refusal(async () => {
      await requireEnrollmentTeam(env, await actorFor(env, ctx, spec.name), String(args.team))
      const { revision } = await publishedCourse(env, String(args.course))
      expectedRevisions.set(ctx.operationId, revision)
      return revision
    }),
    classify: (args, ctx, completed) => refusal(async () => {
      const actor = await actorFor(env, ctx, spec.name)
      if (completed) {
        await requireEnrollmentTeam(env, actor, String(args.team))
        return [...completed]
      }
      const plan = await resolve(args, actor)
      const expected = expectedRevisions.get(ctx.operationId)
      insist(expected === undefined || expected === plan.revision, 'revision_conflict', 409, { current_revision: plan.revision })
      // When approval is attempted after the last learner leaves, let the
      // shared door compare the empty roster to the saved policy evidence.
      insist(plan.learners.length || ctx.approvers.length, 'learners_required')
      plans.set(ctx.operationId, plan)
      return [{ class: 'standard', facts: { measure: plan.learners.length } }]
    }),
    summary: (_args, ctx) => {
      const plan = plans.get(ctx.operationId)!
      return {
        target: { id: plan.team, name: plan.teamName },
        items: [
          `Course: ${plan.title} (${plan.course}), published revision ${plan.revision}`,
          `Due ${plan.dueDate} at ${plan.dueTime} (${plan.timezone}, ${new Date(plan.dueAt).toISOString()})`,
          ...plan.learners.map(learner => `${learner.name} (${learner.id}), revision ${learner.revision}`),
        ],
      }
    },
    run: (args, ctx) => refusal(async () => {
      const actor = await actorFor(env, ctx, spec.name)
      const approved = plans.get(ctx.operationId)
      const current = await resolve(args, actor)
      insist(approved && JSON.stringify(current) === JSON.stringify(approved), 'approval_evidence_changed', 409)
      return { result: await assignTeamEnrollment(env, actor, approved) }
    }),
  }
}

/** The shared door supplies policy, pause, named approval, replay and audit.
 * Native Beam services remain the sole authority and mutation chokepoints. */
export function createTools(env: Bindings): ToolDefinition[] {
  return toolSpecs.map(spec => {
    if (spec.name === 'beam.enrollment.assign_team') return enrollmentTool(env, spec)
    const { action: _action, view: _view, record: _record, material: _material, privacy: _privacy, draft: _draft, ...metadata } = spec
    const authorized = async (args: Record<string, unknown>, ctx: ToolContext) => {
      const actor = await actorFor(env, ctx, spec.name)
      await admitNative(env, spec, args, actor)
      return actor
    }
    return {
      ...metadata,
      classify: (args, ctx) => refusal(async () => nativeFacts(env, spec, args, await authorized(args, ctx))),
      target: (args, ctx) => refusal(async () => nativeTargetFor(env, spec, args, await authorized(args, ctx))),
      ...(!spec.readOnly ? { summary: (args: Record<string, unknown>, ctx: ToolContext) => refusal(async () => nativeSummary(env, spec, args, await authorized(args, ctx))) } : {}),
      ...(spec.draft ? {
        revisionType: 'integer' as const,
        revision: (args: Record<string, unknown>, ctx: ToolContext) => refusal(async () => (await nativeRecord(env, spec, args, await authorized(args, ctx)))?.revision ?? null),
      } : {}),
      run: (args, ctx) => refusal(async () => {
        const actor = await authorized(args, ctx)
        return { result: await runNative(env, spec, args, actor, ctx) }
      }),
    }
  })
}
