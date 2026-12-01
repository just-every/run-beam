import type { Bindings } from '../../auth.server'
import type { Actor } from '../actor'
import { all } from '../core'
import type { Draft, revisionDetail } from '../courses'
import { alternativeFor, type ScormAlternative, type ScormRoute } from '../packages/alternatives'
import { packageRecord } from '../packages/catalog'
import type { packageRequirements } from '../packages/runtime'
import { area, card, checks, field, fileField, form, h, hidden, select } from './html'

export async function packageEditor(env: Bindings, actor: Actor, course: { id: string; unit: string | null; draftVersion: number; draft: Draft }, versions: { value: string; label: string }[], author: boolean) {
  const packages = await Promise.all((course.draft.packages ?? []).map(id => packageRecord(env, id)))
  const back = `/app/courses/${course.id}`
  const connections = actor.owner ? await all(env, 'SELECT id,name FROM beam_xapi_connections WHERE revoked_at IS NULL') : []
  return card('SCORM and cmi5 packages', h`<p>Upload an owned or licensed ZIP containing imsmanifest.xml or cmi5.xml and its assets. Beam validates the supported runtime and sequencing before review. A published revision keeps these exact bytes.</p>${packages.map(pkg => h`<section><h3>${pkg.title}</h3><p>${pkg.standard === 'cmi5' ? 'cmi5' : `SCORM ${pkg.standard}`} · ${pkg.manifest.scos.length} activities · ${pkg.licence_evidence}</p>${pkg.manifest.scos.map(sco => h`<section>${sco.title === pkg.title ? '' : h`<h4>${sco.title}</h4>`}${form('package.launch', '/app/packages/play/{id}', [hidden('package', pkg.id), hidden('sco', sco.id), hidden('preview', 'true')], `Preview ${sco.title}`, { secondary: true })}${pkg.standard !== 'cmi5' ? alternativeEditor(course, pkg.id, sco.id, author) : ''}</section>`)}${author ? form('package.remove', back, [hidden('course', course.id), hidden('draftVersion', course.draftVersion), hidden('package', pkg.id)], 'Remove from draft', { secondary: true }) : ''}</section>`)}${actor.owner || actor.adminUnits.includes(course.unit ?? '') ? form('package.import', back, [hidden('course', course.id), hidden('draftVersion', course.draftVersion), fileField('SCORM ZIP package', 'file', { required: true }), select('License', 'licence', [{ value: 'owned', label: 'Owned by the business' }, { value: 'licensed', label: 'Licensed to the business' }, { value: 'permission', label: 'Written permission' }]), field('License evidence', 'licenceEvidence', { hint: 'Name the author, license or permission that permits this training.' }), checks('Procedures this package cites', 'sources', versions), field('Export restriction (optional)', 'exportRestriction', { required: false, hint: 'If the license restricts export, state the restriction. The export will enumerate these files with an owner retrieval path.' })], 'Validate and add package', { multipart: true }) : ''}${actor.owner ? connections.length ? form('package.import', back, [hidden('course', course.id), hidden('draftVersion', course.draftVersion), fileField('cmi5 ZIP package', 'file', { required: true }), select('cmi5 LRS connection', 'connection', connections.map(c => ({ value: c.id, label: c.name }))), select('License', 'licence', [{ value: 'owned', label: 'Owned by the business' }, { value: 'licensed', label: 'Licensed to the business' }, { value: 'permission', label: 'Written permission' }]), field('License evidence', 'licenceEvidence'), checks('Procedures this package cites', 'sources', versions), field('Export restriction (optional)', 'exportRestriction', { required: false }), checks('cmi5 permission', 'consent', [{ value: 'true', label: 'I authorize the packaged AUs to submit this learner’s scoped evidence to the selected LRS. The named reviewer must approve the moveOn rules before assignment.' }])], 'Validate cmi5 package', { multipart: true }) : h`<p>To add cmi5, <a href="/app/integrations">connect an authorized LRS</a> first.</p>` : ''}`)
}
function alternativeEditor(course: { id: string; draftVersion: number; draft: Draft }, packageId: string, sco: string, author: boolean) {
  const saved = alternativeFor(course.draft.scormAlternatives ?? [], packageId, sco)
  if (!author) return saved ? h`<p>Accessibility barrier: ${saved.barrier}</p>` : ''
  const back = `/app/courses/${course.id}`
  const fields = [hidden('course', course.id), hidden('draftVersion', course.draftVersion), hidden('package', packageId), hidden('sco', sco)]
  return h`<details><summary>${saved ? 'Edit accessible alternative' : 'Flag an accessibility barrier'}</summary>
    <p>Write equivalent lessons in the draft and select them here. They are required only on the native route. Both routes require the course quiz.</p>
    ${form('package.alternative', back, [...fields, area('Accessibility barrier', 'barrier', saved?.barrier),
      checks('Equivalent native lessons', 'lessons', course.draft.lessons.map(lesson => ({ value: lesson.id, label: lesson.title })), saved?.lessons)],
      'Save accessible alternative')}
    ${saved ? form('package.alternative', back, [...fields, hidden('remove', 'true')], 'Remove accessible alternative', { secondary: true }) : ''}
  </details>`
}

