import { html, parse, type DefaultTreeAdapterTypes } from 'parse5'
import { cmi5Evidence } from './cmi5-runtime'
import type { Bindings } from '../../auth.server'
import type { Actor } from '../actor'
import { all, insist, one, sha256Hex } from '../core'
import { page, h, card, backLink, rows } from '../ui/html'
import { playbackSession, runtimeEvidence } from './runtime'

const assetAttributes = new Map([
  ['img', ['src', 'srcset']], ['script', ['src']], ['audio', ['src']], ['video', ['src', 'poster']],
  ['source', ['src', 'srcset']], ['track', ['src']], ['link', ['href', 'imagesrcset']], ['iframe', ['src']],
])
const assetLink = /(?:^|\s)(?:stylesheet|icon|preload|modulepreload)(?:\s|$)/i
const previewHtmlLimit = 1_000_000
const previewWarningLimit = 30

// A srcset URL may contain commas (including data URLs). A trailing comma or
// the comma after its width/density descriptor separates candidates.
function* sourceCandidates(value: string) {
  const candidate = /[\t\n\f\r ,]*([^\t\n\f\r ,][^\t\n\f\r ]*)/y
  for (let match = candidate.exec(value); match; match = candidate.exec(value)) {
    yield match[1].replace(/,+$/, '')
    if (match[1].endsWith(',')) continue
    const separator = value.indexOf(',', candidate.lastIndex)
    if (separator < 0) break
    candidate.lastIndex = separator + 1
  }
}

async function packageCompatibility(env: Bindings, packageId: string, path: string, asset: string, sessionId: string) {
  const files = await all<{ path: string; sha256: string; size: number; media_type: string }>(env,
    'SELECT path,sha256,size,media_type FROM beam_package_assets WHERE package_id=?', packageId)
  const inventory = new Map(files.map(file => [file.path, file]))
  const launch = inventory.get(path)
  const panel = (body: unknown) => card('SCORM compatibility check', body, { id: 'package-compatibility' })
  if (!launch?.media_type.startsWith('text/html') || launch.size > previewHtmlLimit) {
    return panel(h`<p>The check needs a launch HTML file of 1 MB or less.</p>`)
  }
  const object = await env.FILES.get(`sha256/${launch.sha256}`)
  if (!object || object.size !== launch.size) return panel(h`<p>The launch file could not be read for this check.</p>`)
  const bytes = new Uint8Array(await object.arrayBuffer())
  if (await sha256Hex(bytes) !== launch.sha256) return panel(h`<p>The launch file could not be read for this check.</p>`)

  const base = new URL(asset, env.AUTH_ORIGIN), prefix = `/beam-package/${sessionId}/`
  const missing = new Set<string>(), blocked = new Set<string>()
  function check(reference: string, image: boolean, frame: boolean) {
    const value = reference.trim()
    if (!value || value.startsWith('#')) return
    let resolved: URL
    try { resolved = new URL(value, base) } catch { return }
    if ((image && resolved.protocol === 'data:') || (frame && resolved.href === 'about:blank')) return
    if (resolved.origin !== base.origin || !resolved.pathname.startsWith(prefix)) {
      blocked.add(value)
    } else if (!frame) {
      let target: string
      try { target = decodeURIComponent(resolved.pathname.slice(prefix.length)) } catch { target = value }
      if (!inventory.has(target)) missing.add(target)
    }
  }

  // Inspect the launch document as data. The sandbox ignores <base> and
  // resolves relative assets from the launch path within this package.
  const pending: DefaultTreeAdapterTypes.ChildNode[] = [...parse(new TextDecoder().decode(bytes)).childNodes]
  while (pending.length) {
    const node = pending.pop()!
    if ('childNodes' in node) for (const child of node.childNodes) pending.push(child)
    if (!('tagName' in node)) continue
    const attr = (name: string, namespace?: string) => node.attrs.find(item => item.name === name && item.namespace === namespace)?.value
    if (node.namespaceURI === html.NS.SVG && node.tagName === 'image') {
      const value = attr('href') ?? attr('href', html.NS.XLINK)
      if (value) check(value, true, false)
    }
    const attributes = node.namespaceURI === html.NS.HTML ? assetAttributes.get(node.tagName) : undefined
    if (!attributes) continue
    if (node.tagName === 'link' && !assetLink.test(attr('rel') ?? '')) continue
    if (node.tagName === 'iframe' && attr('srcdoc') !== undefined) continue
    for (const name of attributes) {
      const value = attr(name)
      if (!value) continue
      const candidates = name.endsWith('srcset')
      const image = candidates || node.tagName === 'img' || name === 'poster' || (node.tagName === 'link' && attr('as') === 'image')
      for (const reference of candidates ? sourceCandidates(value) : [value]) check(reference, image, node.tagName === 'iframe')
    }
  }

  function warnings(id: string, title: string, values: Set<string>) {
    if (!values.size) return null
    const items = [...values].sort().slice(0, previewWarningLimit).map(value => ({ title: value.length > 500 ? `${value.slice(0, 500)}…` : value }))
    return h`<section aria-labelledby="${id}"><h3 id="${id}">${title}</h3>${rows(items)}${values.size > previewWarningLimit ? h`<p>Showing ${previewWarningLimit} of ${values.size} references.</p>` : null}</section>`
  }
  return panel(h`<p>Checks asset references in the lesson’s launch HTML. Assets loaded by scripts or stylesheets need a manual check.</p>
    ${warnings('package-missing-assets', 'Missing bundled files', missing)}
    ${warnings('package-blocked-assets', 'Blocked external assets', blocked)}
    ${missing.size || blocked.size ? null : h`<p>No missing bundled files or blocked external assets found in the launch HTML.</p>`}`)
}

