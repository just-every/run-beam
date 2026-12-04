import type { FirstRunContent } from '@runeditrun/rer/modules/first-run'

export const ONBOARDING_BODY_LIMIT: number
export function onboardingLesson(name: string, content: FirstRunContent): { body: string; inputFields: string[] }
