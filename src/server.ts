import { beamAgentDoor } from './beam/agent-door/index'
import { entraResponse } from './beam/entra'
import { themeAsset, themeDocument } from './beam/portal-theme'
import { runWebhooks } from './beam/webhooks'
import { runCompliancePrograms, runRenewals } from './beam/renewals'
import { runEscalations } from './beam/escalations'
import { REPORT_CRON, runScheduledReports } from './beam/scheduled-reports'
import { OWNER_CLAIM_STATUS_PATH } from './modules/demo/owner-claim-status.mjs'
import { withDemo } from './modules/demo/index.mjs'
import { withFirstRun, type FirstRunContent } from '@runeditrun/rer/modules/first-run'
import start from '@tanstack/react-start/server-entry'
import { Hono } from 'hono'
import { dispatch } from './base/dispatch'
import { rejectedResponse } from './base/rejected-response'
import { staticAssetResponse } from './base/static-assets'
import { deploymentHealth } from './base/deployment-health'
import { lobbyResponse } from './base/lobby'
import { baseOwnerClaim, setupStateResponse } from './base/setup-state'
import { authResponse, operatorAuth, runtimeBindings, type Bindings } from './auth.server'
import { identity } from './identity'
import { beamResponse } from './beam/http'
import { tabletCookie } from './beam/shared-tablets'
import { seedDemo } from './demo'
import { scheduledInactivity } from './beam/inactivity-scheduled'
import { runUpkeep } from './beam/upkeep'
import { beamImportDoor, importInstallationId } from './beam/movein/door'
import { applyFirstRun } from './beam/first-run'
import firstRun from './first-run.json'
import branding from './branding.json'

const { content } = firstRun as typeof firstRun & { content?: FirstRunContent }
const hasCompany = (env: Bindings) => !!content && env.RER_DEMO !== '1'

const api = new Hono<{ Bindings: Bindings }>()
api.get('/health', (context) => context.json({ status: 'ok', ...deploymentHealth(context.env) }))

// Start documents keep their own cache policy and add no-transform, so no proxy
// rewrites the HTML React hydrates (src/base/hydration/README.md).
function noTransform(response: Response): Response {
  const headers = new Headers(response.headers), policy = headers.get('cache-control')
  headers.set('cache-control', policy ? `${policy}, no-transform` : 'no-transform')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

const worker = {
  async scheduled(controller, env) {
    const bindings = runtimeBindings(env)
    if (controller.cron === REPORT_CRON) return runScheduledReports(bindings, controller.scheduledTime)
    // Independent daily jobs still run when another job fails.
    for (const result of await Promise.allSettled([scheduledInactivity(bindings), runUpkeep(bindings), runEscalations(bindings), runRenewals(bindings), runCompliancePrograms(bindings), runWebhooks(bindings)])) if (result.status === 'rejected') throw result.reason
  },
  async fetch(request, env, execution) {
    const bindings = runtimeBindings(env)
    const agent = await beamAgentDoor(bindings).handle(request)
    if (agent) return agent
    const entraPath = new URL(request.url).pathname
    if (entraPath === '/scim/v2' || entraPath.startsWith('/scim/v2/') || (entraPath.startsWith('/auth/oidc/beam-entra/') && !tabletCookie(request, bindings)) || entraPath === '/api/beam/entra' || entraPath.startsWith('/api/beam/entra/')) {
      const response = await entraResponse(runtimeBindings(env), request, operatorAuth(runtimeBindings(env)))
      if (response) return response
    }
    const imported = await beamImportDoor(request, runtimeBindings(env))
    if (imported) return themeDocument(runtimeBindings(env), imported)
    // Authorization is exclusively Beam's scoped agent door. Never allow a
    // co-present human cookie to turn a bearer request into a form/auth action.
    if (request.headers.has('authorization') && !new URL(request.url).pathname.startsWith('/api/beam/')) {
      return rejectedResponse(request, Response.json({ error: 'agent_scope_forbidden' }, { status: 403, headers: { 'cache-control': 'no-store' } }))
    }
    const themedAsset = await themeAsset(runtimeBindings(env), request)
    if (themedAsset) return themedAsset
    const asset = await staticAssetResponse(request, env)
    if (asset) return asset
    const auth = await authResponse(request, env)
    if (auth) return themeDocument(runtimeBindings(env), auth, new URL(request.url).pathname === '/signin')
    // The installed variant: the Lobby at / and the public claim state it reads.
    const state = await setupStateResponse(request, runtimeBindings(env))
    if (state) return state
    const lobby = hasCompany(env)
      ? await lobbyResponse(request, bindings, identity, baseOwnerClaim, req => operatorAuth(bindings).getSession(req),
        { name: branding.name, signInLine: 'Sign in to access your staff training.' })
      : await lobbyResponse(request, bindings, identity)
    if (lobby) return themeDocument(runtimeBindings(env), lobby)
    const beam = await beamResponse(request, env)
    if (beam && ['/portal/', '/app/portal/', '/app/offline/'].some(prefix => new URL(request.url).pathname.startsWith(prefix))) return beam
    if (beam) return request.headers.has('authorization') && beam.status >= 400 ? rejectedResponse(request, beam) : themeDocument(runtimeBindings(env), beam)
    return dispatch(request, () => api.fetch(request, env, execution), async () => noTransform(await start.fetch(request)))
  },
} satisfies ExportedHandler<Bindings>

const companyWorker = withFirstRun<Bindings, typeof worker>(worker, { content, apply: applyFirstRun })

// The installer reaches the Worker before the owner claim exists. Wait for
// that durable claim so first-run never records a no-op for a new company.
async function workerFor(env: Bindings) {
  return hasCompany(env) && await baseOwnerClaim(env.DB) ? companyWorker : worker
}

export default withDemo({
  async fetch(request, env, execution) {
    // Leave the signed read to withDemo before any onboarding or member provisioning.
    if (new URL(request.url).pathname === OWNER_CLAIM_STATUS_PATH) return new Response(null, { status: 404 })
    return (await workerFor(env)).fetch(request, env, execution)
  },
  async scheduled(controller, env) {
    return (await workerFor(env)).scheduled(controller, env)
  },
} satisfies ExportedHandler<Bindings>, { seed: seedDemo, importDoor: () => ({ key: importInstallationId }) })
