import { createOwnerMailProofHandler } from '@runeditrun/rer/modules/operator-auth'
import { entraAuth, entraSessionAllowed } from './beam/entra'
import { entraProviderConfig } from './beam/entra/oidc'
import { frontlineResponse } from './beam/frontline-auth'
import { hasTabletSession, tabletSession } from './beam/shared-tablets'
import { sharedTabletResponse } from './beam/tablet-auth'
import { supportedLanguage } from './beam/language'
import { signInDocument, signInMail } from './beam/signin'
import { samlResponse, samlSignInLinks } from './beam/saml'
import { createDependencies } from './modules/dependencies/index.mjs'
import { createIdpOwnerClaimHandler, createOwnerClaimHandler } from './modules/owner-claim/index.mjs'
import { firstRunResponse } from './base/setup'
import { fontDocumentResponse } from './base/font-response'
import { AuthError, createOperatorAuth, createAuthHandler, createSignInHandler, defaultRolePolicy, devGate, devNotFound, isActiveOperator, type AuthConfig, type RolePolicy } from './modules/operator-auth/index.mjs'
import { operatorMail } from './mail.server.mjs'
import branding from './branding.json'
import type { ScheduledPolicy } from './modules/operator-auth/scheduled/index.mjs'
import { createBusinessSettings, type BusinessManifest } from './modules/business-settings/index'

export { actorFor } from './beam/agent-door/actor'
export { people } from './beam/agent-door/people'

// The edition's declared theme (public/rer-theme.css), as Base frames link it.
const theme = { href: '/rer-theme.css', productName: branding.name, accentColor: branding.primaryColor }

export interface Bindings {
 /** Server-held Microsoft credentials; never persisted in learning records or archives. */
 ENTRA_TENANT_ID?: string
 ENTRA_CLIENT_ID?: string
 ENTRA_CLIENT_SECRET?: string
 ENTRA_SCIM_TOKEN?: string

 /** Server-held, read-scoped Gusto token; never stored in learning archives. */
 GUSTO_ACCESS_TOKEN?: string
 /** Server-managed trusted HTTPS receiver hostnames, comma-separated; empty denies outbound webhooks. */
 BEAM_WEBHOOK_HOSTS?: string
 /** Server-admitted external LTI tool hostnames; empty denies registrations and launches. */
 BEAM_LTI_HOSTS?: string
 /** Owner-admitted LRS and learning activity hosts; empty denies external xAPI connections. */
 BEAM_XAPI_HOSTS?: string
 /** Isolated local qualification only; effective solely when AUTH_ORIGIN is loopback. */
 BEAM_XAPI_LOCAL_SANDBOX?: string
 DB: D1Database
 /** Content-addressed source, evidence and attachment bytes. */
 FILES: R2Bucket
 /** Built browser files; hosted deploys run the Worker first (staticAssetResponse). */
 ASSETS?: Fetcher
 RER_DEPLOY_SOURCE?: string
 RER_DEPLOY_FINGERPRINT?: string
 RER_VERSION?: { id: string }
 IDENTITY_PROVIDER?: string
 AUTH_ORIGIN: string
 AUTH_LOCAL?: string
 RER_DEV_ORIGIN?: string
 /** Local runtimes only: the checkout's key gate and dev identity switch. Deploy refuses both. */
 RER_MODELS_SERVICE?: string
 RER_MODELS_KEY?: string
 RER_DEV_KEY?: string
 RER_DEV_IDENTITY?: string
 RER_INSTALLATION_ID?: string
 RER_IMPORT_DOOR?: string
 /** Public Business verification configuration, supplied by the linked installation. */
 RER_BUSINESS_TRUST?: string
 /** A signed owner claim's issuer, installation and public keys (a hosted demo's front sets them). */
 RER_OWNER_CLAIM_APP_ORIGIN?: string
 RER_OWNER_CLAIM_ISSUER?: string
 RER_OWNER_CLAIM_INSTALLATION_ID?: string
 RER_OWNER_CLAIM_PUBLIC_KEYS?: string
 /** Demo runtimes only (`rer demo`, the hosted demo): modules/demo's switch and the demo's end. Deploy refuses RER_DEMO. */
 RER_DEMO?: string
 RER_DEMO_EXPIRES?: string
 RER_MANAGEMENT_ORIGIN?: string
 OWNER_EMAIL: string
 SESSION_SECRET: string
 INSTALLATION_KEY?: string
 INSTALLATION_KEY_PREVIOUS?: string
 SETUP_TOKEN?: string
 MAIL_PROVIDER?: 'none' | 'development' | 'resend' | 'sendgrid' | 'cloudflare' | 'rer'
 MAIL_RELAY_URL?: string
 MAIL_FROM?: string
 MAIL_API_KEY?: string
 MAIL_ACCOUNT_ID?: string
}

