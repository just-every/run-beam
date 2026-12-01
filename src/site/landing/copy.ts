// The homepage's words, exactly as the owner approved them on the design desk (18 Oct 2026). The figures inside the
// product drawings come from records.ts.
export const meta = {
  title: 'Beam — Everyone trained. Everyone current.',
  description: 'Beam enrolls hires from your HR system, teaches on any phone, even offline, runs your SCORM courses, renews certifications and redrafts lessons when procedures change. 100% free, open source alternative to TalentLMS, Trainual and Docebo.',
}

export const hero = {
  headline: ['Everyone trained.', 'Everyone current.'],
  subhead: 'Beam enrolls hires from your HR system, teaches on any phone, even offline, runs your SCORM courses, renews certifications and redrafts lessons when procedures change.',
  alternatives: ['TalentLMS', 'Trainual', 'Docebo'],
  action: 'Run Beam',
  demo: 'Try the demo',
  demoUrl: 'https://demo.run-beam.com/',
  docs: 'Read the docs',
  art: 'A warehouse break room at 6:00 am beside an open roll-up door onto the yard: two workers in hi-vis vests at the break-room tablet kiosk, a QR sign-in sheet on the wall, vests on a hook rail, a coffee urn and yellow chairs.',
}

export const sections = {
  month: { eyebrow: '131 people · 3 sites · Sep 29 – Nov 2', heading: 'One month at Sierra Lakes Produce.', body: 'From the TalentLMS move to the Illinois cycle, with one new hire and one changed procedure on the way.' },
  firstShift: { eyebrow: 'First shift · Mon Oct 19 · 6:00 am', heading: ['A badge number, a PIN,', 'and Spanish.'], body: 'No work email needed. Rafael signs in on the break-room tablet, and Beam speaks his language.' },
  cooler: { eyebrow: 'In the cooler · 7:10 – 9:12 am', heading: ['34°F, no signal.', 'Lessons still open.'], body: 'Rafael downloads text lessons and an untimed multiple-choice quiz on his phone. He works offline, then syncs when he walks out. Beam scores the quiz after syncing.' },
  practical: { eyebrow: 'Practical · Tue Oct 20 · 10:00 am', heading: 'Watched on the floor, not just clicked.', body: 'Maria Chen scores the drive on her phone. The certificate and BambooHR update themselves.' },
  followUp: { eyebrow: 'Follow-up · Mon Oct 19 · 6:04 – 6:45 am', heading: ['Overdue, and the', 'manager is out.'], body: 'Tomás works nights, so the reminders landed while he slept. The agent sees it, finds his manager on leave and asks the cover instead.' },
  diagnosis: { eyebrow: 'Joliet dock · Doors 7–9 · Oct 6 – 14', heading: ['Three near-misses.', 'One unclear step.'], body: 'The agent reads the safety log, the procedure and the quiz results, and finds the crew knew the step. The step itself was unclear.' },
  redraft: { eyebrow: 'Rev 6 · Tue Oct 20 – Fri Oct 23', heading: 'Redrafted only where it changed.', body: 'One lesson and one question move to rev 6. Everyone keeps their progress.' },
  interlude: { tag: ['Door 9 · both wheels', 'chocked first · rev 6'], art: 'The Joliet cross-dock from the truck yard: three white reefer trailers backed into doors 7, 8 and 9, every wheel chocked, and at door 9 a worker in a hi-vis vest kneeling to set the second chock.' },
  compliance: { eyebrow: 'Compliance · Mon Nov 2 · 7:00 am', heading: ['California and Illinois,', 'on one page.'], body: 'TalentLMS history counts as current, labeled. Renewals and each state’s cycle schedule themselves.' },
  moveIn: { eyebrow: 'Moving in · Tue Sep 29', heading: ['2,406 completions.', 'All carried over.'], body: 'Beam reads your TalentLMS export, credits current training and plays your SCORM files as they are.', run: 'Run it yourself', command: 'curl -fsSL https://runeditrun.com/install.sh | sh -s -- dev just-every/run-beam', alternative: 'Already have Node 22 or later? npx -y @runeditrun/rer dev just-every/run-beam' },
}

export const closing = {
  heading: 'Ready for the first shift.',
  body: '100% free and open source. MIT licensed.',
  art: 'California’s Central Valley at first light: orchard rows and fields, a two-lane road with a white reefer truck, and the snow-capped Sierra Nevada behind.',
}

export const footer = { line: 'Free, open source employee training', licence: 'MIT licensed' }
