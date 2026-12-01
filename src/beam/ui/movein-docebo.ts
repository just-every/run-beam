import { doceboNamespace } from '../movein/docebo'
import { fileField, h } from './html'

export const doceboImportForm = () => h`<section class="card settings"><h2>Move in from Docebo</h2>
<p>Import dated completions from a Users – Courses CSV. Beam matches work emails in this installation and keeps the completions as Docebo history.</p>
<form method="post" action="/app/import/preview" data-import-upload="${doceboNamespace}">
${fileField('Users – Courses report (.csv)', 'doceboReport', {required: true, accept: '.csv'})}
<label><input type="checkbox" name="catchup" value="true"> Update the previous Docebo import with this export</label>
<button type="submit">Preview Docebo import</button><p data-import-progress role="status" aria-live="polite"></p>
<noscript><p>Enable JavaScript to upload the report.</p></noscript></form></section>`