export const runtimeBindings = (env: Bindings): Bindings => env.RER_DEV_ORIGIN && env.AUTH_LOCAL === 'true' ? { ...env, AUTH_ORIGIN: env.RER_DEV_ORIGIN } : env
export const authConfig = (env: Bindings): AuthConfig => ({ dependencies: true, origin: env.AUTH_ORIGIN, local: env.AUTH_LOCAL === 'true', OWNER_EMAIL: env.OWNER_EMAIL, SESSION_SECRET: env.SESSION_SECRET, INSTALLATION_KEY: env.INSTALLATION_KEY, INSTALLATION_KEY_PREVIOUS: env.INSTALLATION_KEY_PREVIOUS, SETUP_TOKEN: env.SETUP_TOKEN, MAIL_FROM: env.MAIL_PROVIDER === 'none' ? undefined : env.MAIL_FROM, branding: { productName: branding.name, accentColor: branding.primaryColor, signInPath: '/signin', theme: theme.href } })
const ownerMailProof = createOwnerMailProofHandler((env: Bindings) => ({
 db: env.DB, config: authConfig(env), mailSender: operatorMail(env), mailProofDeployment: env,
}))

// ORG-002: a learning administrator under an active grant may invite members, as Base's admin role may. Their only door
// for it is Beam's People form (src/beam/people.ts), which places each invitee in their units' teams; an invitation
// they sent stops admitting once their grant ends, because Base checks the issuer again when it is used.
const rolePolicy = (env: Bindings): RolePolicy => async input => defaultRolePolicy(input)
 || (input.action === 'operators:invite' && input.role === 'member' && isActiveOperator(input.actor)
  && !!await env.DB.prepare('SELECT 1 FROM beam_admin_grants g JOIN beam_members m ON m.id = g.member_id WHERE m.operator_id = ? AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > ?)').bind(input.actor.id, Date.now()).first())

const businessManifest: BusinessManifest = {
 settings: 1,
 values: ['display_name'],
 team: { roles: { admin: 'admin', member: 'member' } },
}

/** The team-side auth uses the same native policy without recursively constructing settings. */
export function businessSettings(env: Bindings) {
 const team = createOperatorAuth({ db: env.DB, config: authConfig(env), mailSender: operatorMail(env),
  rolePolicy: rolePolicy(env), clientIp: request => request.headers.get('CF-Connecting-IP') ?? '' }).businessTeam
 return createBusinessSettings({ db: env.DB, trust: env.RER_BUSINESS_TRUST, business: businessManifest, team })
}

