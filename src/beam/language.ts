import type { Bindings } from '../auth.server'
import { requireOwner, type Actor } from './actor'
import { all, commit, insist, now, one, stmt } from './core'
import type { Input } from './input'
export const LANGUAGES = ['en-US', 'es-US'] as const
export type Language = typeof LANGUAGES[number]
export function supportedLanguage(value: string | null | undefined): Language | null {
  if (/^es(?:-US)?$/i.test(value ?? '')) return 'es-US'
  if (/^en(?:-US)?$/i.test(value ?? '')) return 'en-US'
  return null
}
/** Unsupported HRIS/directory preferences fall through without losing their original stored value.
 * Conflicting team defaults use the lowest stable team id; location takes precedence over every team. */
export function languagePreferenceSql(memberId: string) {
  return `SELECT language, source FROM (
    SELECT CASE lower(language) WHEN 'es' THEN 'es-US' WHEN 'es-us' THEN 'es-US'
      WHEN 'en' THEN 'en-US' WHEN 'en-us' THEN 'en-US' END AS language, 'person' AS source, 1 AS priority, '' AS scope
    FROM beam_members WHERE id=${memberId}
    UNION ALL
    SELECT d.language, 'location', 2, d.scope FROM beam_language_defaults d
    JOIN beam_members person ON person.location=d.scope WHERE person.id=${memberId} AND person.location<>'' AND d.kind='location'
    UNION ALL
    SELECT d.language, 'team', 3, d.scope FROM beam_language_defaults d
    JOIN beam_team_members tm ON tm.team_id=d.scope WHERE tm.member_id=${memberId} AND d.kind='team'
    UNION ALL
    SELECT language, 'installation', 4, scope FROM beam_language_defaults WHERE kind='installation' AND scope=''
    UNION ALL SELECT 'en-US', 'installation', 5, ''
  ) WHERE language IS NOT NULL ORDER BY priority, scope LIMIT 1`
}

export async function languagePreference(env: Bindings, member: string) {
  return (await one<{ language: Language; source: string }>(env, languagePreferenceSql('?1'), member))!
}
export async function setMyLanguage(env: Bindings, actor: Actor, input: Input) {
  insist(!actor.agent && !actor.viewAs, 'human_session_required', 403)
  const value = input.text('language', { max: 16 }), language = value === 'default' ? null : supportedLanguage(value)
  insist(value === 'default' || language, 'unsupported_language')
  await commit(env, [stmt(env, 'UPDATE beam_members SET language=? WHERE id=?', language, actor.id)], { actor, action: 'language.change', subject: actor.id, detail: { language } })
  return await languagePreference(env, actor.id)
}
export async function setLanguageDefault(env: Bindings, actor: Actor, input: Input) {
  requireOwner(actor)
  insist(!actor.agent, 'human_session_required', 403)
  const kind = input.text('kind'), scope = input.text('scope', { optional: true, max: 160 }), language = supportedLanguage(input.text('language', { max: 16 }))
  insist(['installation', 'team', 'location'].includes(kind) && language, 'invalid_language_default')
  if (kind === 'installation') insist(scope === '', 'invalid_language_scope')
  else if (kind === 'team') insist(await one(env, 'SELECT 1 FROM beam_teams WHERE id=?', scope), 'team_not_found', 404)
  else insist(scope && await one(env, 'SELECT 1 FROM beam_members WHERE location=?', scope), 'location_not_found', 404)
  await commit(env, [stmt(env, 'INSERT INTO beam_language_defaults VALUES(?,?,?,?,?) ON CONFLICT(kind,scope) DO UPDATE SET language=excluded.language,updated_by=excluded.updated_by,updated_at=excluded.updated_at', kind, scope, language, actor.id, now())], { actor, action: 'language.default', subject: scope || 'installation', detail: { kind, scope, language } })
  return { kind, scope, language }
}
export async function languageSettings(env: Bindings, actor: Actor) {
  const preference = await languagePreference(env, actor.id)
  return { ...preference, defaults: actor.owner ? await all(env, 'SELECT kind,scope,language FROM beam_language_defaults ORDER BY kind,scope') : undefined }
}
