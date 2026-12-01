import type { ImportPlan } from '../../modules/import-kit/src/d1/index'
import { doceboNamespace, type DoceboCompletion } from '../movein/docebo'
import { card, fileField, h } from './html'

export const doceboImportForm = () => h`<section class="card settings"><h2>Move in from Docebo</h2>
<p>Import dated completions from a Users – Courses CSV. Beam matches work emails in this installation and keeps the completions as Docebo history.</p>
<form method="post" action="/app/import/preview" data-import-upload="${doceboNamespace}">
${fileField('Users – Courses report (.csv)', 'doceboReport', {required: true, accept: '.csv'})}
<label><input type="checkbox" name="catchup" value="true"> Update the previous Docebo import with this export</label>
<button type="submit">Preview Docebo import</button><p data-import-progress role="status" aria-live="polite"></p>
<noscript><p>Enable JavaScript to upload the report.</p></noscript></form></section>`

export function doceboMatchPreview(entries: ImportPlan['entries'], names: Map<string, string>) {
  const rows = entries.flatMap(entry => entry.effects.map(effect => ({
    row: entry.source.location.pointer?.slice(1), completion: effect.value as DoceboCompletion,
    updated: effect.expectedRevision !== undefined,
  })))
  return card('Docebo completion matches', rows.length ? h`<ul class="rows">${rows.map(({row, completion, updated}) => h`
    <li class="row"><span class="row-text"><span class="row-title">${completion.sourceCourseName} (${completion.sourceCourse})</span>
    <span class="row-meta">${row} · ${updated ? 'Replace' : 'Add'} Docebo history · ${completion.sourceCompletionDate}${completion.score ? h` · Final score ${completion.score}` : ''}</span>
    <span class="row-meta">Docebo user ${completion.username} · Beam person ${names.get(completion.member!) ?? completion.member} (${completion.email})</span></span></li>`)}</ul>`
    : h`<p>No completion matches to add or replace.</p>`)
}