export function operatorAuth(env: Bindings, scheduledPolicies?: () => ScheduledPolicy[], scheduledGuard?: RolePolicy, mailSender = operatorMail(env)) {
 const settings = businessSettings(env)
 const createAuth = (config: AuthConfig) => createOperatorAuth({ db: env.DB, config, businessSettings: settings, mailSender, scheduledPolicies, hooks: { beforeMagicLink: async ({ operator }) => !await env.DB.prepare('SELECT 1 FROM beam_members m JOIN beam_frontline_credentials c ON c.member_id=m.id WHERE m.operator_id=? AND m.email IS NULL').bind(operator.id).first() && !operator.email.endsWith('@frontline.invalid') }, rolePolicy: async input => await rolePolicy(env)(input) && (!scheduledGuard || await scheduledGuard(input)), clientIp: request => request.headers.get('CF-Connecting-IP') ?? '' })
 const auth = createAuth(authConfig(env))
 // Resolve registration at each settings operation so disconnected or unready
 // Entra cannot enable sign-in. Only the controls use this Base instance:
 // OIDC admission remains in entraAuth with Beam's reviewed-subject checks.
 const providerControls = async () => createAuth({ ...authConfig(env), ...await entraProviderConfig(env) })
 return { ...auth,
  ...(env.MAIL_PROVIDER === 'none' ? {
   emailSignInAvailable: false,
   async requestMagicLink(...args: Parameters<typeof auth.requestMagicLink>) {
    try { return await auth.requestMagicLink(...args) }
    catch (error) {
     if (error instanceof AuthError && error.code === 'mail_unavailable') throw new AuthError('mail_off', error.status)
     throw error
    }
   },
  } : {}),
  identitySettings: async (request: Request) => (await providerControls()).identitySettings(request),
  setIdentitySettings: async (request: Request, input: { idpSignIn: boolean }) => (await providerControls()).setIdentitySettings(request, input),
  async hasTabletSession(request: Request) {
   const session = await auth.getSession(request)
   return session?.kind === 'password' && await hasTabletSession(env, session.id)
  },
  getSession: async (request: Request) => { const session = await auth.getSession(request); return session && await entraSessionAllowed(env, session.operator.id) ? tabletSession(env, request, session) : null } }
}

export async function authResponse(request: Request, original: Bindings): Promise<Response | null> {
 const response = await configuredAuthResponse(request, original)
 const { provisionImportDoor } = await import('./beam/movein/provision')
 await provisionImportDoor(runtimeBindings(original))
 return response
}