export async function packagePlayer(env: Bindings, actor: Actor, id: string, url: URL) {
  const saved = await one(env, 'SELECT s.*,r.assignment_id FROM beam_package_sessions s LEFT JOIN beam_package_runs r ON r.id=s.run_id WHERE s.id=?', id)
  insist(saved && saved.actor_id === actor.id && saved.auth_session_id === actor.sessionId, 'not_found', 404)
  const assignment = saved.assignment_id && await one(env, 'SELECT status FROM beam_assignments WHERE id=?', saved.assignment_id)
  if (saved.ended_at || assignment && assignment.status !== 'open') return Response.redirect(`${env.AUTH_ORIGIN}${saved.preview ? `/app/courses/${(await one(env, 'SELECT course_id FROM beam_packages WHERE id=?', saved.package_id))!.course_id}` : `/app/learn/${saved.assignment_id}`}`, 303)
  const { session, pkg, sco, run } = await playbackSession(env, id, actor)
  const back = run ? `/app/learn/${run.assignment_id}` : `/app/courses/${pkg.course_id}`
  const suffixAt = sco.launch.search(/[?#]/)
  const path = suffixAt < 0 ? sco.launch : sco.launch.slice(0, suffixAt), suffix = suffixAt < 0 ? '' : sco.launch.slice(suffixAt)
  const asset = pkg.standard === 'cmi5' ? JSON.parse(session.initial_json).cmi5Asset as string : `/beam-package/${id}/${path.split('/').map(encodeURIComponent).join('/')}${suffix}`
  const compatibility = session.preview && pkg.standard !== 'cmi5' ? await packageCompatibility(env, pkg.id, path, asset, id) : null
  const response = page(sco.title, actor, h`${backLink(back, session.preview ? 'Back to course editor' : 'Back to course')}<h1>${sco.title}</h1><p>${pkg.title} · ${pkg.standard === 'cmi5' ? 'cmi5' : `SCORM ${pkg.standard}`} ${session.preview ? ' · Preview: training is not recorded' : ''}</p>${compatibility}<section class="card" data-package-player data-session="${id}" data-version="${session.version}" data-preview="${session.preview}" data-back="${back}"><p role="status" data-package-status>${session.preview ? 'Preview ready.' : 'Ready. Use the package’s Save or Exit control before leaving.'}</p><iframe title="${sco.title}" src="${asset}" sandbox="allow-scripts" referrerpolicy="no-referrer" class="package-frame"></iframe><p><a class="button secondary" href="${back}">Return to course</a></p></section>`, { current: session.preview ? '/app/courses' : '/app/learning', url, ...(pkg.standard === 'cmi5' ? {} : { script: '/beam-package-player.js' }) })
  response.headers.set('content-security-policy', response.headers.get('content-security-policy') + "; frame-src 'self'; connect-src 'self'")
  response.headers.set('referrer-policy', 'no-referrer')
  return response
}
export async function packageEvidencePage(env: Bindings, actor: Actor, assignment: string, url: URL) {
  const evidence = await runtimeEvidence(env, actor, assignment)
  const cmi5 = await cmi5Evidence(env, actor, assignment)
  return page('Package runtime evidence', actor, h`${backLink(`/app/learn/${assignment}`, 'Back to course')}<h1>Package runtime evidence</h1><div class="xapi-details">${evidence.runs.map(run => card('Recorded runtime', h`<p>Total time: ${run.total_time} seconds · ${run.version} saves</p><dl>${Object.entries(run.state).map(([key, value]) => h`<dt>${key}</dt><dd>${value}</dd>`)}</dl>`, { id: `run-${run.id}` }))}${cmi5.sessions.map(session => card(`cmi5 session ${session.session_uuid}`, h`<p>Registration ${session.registration} · ${session.lifecycle}${session.resumed ? ' · resumed' : ''}</p>${cmi5.statements.filter(s => s.session_id === session.id).map(s => h`<h3>${s.verb} · ${s.status}</h3><pre>${JSON.stringify(s.statement, null, 2)}</pre>`)}`))}${card('Raw runtime events', rows(evidence.events.map(event => ({ title: event.event, meta: JSON.stringify(event.values) }))))}</div>`, { current: '/app/learning', url })
}
