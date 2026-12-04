import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { operatorInstaller, developmentTarget, previewTarget } from '@runeditrun/rer/operator-installer';
import { selectLocalState } from '@runeditrun/rer/local/state';
import { commandAdapter as createCommandAdapter } from '@runeditrun/rer/adapter';
import { commandFailure } from '@runeditrun/rer/failures';
import { ownerDeploy } from '@runeditrun/rer/deploy';
import { localPortability } from '@runeditrun/rer/portability';
import { ONBOARDING_BODY_LIMIT, onboardingLesson } from '../../src/beam/first-run-content.mjs';
import { configureBranding } from '../../src/modules/operator-auth/branding.mjs';
import * as model from './ui/seed.mjs';

export { selectLocalState };
const lifecycle = operatorInstaller({
 database: 'beam', features: model.features,
 async prepare({ root, input, store }) {
  // export and import run prepare without answers; the saved branding stays.
  if (input.APP_NAME === undefined && input.PRIMARY_COLOR === undefined) return;
  await store.step('Saving application branding');
  const path = join(root, 'src/branding.json');
  const previous = await readFile(path, 'utf8');
  const branding = JSON.parse(previous);
  const name = input.APP_NAME ?? branding.name;
  try {
   configureBranding({ productName: name });
  } catch (error) {
   if (error.code !== 'invalid_configuration') throw error;
   throw commandFailure('Set APP_NAME to a visible single-line sign-in name of at most 80 characters. Keep the full employer name in company.name.');
  }
  const { content } = JSON.parse(await readFile(join(root, 'src/first-run.json'), 'utf8'));
  if (content) {
   if (/^[+-]/.test(content.timeZone)) throw commandFailure('Set company.timeZone to a named IANA time zone such as America/Denver.');
   if (onboardingLesson(content.name, content).body.length > ONBOARDING_BODY_LIMIT) {
    throw commandFailure('Shorten company.offers or company.about so the onboarding lesson fits Beam\'s 50,000-character limit.');
   }
  }
  const next = JSON.stringify({
   ...branding,
   name,
   primaryColor: input.PRIMARY_COLOR ?? branding.primaryColor,
  }, null, 2) + '\n';
  if (next !== previous) await writeFile(path, next);
 },
});
export const adapter = lifecycle;
export const { install } = lifecycle;
export const commandAdapter = createCommandAdapter(lifecycle, {
 dev: developmentTarget, preview: previewTarget, verify: ['pnpm', ['run', 'verify:app']], deploy: ownerDeploy('deploy.json', lifecycle),
 // OPS-007: the archive policy withholds every verifier hash (scripts/installer/portability-policy.mjs).
 portability: localPortability({ database: 'beam', buckets: { files: 'FILES' }, policyModule: 'scripts/installer/portability-policy.mjs', transient: ['local runtime caches and logs'] }),
 setup: { manifestFile: 'rer-setup.json' }, browserModule: 'scripts/installer/ui/seed.mjs',
 mailOffSignIn: 'rer signin',
 // The static run site (run-beam.com): the landing, the Run page and the docs, built by `rer build --site`.
 site: { entry: 'src/site/pages.ts', output: 'dist/site', declaration: 'deploy-site.json', config: 'vite.site.config.ts' },
 // Local dev identity: the local-only Worker entry, the build output rer build
 // scans for the dev layer, and the kept end-to-end email-link test.
 devIdentity: { entry: 'src/server.dev.ts', output: ['dist'], emailLinkTest: 'tests/email-link.mjs' },
 localOnlyKeys: ['RER_DEV_ORIGIN', 'RER_DEV_IDENTITY'],
 product: model.product.name, input: { names: { email: 'OWNER_EMAIL', name: 'displayName' }, async defaults(root) { const branding = JSON.parse(await readFile(join(root, 'src/branding.json'), 'utf8')); return { APP_NAME: branding.name, PRIMARY_COLOR: branding.primaryColor }; } },
});
