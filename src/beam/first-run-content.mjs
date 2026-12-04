export const ONBOARDING_BODY_LIMIT = 50_000

const text = value => typeof value === 'string' ? value.trim() : ''

export function onboardingLesson(name, content) {
  const about = text(content.about)
  const offers = (Array.isArray(content.offers) ? content.offers : []).flatMap(offer => {
    const title = text(offer?.name)
    if (!title) return []
    const description = text(offer.description)
    return [description ? `${title}: ${description}` : title]
  })
  const body = [
    `Welcome to ${name}.`,
    about,
    offers.length ? `What we offer:\n${offers.join('\n')}` : '',
    'Ask your manager which procedures you should learn first and where to find their current instructions.',
  ].filter(Boolean).join('\n\n')
  return { body, inputFields: ['name', ...(about ? ['about'] : []), ...(offers.length ? ['offers'] : [])] }
}
