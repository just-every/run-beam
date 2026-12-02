// Server-rendered forms carry only retained plan ids and reviewed fingerprints.
// Calls enter the same public operator handler with the original owner cookie
// and CSRF headers; there is no privileged second apply implementation.
import type { Bindings } from '../../auth.server'
import { BeamError, insist, one } from '../core'
import { beamImportDoor, importInstallationId } from './door'

type ImportForm = {uploadId: string; catchup?: boolean} | {planId: string; reviewedFingerprint?: string; offset?: number}

export async function operatorCall(env: Bindings, request: Request, action: string, body: ImportForm): Promise<any> {
  const retained = 'uploadId' in body
    ? await one<{namespace: string}>(env, 'SELECT namespace FROM ik_door_uploads WHERE id=? AND installation_id=?', body.uploadId, importInstallationId)
    : await one<{namespace: string}>(env, 'SELECT namespace FROM ik_door_plans WHERE id=? AND installation_id=?', body.planId, importInstallationId)
  insist(retained, 'uploadId' in body ? 'upload_not_found' : 'plan_not_found', 404)
  const headers = new Headers(request.headers)
  headers.set('Content-Type', 'application/json')
  headers.set('X-Import-Source', retained.namespace)
  headers.delete('Content-Length')
  const response = await beamImportDoor(new Request(new URL(`/api/operator/import/${action}`, env.AUTH_ORIGIN), {
    method: 'POST', headers, body: JSON.stringify(body),
  }), env)
  insist(response, 'import_door_unavailable', 503)
  const value = await response.json() as any
  if (!response.ok) throw new BeamError(value.error, response.status, value.details)
  return { ...value, namespace: retained.namespace }
}
