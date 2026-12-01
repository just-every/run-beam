import type { Bindings } from '../../auth.server'
import type { Actor } from '../actor'
import { programsView } from '../compliance'
import { formatDate } from '../time'
import { area, card, field, form, h, hidden, page, select } from './html'

export async function programsPage(env: Bindings, actor: Actor, url: URL) {
  const { templates, editions, approved, blockers } = await programsView(env, actor)
  const options = editions.map(edition => ({
    value: edition.id,
    label: [edition.title, `revision ${edition.number}`, edition.language, edition.durationMinutes && `${edition.durationMinutes} min expected`].filter(Boolean).join(' · '),
  }))
  const path = '/app/programs'
  return page('Programs', actor, h`<h1>State compliance programs</h1>
    <p>Set each employee’s work location and California supervisor status in People. Beam checks eligibility daily and assigns the reviewed edition.</p>
    ${actor.owner && approved.length ? form('compliance.run', path, [], 'Run program assignments and renewals', { secondary: true }) : ''}
    ${!editions.length ? h`<p><a href="/app/courses">Publish your training editions</a> to make them available for review.</p>` : ''}
    ${Object.entries(templates).map(([state, template]) => {
      const live = approved.find(program => program.state === state)
      return card(template.label, h`
        ${live ? h`<p>Approved by ${live.reviewer} on ${formatDate(live.approvedAt, actor.shell!.zone)} for ${live.locations.join(', ')}.</p>
          <ul>${live.requirements.map(rule => h`<li><a href="/app/revisions/${rule.revision}">${rule.title} · revision ${rule.number}</a>
          · ${rule.minutes ? `${rule.minutes} minutes` : 'Duration set by the reviewer'}${rule.interactive ? ' · interactive' : ''} · renews every ${rule.renewalMonths} months</li>`)}</ul>
          <p>${live.note}</p>` : h`<p>Awaiting qualified review.</p>`}
        ${blockers.filter(blocker => blocker.state === state).map(blocker => h`<details>
          <summary>${blocker.name} has an assignment on a different edition</summary>
          <p><a href="/app/learn/${blocker.assignment}">Review the open assignment for ${blocker.title}</a>. Cancelling it allows Beam to assign the reviewed edition.</p>
          ${form('assignment.cancel', path, [hidden('assignment', blocker.assignment), field('Cancellation reason', 'reason')], 'Cancel the conflicting assignment', { secondary: true })}
        </details>`)}
        ${editions.length ? form('compliance.approve', path, [
          hidden('state', state), hidden('previous', live?.id ?? ''),
          h`<p class="muted">Enter one exact directory work location per line.</p>${area('Work locations', 'locations', live?.locations.join('\n') ?? state)}`,
          ...template.requirements.map(rule => {
            const saved = live?.requirements.find(item => item.audience === rule.audience)
            const key = rule.audience
            return h`<fieldset><legend>${rule.label}</legend>
              ${select('Published edition', `revision_${key}`, options, saved?.revision, { blank: 'Select an edition' })}
              ${field('Required minutes', `minutes_${key}`, { type: 'number', value: saved?.minutes ?? rule.minutes, hint: rule.minutes ? '' : 'Enter 0 if the program has no fixed minimum.' })}
              ${rule.interactive ? h`<p>Interactive training required.</p>` : h`<label class="check"><input type="checkbox" name="interactive_${key}" value="yes"${saved?.interactive ? ' checked' : ''}> Require an interactive edition</label>`}
              ${field(state === 'CA' && key === 'supervisor' ? 'Months from hire or promotion' : 'Months to initial deadline', `initialMonths_${key}`, { type: 'number', value: saved?.initialMonths ?? rule.initialMonths })}
              ${field('Months between renewals', `renewalMonths_${key}`, { type: 'number', value: saved?.renewalMonths ?? rule.renewalMonths })}
              ${field('Days before expiry to assign renewal', `leadDays_${key}`, { type: 'number', value: saved?.leadDays ?? 30 })}
            </fieldset>`
          }),
          field('Review note', 'note', { value: live?.note, hint: 'Record the edition’s applicability, language, any required addenda, and what counts as evidence.' }),
          h`<label class="check"><input type="checkbox" name="qualified" value="yes" required> I am qualified to review this program and approve the selected editions and evidence requirements.</label>`,
        ], live ? 'Approve replacement' : 'Approve program') : ''}
      `)
    })}`, { current: path, url })
}