async function configuredAuthResponse(request: Request, original: Bindings): Promise<Response | null> {
 const env = runtimeBindings(original), url = new URL(request.url)
 const proof = await ownerMailProof(request, env)
 if (proof) return proof
 const tablet = await sharedTabletResponse(env, request)
 if (tablet) return tablet
 const settings = await businessSettings(env).handle(request)
 if (settings) return settings
 if (url.pathname.startsWith('/.well-known/rer-') || url.pathname.startsWith('/auth/dependencies/')) {
  const linked = await createDependencies({ db: env.DB, INSTALLATION_KEY: env.INSTALLATION_KEY, INSTALLATION_KEY_PREVIOUS: env.INSTALLATION_KEY_PREVIOUS, origin: env.AUTH_ORIGIN, name: branding.name, provider: env.IDENTITY_PROVIDER, local: env.AUTH_LOCAL === 'true', auth: operatorAuth(env), claimOwner: token => createIdpOwnerClaimHandler({db:env.DB,authConfig:authConfig(env),clientIp:()=>request.headers.get('CF-Connecting-IP')??''})(new Request(env.AUTH_ORIGIN+'/auth/owner-claim',{method:'POST',headers:{Host:new URL(env.AUTH_ORIGIN).host,Origin:env.AUTH_ORIGIN,'Content-Type':'application/json'},body:JSON.stringify({token})})) }).handle(request)
  if (linked) return linked
 }
 const frontline = await frontlineResponse(env, request)
 if (frontline) return frontline
 const saml = await samlResponse(env, request)
 if (saml) return saml
 // A signed owner claim (a hosted demo's front) when its keys are configured; a missing part fails closed.
 if (url.pathname === '/auth/owner-claim' && env.RER_OWNER_CLAIM_PUBLIC_KEYS) {
  const signed = await createOwnerClaimHandler({ db: env.DB, authConfig: authConfig(env), clientIp: req => req.headers.get('CF-Connecting-IP') ?? '', issuer: env.RER_OWNER_CLAIM_ISSUER ?? '', installationId: env.RER_OWNER_CLAIM_INSTALLATION_ID ?? '', appOrigin: env.RER_OWNER_CLAIM_APP_ORIGIN ?? env.AUTH_ORIGIN, expectedEmail: env.OWNER_EMAIL, publicKeys: JSON.parse(env.RER_OWNER_CLAIM_PUBLIC_KEYS) })(request)
  if (signed) return signed
 }
 if (url.pathname === '/auth/owner-claim') return createIdpOwnerClaimHandler({db:env.DB,authConfig:authConfig(env),clientIp:req=>req.headers.get('CF-Connecting-IP')??''})(request)
 // The key exchange answers only a local runtime holding RER_DEV_KEY.
 if (url.pathname === '/__dev/key') {
  const gate = devGate({ key: env.RER_DEV_KEY, origin: env.AUTH_ORIGIN, local: env.AUTH_LOCAL === 'true' })
  return gate ? await gate.exchange(request) ?? devNotFound() : devNotFound()
 }
 // The shared server-rendered sign-in page: plain forms that work before any script.
 if (url.pathname === '/signin') {
  const page = await createSignInHandler(await entraAuth(env, operatorAuth(env)), { defaultReturnTo: '/setup', links: () => samlSignInLinks(env) })(request)
  if (page) return fontDocumentResponse(await signInDocument(page, url, supportedLanguage(url.searchParams.get('lang')) ?? 'en-US'))
 }
 // Base's own invitation door stays the owner's: everyone else invites through Beam's People form.
 if (url.pathname === '/auth/invite') {
  const session = await operatorAuth(env).getSession(request)
  if (session && session.operator.role !== 'owner') return Response.json({ error: 'forbidden' }, { status: 403 })
 }
 if (url.pathname === '/auth/policies' || url.pathname === '/auth/policy-runs' || url.pathname.startsWith('/auth/policy/')) {
  const { inactivityAuth } = await import('./beam/inactivity-scheduled')
  return createAuthHandler(await inactivityAuth(env))(request)
 }
 if (url.pathname.startsWith('/auth/')) return fontDocumentResponse(await authRoute(request, env, url))
 if (url.pathname === '/setup' || url.pathname === '/app' || url.pathname.startsWith('/app/')) {
  const setup = await firstRunResponse(request, env, operatorAuth(env), { theme })
  if (setup) return setup
 }
 return null
}

async function authRoute(request: Request, env: Bindings, url: URL) {
 const language = supportedLanguage(url.searchParams.get('lang'))
 const requestingLink = url.pathname === '/auth/magic-link' && request.method === 'POST'
 const sender = language && requestingLink ? signInMail(operatorMail(env), env.AUTH_ORIGIN, language) : undefined
 const auth = operatorAuth(env, undefined, undefined, sender)
 const handle = createAuthHandler(auth)
 const response = await handle(request)
 if (!response) return response
 if (requestingLink && language && response.status === 303) {
  const location = response.headers.get('location')
  if (location) {
   const target = new URL(location, url.origin)
   if (target.origin === url.origin && target.pathname === auth.presentation.signInPath) {
    const headers = new Headers(response.headers)
    target.searchParams.set('lang', language)
    headers.set('location', target.pathname + target.search)
    return new Response(null, { status: response.status, headers })
   }
  }
 }
 if (url.pathname !== '/auth/confirm') return response
 if (request.method !== 'POST') return signInDocument(response, url, language ?? 'en-US')
 // A page opened before expiry can still be submitted afterward. Use the same
 // shared recovery document as an expired GET, leaving API errors as JSON.
 const form = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/x-www-form-urlencoded'
 if (!language || !form || response.status !== 400 || (await response.clone().json<{ error?: string }>()).error !== 'invalid_or_expired') return response
 const host = request.headers.get('host')
 const recovery = await handle(new Request(new URL(url.pathname, url.origin), { headers: host ? { host } : {} }))
 return recovery ? signInDocument(recovery, url, language) : response
}
