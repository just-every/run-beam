import { message } from '../messages'
import type { Language } from '../language'
// One renderer for staff preview, review and the actual learner lesson.
import type { Bindings } from '../../auth.server'
import { embedPolicy, safeUrl, type Block } from '../media'
import { h, raw, lessonText, type Html } from './html'
import { renderLessonTable } from './lesson-table'

function richText(text: string) {
  const formatted = lessonText(text).html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/_([^_\n]+)_/g, '<em>$1</em>').replace(/`([^`\n]+)`/g, '<code>$1</code>')
  return raw(formatted)
}
export interface MediaPaths { source: (block: Block) => string; caption: (block: Block) => string }
export interface LessonVideo {
  assignment: string
  lesson: string
  resets: number
  checkpoints?: Map<number, number>
}

export function renderBlocks(blocks: Block[] | undefined, hosts: string[], locale: Language = 'en-US', paths?: MediaPaths, video?: LessonVideo | null): Html {
  const tr = (key: string, values = {}) => message(locale, key, values)
  return h`${(blocks ?? []).map((block, position) => {
    if (block.kind === 'video' && video === null) return h`<p class="muted">${block.text}</p>`
    const assignedVideo = block.kind === 'video' && video
    const source = assignedVideo ? `/app/files/lesson-video/${assignedVideo.assignment}/${assignedVideo.lesson}/${position}` : paths ? paths.source(block) : block.asset ? `/app/files/source-asset/${encodeURIComponent(block.source ?? '')}/${encodeURIComponent(block.asset)}` : `/app/files/source/${encodeURIComponent(block.source ?? '')}`
    let content: Html
    if (block.kind === 'text') content = richText(block.text)
    else if (block.kind === 'table') content = renderLessonTable(block.text, block.table ?? [])
    else if (block.kind === 'image') content = h`<figure><img class="lesson-image" src="${source}" alt="${block.text}" loading="lazy"><figcaption>${block.text}</figcaption></figure>`
    else if (block.kind === 'audio' || block.kind === 'video') {
      const checkpoint = assignedVideo && assignedVideo.checkpoints ? h` data-video-checkpoint="${assignedVideo.checkpoints.get(position) ?? 0}" data-assignment="${assignedVideo.assignment}" data-lesson="${assignedVideo.lesson}" data-position="${position}" data-resets="${assignedVideo.resets}"` : ''
      const player = block.kind === 'audio' ? h`<audio controls preload="metadata" src="${source}" aria-label="${block.text}"></audio>` : h`<video controls${assignedVideo ? ' playsinline' : ''} preload="metadata" src="${source}" aria-label="${block.text}"${checkpoint}>${block.captions ? h`<track kind="captions" src="${paths ? paths.caption(block) : `/app/files/caption/${encodeURIComponent(block.captions.source)}`}" srclang="${block.captions.language}" label="${block.captions.label}" default>` : ''}</video>`
      content = h`<figure>${player}<figcaption>${block.text} · <a href="${source}" download>${tr('Download original')}</a></figcaption></figure>`
    }
    else if (block.kind === 'document') content = h`<figure><figcaption><a href="${source}${source.includes('?') ? '&' : '?'}download=1" download>${tr('Download {title} (PDF)', { title: block.text })}</a></figcaption>${paths ? '' : h`<p class="muted">${tr('Read the original PDF in the protected preview, or download the document.')}</p><details><summary>${tr('Preview PDF')}</summary><iframe class="lesson-document" src="${source}/pdf-preview" title="${block.text}" sandbox="allow-scripts" loading="lazy"></iframe></details>`}</figure>`
    else if (block.kind === 'link') content = h`<p><a href="${block.url}" target="_blank" rel="noopener noreferrer">${block.text}</a></p>`
    else if (block.kind === 'lti') content = h`<p>${block.text}: ${tr('external learning tool. Open the tool from this course’s overview; its grade is required alongside every native lesson and assessment.')}</p>`
    else if (block.kind === 'embed') {
      let admitted = false
      try { admitted = hosts.includes(safeUrl(block.url!).hostname) } catch { /* old untrusted data remains inert */ }
      content = admitted ? h`<figure><iframe class="lesson-embed" src="${block.url}" title="${block.text}" sandbox="allow-scripts allow-same-origin allow-presentation allow-forms" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" referrerpolicy="strict-origin" loading="lazy" allowfullscreen></iframe><figcaption>${block.text}</figcaption></figure>` : h`<p class="flash">${block.text}: ${tr('this embed is unavailable under the owner’s current allowlist.')}</p>`
    } else content = h`<fieldset><legend>${block.text}</legend><p class="muted">${tr('Practice check')}</p>${block.choices?.map((choice, index) => h`<label class="check"><input type="radio" name="check-${block.id}" value="${index}"> ${choice}</label>`)}<details><summary>${tr('Check your answer')}</summary><p>${block.choices?.[block.answer ?? 0]}</p><p>${block.feedback}</p></details></fieldset>`
    return h`<section class="lesson-block" data-block="${block.id}">${content}${block.copiedFrom ? h`<p class="muted">${tr('Reused from {course}', { course: block.copiedFrom.courseTitle ?? tr('another course') })}${block.copiedFrom.lessonTitle ? ` · ${block.copiedFrom.lessonTitle}` : ''}</p>` : ''}</section>`
  })}`
}
export async function mediaPage(env: Bindings, response: Response) {
  const { hosts } = await embedPolicy(env)
  response.headers.set('content-security-policy', response.headers.get('content-security-policy') + `; frame-src 'self' ${hosts.map(host => 'https://' + host).join(' ')}`)
  return response
}