export function reviewScormAlternatives(detail: Awaited<ReturnType<typeof revisionDetail>>) {
  if (!detail.scormAlternatives.length) return ''
  return card('Accessible SCORM alternatives', h`<p>Check that these lessons and the revision quiz cover the same learning objectives as the flagged activities.</p>
    ${detail.scormAlternatives.map(alternative => {
      const pkg = detail.packages.find(pkg => pkg.id === alternative.package)!
      const sco = pkg.manifest.scos.find(sco => sco.id === alternative.sco)!
      return h`<section><h3>${sco.title}</h3><p>${alternative.barrier}</p><ul>${detail.lessons.filter(lesson => alternative.lessons.includes(lesson.id)).map(lesson => h`<li>${lesson.title}</li>`)}</ul></section>`
    })}`)
}

export const approveScormAlternatives = () => checks('Accessible SCORM alternatives', 'scormAlternativesApproved', [{
  value: 'true', label: 'I reviewed the barriers and approve the native lessons and quiz as equivalent.',
}])

export const scormRouteLabel = (route: ScormRoute) => route === 'native_alternative' ? 'Accessible native route' : 'SCORM route'

export function learnerPackages(packages: Awaited<ReturnType<typeof packageRequirements>>, assignment: string, launchable: boolean, alternatives: ScormAlternative[], route: ScormRoute | null) {
  if (!packages.length) return ''
  const waiting = alternatives.length > 0 && !route
  const choose = (route: ScormRoute) => form('package.route', `/app/learn/${assignment}`,
    [hidden('assignment', assignment), hidden('route', route)], `Choose ${scormRouteLabel(route).toLowerCase()}`, { secondary: true })
  return card('Package training', h`
    ${waiting ? h`<p>Some SCORM activities have accessibility barriers. Choose a route for this assignment before starting. The accessible native route replaces the flagged activities with native lessons. Both routes require the course quiz and any other course requirements.</p>` : ''}
    ${route ? h`<p>Selected route: ${scormRouteLabel(route)}.</p>` : ''}
    ${packages.map(pkg => h`<h3>${pkg.title}</h3><p>${pkg.standard === 'cmi5' ? 'cmi5 · the reviewed moveOn rule determines progress; native assessments stay required.' : `SCORM ${pkg.standard}. Package completion and a passed result are recorded separately.`}</p>
      ${pkg.scos.map(sco => {
        const alternative = alternativeFor(alternatives, pkg.id, sco.id)
        const replaced = alternative && route === 'native_alternative'
        const status = pkg.standard === 'cmi5'
          ? `moveOn ${sco.moveOn} · ${sco.completed ? 'Satisfied' : sco.failed ? 'Failed; try a new session' : 'Not satisfied'}`
          : sco.failed ? 'Failed: completion is not awarded.' : sco.completed ? sco.passed ? 'Completed and passed' : 'Completed; no passed result declared' : sco.passed ? 'Not completed; passed result declared' : 'Not completed'
        return h`<section><h4>${sco.title}</h4>
          ${alternative ? h`<p>Accessibility barrier: ${alternative.barrier}</p>` : ''}
          ${replaced ? h`<p>Covered by the native lessons and quiz.</p>` : h`<p>${status}</p>`}
          ${launchable && !waiting && !replaced ? form('package.launch', '/app/packages/play/{id}', [hidden('assignment', assignment), hidden('package', pkg.id), hidden('sco', sco.id)], sco.completed ? `Open ${sco.title}` : `Start or resume ${sco.title}`, { secondary: true }) : ''}
        </section>`
      })}`)}
    ${waiting && launchable ? h`${choose('native_alternative')}${choose('scorm')}` : ''}
    <p><a href="/app/packages/evidence/${assignment}">Inspect runtime evidence</a></p>`)
}
