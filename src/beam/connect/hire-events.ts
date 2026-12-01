import type { Bindings } from '../../auth.server'
import { requireOwner, type Actor } from '../actor'
import { prepareHireAssignments } from '../assignments'
import { syncAudiences } from '../audiences'
import { followOn } from '../automation'
import { all, commit, insist, newId, now, one, sha256Hex, stmt } from '../core'
import { check } from '../directory'
import { identityDigest, refuseErasedIdentity } from '../erasure-fence'
import { Input } from '../input'

const digest = (value: unknown) => sha256Hex(new TextEncoder().encode(JSON.stringify(value)))
const mappingKey = (input: Input) => ({
  jobRole: input.text('jobRole', { max: 120 }),
  location: input.text('location', { max: 120 }),
})

export async function hireMappings(env: Bindings, actor: Actor) {
  requireOwner(actor)
  insist(!actor.agent && !actor.viewAs, 'human_owner_required', 403)
  return await all<{ jobRole: string; location: string; path: string; pathName: string; team: string }>(env, `SELECT m.job_role AS jobRole, m.location, p.id AS path, p.name AS pathName, t.name AS team
    FROM beam_hire_mappings m JOIN beam_paths p ON p.id=m.path_id JOIN beam_teams t ON t.id=p.team_id ORDER BY m.job_role,m.location`)
}

export async function saveHireMapping(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  insist(!actor.agent && !actor.viewAs, 'human_owner_required', 403)
  const { jobRole, location } = mappingKey(input)
  const path = input.flag('remove') ? null : input.text('path', { max: 64 })
  if (path) insist(await one(env, 'SELECT 1 FROM beam_paths WHERE id=? AND current_revision_id IS NOT NULL', path), 'path_not_ready', 409)
  await commit(env, [path
    ? stmt(env, `INSERT INTO beam_hire_mappings (job_role,location,path_id) VALUES (?,?,?)
      ON CONFLICT(job_role,location) DO UPDATE SET path_id=excluded.path_id`, jobRole, location, path)
    : stmt(env, 'DELETE FROM beam_hire_mappings WHERE job_role=? AND location=?', jobRole, location)
  ], { actor, action: path ? 'hire.mapping.save' : 'hire.mapping.remove', subject: path ?? 'hire-mapping', detail: { jobRole, location } })
  return { jobRole, location, path }
}

