import type { Bindings } from '../../auth.server'
import { sha256 } from '../../modules/import-kit/src/d1/index'
import { all, insist } from '../core'

export async function importIdentityGuard(env: Bindings) {
  const erased = new Set((await all<{digest: string}>(env, 'SELECT digest FROM beam_erasure_tombstones')).map(row => row.digest))
  const portability = await all<{source_identity: string}>(env, 'SELECT source_identity FROM rer_portability_state WHERE id=1')
  const refuse = (value: unknown): void => {
    if (typeof value === 'string') {
      insist(!erased.has(sha256(`${portability[0]?.source_identity}\0identity\0${value.trim().toLowerCase()}`)), 'erased_identity', 409)
    } else if (Array.isArray(value)) value.forEach(refuse)
    else if (value && typeof value === 'object') Object.values(value).forEach(refuse)
  }
  return refuse
}
