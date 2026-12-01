import type { Bindings } from '../../auth.server'
import type { Actor } from '../actor'
import { hireMappings } from '../connect/hire-events'
import { all } from '../core'
import { card, field, form, h, hidden, select } from './html'

const RETURN = '/app/integrations'

export async function hireEnrollmentCard(env: Bindings, actor: Actor) {
  const [mappings, paths] = await Promise.all([
    hireMappings(env, actor),
    all<{ id: string; name: string; team: string }>(env, `SELECT p.id,p.name,t.name AS team FROM beam_paths p
      JOIN beam_teams t ON t.id=p.team_id WHERE p.current_revision_id IS NOT NULL ORDER BY p.name,t.name`),
  ])
  const saved = mappings.length
    ? h`<div class="table-wrap"><table class="stacked"><thead><tr><th scope="col">Job role</th><th scope="col">Site</th><th scope="col">Path and team</th><th scope="col">Actions</th></tr></thead>
      <tbody>${mappings.map(item => h`<tr><td>${item.jobRole}</td><td>${item.location}</td><td>${item.pathName} · ${item.team}</td><td>${form('hire-mapping.save', RETURN, [hidden('jobRole', item.jobRole), hidden('location', item.location), hidden('remove', 'yes')], 'Remove', { secondary: true })}</td></tr>`)}</tbody></table></div>`
    : h`<p>No job roles and sites mapped yet.</p>`
  const configure = paths.length
    ? form('hire-mapping.save', RETURN, [
      field('Job role in your HR system', 'jobRole'), field('Site in your HR system', 'location'),
      select('Onboarding path', 'path', paths.map(path => ({ value: path.id, label: `${path.name} · ${path.team}` })), '', { blank: 'Choose a path' }),
    ], 'Save mapping')
    : h`<p><a href="/app/paths">Create a path and save its requirements</a> to start mapping hires.</p>`
  return card('Automatic new-hire enrollment', h`
    <p>Match the HR system’s job role and site exactly. New hires join the selected path’s team and receive its current requirements.</p>
    ${saved}${configure}
    <details><summary>Connect your HR system</summary>
      <p>Issue a <code>hires.write</code> credential on <a href="/app/access">Access</a>. Configure your HR system or an employer-operated connector to make authenticated requests with that bearer credential.</p>
      <p><code>POST ${env.AUTH_ORIGIN}/api/beam/v1/hire-events</code></p>
      <pre>${JSON.stringify({ type: 'hire', eventId: 'hire-123', employeeId: 'E123', name: 'Sam Rivera', jobRole: 'Machine operator', location: 'North plant', hireDate: '2026-12-07' }, null, 2)}</pre>
      <p>Send JSON. You can include <code>email</code> and <code>timeZone</code>. Keep the same credential, <code>eventId</code> and fields when retrying. Beam uses the company’s time zone if you omit a time zone.</p>
      <p>Use People to arrange sign-in. Check Automation for audience and follow-on rules that need review. Courses in the mapped path must be published and available without a live Microsoft rights check.</p>
    </details>`)
}
