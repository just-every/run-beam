import { assertMicrosoftSources } from './microsoft/rights'
import { refuseErasedIdentity } from './erasure-fence'
import { markLocaleSourceChange } from './course-locales'
// Flow 2: owned source documents and media with provenance, licence evidence
// and a responsible reviewer. Versions are immutable; a new version flags every
// course whose current material cites an earlier one (procedure maintenance).
import type { Bindings } from '../auth.server'
import { askAgainStatements } from './acknowledgments'
import { requireRole, type Actor } from './actor'
import { all, commit, insist, newId, now, one, sha256Hex, stmt, type Row } from './core'
import { serve, store } from './files'
import { courseUnits } from './scope'
import type { Input } from './input'

const LICENCES = ['owned', 'licensed', 'permission']
export const SOURCE_BYTES = 25_000_000

export async function createSource(env: Bindings, actor: Actor, input: Input) {
  requireRole(actor, 'author')
  const title = input.text('title', { max: 160 })
  const licence = input.text('licence')
  insist(LICENCES.includes(licence), 'invalid_licence')
  const evidence = input.text('licenceEvidence', { max: 2000 })
  const reviewer = input.text('reviewer')
  insist(await one(env, 'SELECT 1 FROM beam_members WHERE id = ?', reviewer), 'reviewer_not_found', 404)
  const provenance = input.text('provenance', { max: 2000 })
  const file = (await input.file('file', { maxBytes: SOURCE_BYTES }))!
  const stored = await store(env, file)
  const id = newId(), versionId = newId(), at = now()
  await commit(env, [
    stmt(env, 'INSERT INTO beam_sources (id, title, licence, licence_evidence, reviewer_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, title, licence, evidence, reviewer, actor.id, at),
    stmt(env, 'INSERT INTO beam_source_versions (id, source_id, number, filename, media_type, size, sha256, provenance, uploaded_by, uploaded_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)', versionId, id, stored.filename, stored.mediaType, stored.size, stored.sha256, provenance, actor.id, at),
  ], { actor, action: 'source.create', subject: id, detail: { title, licence, sha256: stored.sha256 } })
  return { id, versionId, ...stored }
}

export async function addSourceVersion(env: Bindings, actor: Actor, input: Input, microsoft = false) {
  requireRole(actor, 'author')
  const sourceId = input.text('source')
  insist(microsoft || !await one(env, 'SELECT 1 FROM beam_microsoft_sources WHERE source_id=?', sourceId), 'microsoft_sync_required', 409)
  await assertMicrosoftSources(env, sourceId)
  const source = await one(env, `SELECT id FROM beam_sources WHERE id=? AND erased_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM beam_erasure_jobs e WHERE e.kind='source' AND e.subject_id=beam_sources.id AND e.state!='complete')`, sourceId)
  insist(source, 'source_not_found', 404)
  const provenance = input.text('provenance', { max: 2000 })
  const file = (await input.file('file', { maxBytes: SOURCE_BYTES }))!
  await refuseErasedIdentity(env, [`file:${await sha256Hex(file.bytes)}`])
  const upload = newId()
  // Admission and erasure serialize in D1 before any object-store write. Keep
  // unresolved custody after an interrupted write; a timer cannot prove cleanup.
  await stmt(env, 'INSERT INTO beam_source_uploads(id,source_id,started_at) VALUES(?,?,?)', upload, sourceId, now()).run()
  const stored = await store(env, file)
  insist(await one(env, `SELECT 1 FROM beam_sources WHERE id=? AND erased_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM beam_erasure_jobs e WHERE e.kind='source' AND e.subject_id=beam_sources.id AND e.state!='complete')`, sourceId), 'source_not_found', 404)
  const latest = await one<{ number: number }>(env, 'SELECT MAX(number) AS number FROM beam_source_versions WHERE source_id = ?', sourceId)
  const id = newId(), number = (latest?.number ?? 0) + 1, at = now()
  // Courses whose published lessons, packages or xAPI activities cite an earlier version of this source.
  const cited = await all<{ course_id: string; version_id: string }>(env, `SELECT DISTINCT c.id AS course_id, v.id AS version_id
    FROM beam_courses c JOIN beam_lesson_revisions l ON l.course_revision_id = c.published_revision_id
    JOIN json_each(l.source_version_ids) j JOIN beam_source_versions v ON v.id = j.value
    WHERE v.source_id = ?
    UNION
    SELECT DISTINCT c.id AS course_id, v.id AS version_id
    FROM beam_courses c JOIN beam_revision_packages r ON r.course_revision_id = c.published_revision_id
    JOIN beam_packages p ON p.id = r.package_id
    JOIN json_each(p.source_version_ids) j JOIN beam_source_versions v ON v.id = j.value
    WHERE v.source_id = ?
    UNION
    SELECT DISTINCT c.id AS course_id, v.id AS version_id
    FROM beam_courses c JOIN beam_revision_xapi r ON r.course_revision_id = c.published_revision_id
    JOIN beam_xapi_activities a ON a.id = r.activity_id
    JOIN json_each(a.source_version_ids) j JOIN beam_source_versions v ON v.id = j.value
    WHERE v.source_id = ?`, sourceId, sourceId, sourceId)
  await commit(env, [
    stmt(env, 'INSERT INTO beam_source_versions (id, source_id, number, filename, media_type, size, sha256, provenance, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', id, sourceId, number, stored.filename, stored.mediaType, stored.size, stored.sha256, provenance, actor.id, at),
    stmt(env, 'DELETE FROM beam_source_uploads WHERE id=?', upload),
    ...askAgainStatements(env, actor, sourceId, id, at),
    ...cited.map(row => stmt(env, "INSERT OR IGNORE INTO beam_source_notices (id, course_id, source_id, previous_version_id, new_version_id, state, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)", newId(), row.course_id, sourceId, row.version_id, id, at)),
  ], { actor, action: 'source.version', subject: sourceId, detail: { number, sha256: stored.sha256, flaggedCourses: cited.map(row => row.course_id) } })
  await markLocaleSourceChange(env, { source: sourceId, newVersion: id })
  return { id, number, flaggedCourses: [...new Set(cited.map(row => row.course_id))], ...stored }
}

export async function listSources(env: Bindings, actor: Actor) {
  requireRole(actor, 'author', 'reviewer', 'manager')
  const available = await all(env, `SELECT source_id FROM beam_microsoft_sources WHERE state='available'`)
  for (const row of available) await assertMicrosoftSources(env, row.source_id).catch(error => { if (error.code !== 'microsoft_source_rights_revoked') throw error })
  return await all(env, `SELECT s.id, s.title, s.licence, s.licence_evidence AS licenceEvidence, s.reviewer_id AS reviewer, s.created_at AS createdAt,
    (SELECT json_group_array(json_object('id', v.id, 'number', v.number, 'filename', v.filename, 'mediaType', v.media_type, 'size', v.size, 'sha256', v.sha256, 'provenance', v.provenance, 'uploadedBy', v.uploaded_by, 'uploadedAt', v.uploaded_at)) FROM (SELECT * FROM beam_source_versions WHERE source_id = s.id ORDER BY number) v) AS versions
    FROM beam_sources s WHERE NOT EXISTS(SELECT 1 FROM beam_microsoft_sources m LEFT JOIN beam_microsoft_connection c ON c.singleton=1 WHERE m.source_id=s.id AND (m.state='revoked' OR coalesce(c.enabled,0)=0 OR m.connection_version<>c.version)) ORDER BY s.title`).then(rows => rows.map(row => ({ ...row, versions: JSON.parse(row.versions) }) as Row))
}

/** Staff may open any source version; a learner one cited by a course revision assigned to them, inside its access window (AUTO-009). */
export async function sourceFile(env: Bindings, actor: Actor, versionId: string, download: boolean, range: string | null = null) {
  const version = await one(env, 'SELECT v.filename, v.media_type AS mediaType, v.size, v.sha256 FROM beam_source_versions v JOIN beam_sources s ON s.id=v.source_id WHERE v.id = ? AND s.erased_at IS NULL', versionId)
  insist(version, 'not_found', 404)
  const staff = actor.owner || ['author', 'reviewer', 'manager'].some(role => actor.roles.has(role as never))
  const authored = !staff && await one(env, `SELECT 1 FROM beam_courses c, json_each(c.draft_json, '$.lessons') l, json_each(l.value, '$.sources') s WHERE s.value = ? AND (c.id IN (SELECT value FROM json_each(?)) OR c.unit_id IN (SELECT value FROM json_each(?))) LIMIT 1`, versionId, JSON.stringify(actor.authorOf), JSON.stringify(courseUnits(actor)))
  const activeVideoAccess = version.mediaType.startsWith('video/') ? `
    AND a.status IN ('open', 'completed')
    AND (a.prerequisite_course_id IS NULL OR EXISTS (
      SELECT 1 FROM beam_completions c WHERE c.learner_id=a.learner_id AND c.course_id=a.prerequisite_course_id
      AND (c.expires_at IS NULL OR c.expires_at > ?)))` : ''
  const at = now()
  const cited = staff || authored || await one(env, `SELECT 1 FROM beam_assignments a JOIN beam_lesson_revisions l ON l.course_revision_id = a.course_revision_id
    JOIN json_each(l.source_version_ids) j WHERE a.learner_id = ? AND j.value = ?
    AND (a.access_opens_at IS NULL OR a.access_opens_at <= ?) AND (a.access_closes_at IS NULL OR a.access_closes_at > ?)
    ${activeVideoAccess} LIMIT 1`, actor.id, versionId, at, at, ...(activeVideoAccess ? [at] : []))
  insist(cited, 'not_found', 404)
  await assertMicrosoftSources(env, versionId)
  return serve(env, version as never, { download, range })
}