/** Accepts new identities from the employer's scoped HR credential. The receipt and enrollment share one commit. */
export async function receiveHire(env: Bindings, actor: Actor, request: Request) {
  insist(!request.headers.has('cookie'), 'hire_session_refused', 403)
  insist(/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? ''), 'unsupported_content_type', 415)
  const input = await Input.from(request)
  insist(input.text('type') === 'hire', 'unsupported_hire_event')
  const event = input.text('eventId', { max: 100 })
  const fields = {
    ...mappingKey(input),
    employeeId: input.text('employeeId', { max: 40 }),
    name: input.text('name', { max: 120 }),
    email: input.text('email', { optional: true, max: 254 }) || null,
    hireDate: input.text('hireDate', { max: 10 }),
    timeZone: input.text('timeZone', { optional: true, max: 64 }) || null,
  }
  check(fields)
  const credential = actor.app!.id
  const eventDigest = await digest([credential, event]), payloadDigest = await digest([credential, event, fields])
  const replay = async () => {
    const receipt = await one<{ member: string; revision: string; assignments: string; digest: string; pending: number; erased: number | null }>(env, `SELECT r.member_id AS member, r.path_revision_id AS revision, r.assignments_json AS assignments,
      r.payload_digest AS digest, m.erasure_pending AS pending, m.erased_at AS erased
      FROM beam_hire_receipts r JOIN beam_members m ON m.id=r.member_id WHERE r.credential_id=? AND r.event_digest=?`, credential, eventDigest)
    if (!receipt) return null
    insist(!receipt.pending && receipt.erased === null, 'erased_identity', 409)
    insist(receipt.digest === payloadDigest, 'idempotency_key_reused', 409)
    return { member: receipt.member, pathRevision: receipt.revision, assignments: JSON.parse(receipt.assignments) as string[], replayed: true }
  }
  const earlier = await replay()
  if (earlier) return earlier

  const readMapping = () => one<{ revision: string | null; team: string }>(env, `SELECT p.current_revision_id AS revision, p.team_id AS team
    FROM beam_hire_mappings m JOIN beam_paths p ON p.id=m.path_id WHERE m.job_role=? AND m.location=?`, fields.jobRole, fields.location)
  const mapping = await readMapping()
  insist(mapping?.revision, 'hire_path_not_mapped', 409)
  insist(!actor.teams || actor.teams.includes(mapping.team), 'outside_your_teams', 403)

  const requireNewIdentity = async () => {
    await refuseErasedIdentity(env, [fields.employeeId, fields.email])
    const existing = await one(env, `SELECT 1 FROM beam_members WHERE employee_id=? OR email=?
      UNION ALL SELECT 1 FROM oa_operators WHERE email=? LIMIT 1`, fields.employeeId, fields.email, fields.email)
    insist(!existing, 'hire_identity_already_exists', 409)
  }
  // A different request can commit between the receipt and identity reads.
  const member = newId(), at = now(), pathRevision = mapping.revision
  let assignments: string[]
  try {
    await requireNewIdentity()
    const employeeDigest = await identityDigest(env, fields.employeeId)
    const emailDigest = fields.email ? await identityDigest(env, fields.email) : null
    const plan = await prepareHireAssignments(env, actor, pathRevision, {
      id: member, name: fields.name, hire_date: fields.hireDate, transfer_date: null, time_zone: fields.timeZone,
    }, { location: fields.location, team: mapping.team })
    assignments = plan.ids
    await commit(env, [
      // A skipped member insert forces the dependent role insert to fail, rolling back the batch.
      stmt(env, `INSERT INTO beam_members (id,email,name,created_at,employee_id,job_role,location,hire_date,time_zone)
        SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9
        WHERE NOT EXISTS (SELECT 1 FROM beam_erasure_tombstones WHERE digest IN (?10,?11))
          AND NOT EXISTS (SELECT 1 FROM oa_operators WHERE email=?2)
          AND EXISTS (SELECT 1 FROM beam_hire_mappings m JOIN beam_paths p ON p.id=m.path_id
            WHERE m.job_role=?6 AND m.location=?7 AND p.current_revision_id=?12 AND p.team_id=?13)`,
      member, fields.email, fields.name, at, fields.employeeId, fields.jobRole, fields.location, fields.hireDate, fields.timeZone,
      employeeDigest, emailDigest, pathRevision, mapping.team),
      stmt(env, "INSERT INTO beam_member_roles (member_id,role) VALUES (?,'learner')", member),
      stmt(env, 'INSERT INTO beam_team_members (team_id,member_id) VALUES (?,?)', mapping.team, member),
      ...plan.statements,
      stmt(env, `INSERT INTO beam_hire_receipts (credential_id,event_digest,payload_digest,member_id,path_revision_id,assignments_json)
        VALUES (?,?,?,?,?,?)`, credential, eventDigest, payloadDigest, member, pathRevision, JSON.stringify(assignments)),
    ], { actor, action: 'hire.enroll', subject: member, detail: { pathRevision, team: mapping.team, assignments } })
  } catch (error) {
    const concurrent = await replay()
    if (concurrent) return concurrent
    await requireNewIdentity()
    const current = await readMapping()
    insist(current?.revision === pathRevision && current.team === mapping.team, 'hire_mapping_changed', 409)
    throw error
  }
  // Path assignments, the learner and the receipt are committed. The existing
  // automation controls record their own outcomes and govern explicit replay.
  for (const assignment of assignments) await followOn(env, 'enrollment', { assignment }, 0, true)
  await syncAudiences(env, actor, undefined, false, member)
  return { member, pathRevision, assignments, replayed: false }
}
