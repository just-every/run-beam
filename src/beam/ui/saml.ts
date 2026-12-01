import type { Bindings } from '../../auth.server'
import type { Actor } from '../actor'
import { acsPath, metadataPath, samlView } from '../saml'
import { backLink, card, field, fileField, form, h, hidden, page, rows } from './html'

const back = '/app/integrations/saml'

export async function samlPage(env: Bindings, actor: Actor, url: URL) {
  const { current, links } = await samlView(env, actor)
  const status = current?.enabled ? current.valid_until !== null && current.valid_until <= Date.now() ? 'Metadata expired' : 'Enabled' : 'Disabled'
  return page('SAML workplace sign-in', actor, h`
    ${backLink('/app/business', 'Settings')}<h1>SAML workplace sign-in</h1>
    ${card('Service provider settings', h`
      <p><a href="${metadataPath}" download>Download Beam’s service provider metadata</a></p>
      <dl><dt>Entity ID and audience</dt><dd class="source-digest">${env.AUTH_ORIGIN + metadataPath}</dd>
      <dt>Assertion consumer service (HTTP-POST)</dt><dd class="source-digest">${env.AUTH_ORIGIN + acsPath}</dd></dl>
      <p>Configure your identity provider to sign the SAML response with RSA-SHA256 and send an employee ID attribute. Beam starts sign-in using HTTP-Redirect.</p>
    `)}
    ${card('Identity provider', h`
      <p>${status}${current ? h` · ${current.issuer}` : ''}</p>
      <p>Upload XML from your identity provider. To rotate signing certificates, upload updated metadata from the same provider. Changing the provider or employee ID attribute clears existing links.</p>
      <p>Installation archives keep the provider settings with sign-in disabled and omit learner links and sign-in state. After a restore, upload the metadata again and review each learner link.</p>
      ${form('saml.configure', back, [
        fileField('Identity provider metadata (XML)', 'metadata', { required: true, accept: '.xml,application/xml,text/xml' }),
        field('Employee ID attribute name', 'employeeAttribute', { value: current?.employee_attribute ?? 'employeeId' }),
      ], current ? 'Replace metadata and enable' : 'Upload metadata and enable', { multipart: true })}
      ${current?.enabled ? form('saml.disable', back, [], 'Disable SAML sign-in', { secondary: true }) : ''}
    `)}
    ${card('Linked learners', h`
      <p>Link an active learner by the employee ID in People. The learner needs an active Beam sign-in account. Their learning roles and records carry over when they sign in through SAML.</p>
      ${status === 'Enabled' ? form('saml.link', back, [field('Employee ID', 'employeeId')], 'Link learner') : ''}
      ${links.length ? rows(links.map(link => ({ title: link.name, meta: link.employeeId,
        aside: form('saml.unlink', back, [hidden('member', link.id)], 'Unlink', { secondary: true }) }))) : h`<p>No learners linked.</p>`}
    `)}
  `, { current: '/app/business', url })
}
