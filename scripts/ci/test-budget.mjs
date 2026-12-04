import { readFile } from 'node:fs/promises';
import { verificationPlan } from '../verify-app.mjs';

const read = path => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const count = (source, pattern) => [...source.matchAll(pattern)].length;
const plan = await verificationPlan();
const [flows, agentFlows, regressions, learning, site] = await Promise.all([
  'tests/beam/flows.mjs',
  'tests/beam/agent-flows.mjs',
  'tests/beam/regressions.mjs',
  'tests/beam/regression-learning.mjs',
  'tests/site/site.test.mjs',
].map(read));

// Beam's custom runners register flows with check() or a [name, function] pair.
// Other entry points below are standalone journeys. Assertions, fixture helpers
// and desktop/mobile repetitions within a journey are not separate tests.
const flowRegistration = /^\s*await\s+check\s*\(/gm;
const flowCount = count(flows, flowRegistration) + count(agentFlows, flowRegistration);
const regressionRegistration = /\[\s*(['"`])((?:[A-Z]+-\d{3}\b|SECURITY\b)(?:\\.|(?!\1)[^\r\n])*)\1\s*,\s*(?:async\b|[a-zA-Z_$][\w$]*\s*\])/g;
const regressionNames = [regressions, learning].flatMap(source =>
  [...source.matchAll(regressionRegistration)].map(([, , name]) => name));
const siteCount = count(site, /^\s*test\s*\(/gm);
if (!flowCount || !regressionNames.length || !siteCount) throw Error('Could not read Beam test registrations');

// These scripts cover one journey each, with two exceptions. Email-link also
// runs offline diagnostics, mail-off sign-in and standalone agent policy.
// Model-browser runs locale
// approval and source-grounded course preparation.
const standalone = new Map([
  ['node tests/beam/dev-personas.mjs', 1],
  ['pnpm run test:email-link', 4],
  ['node tests/beam/microsoft-browser.mjs', 1],
  ['node tests/beam/model-browser.mjs', 2],
  ['node tests/beam/erasure-browser.mjs', 1],
  ['node tests/beam/mobile-learning-browser.mjs', 1],
  ['node tests/beam/offline-learning-browser.mjs', 1],
  ['node tests/beam/shared-tablet-browser.mjs', 1],
  ['pnpm run test:journey', 1],
  ['node tests/beam/company-first-run.mjs', 1],
]);

function commandCount(command) {
  const only = /(?:^| )--only=([^ ]+)/.exec(command)?.[1].split(',') ?? [];
  const excluded = /(?:^| )BEAM_REGRESSION_EXCLUDE=([^ ]+)/.exec(command)?.[1].split(',') ?? [];
  const runner = command.replace(/^(?:[A-Z_]+=(?:"[^"]*"|\S+) )+/, '');
  const prefixMatches = (name, prefixes) => prefixes.some(prefix => name.startsWith(prefix));
  if (runner === 'pnpm run test:flows' || /^node tests\/beam\/regressions\.mjs(?: |$)/.test(runner)) {
    for (const prefix of [...only, ...excluded]) {
      if (!prefix || !regressionNames.some(name => name.startsWith(prefix))) {
        throw Error(`Unknown regression prefix ${JSON.stringify(prefix)} in Verify command: ${command}`);
      }
    }
    const selected = regressionNames.filter(name => (!only.length || prefixMatches(name, only)) && !prefixMatches(name, excluded));
    if (!selected.length) throw Error(`No regression matches Verify command: ${command}`);
    return selected.length + (runner === 'pnpm run test:flows' ? flowCount : 0);
  }
  if (runner === 'pnpm run test:site') return siteCount;
  if (standalone.has(runner)) return standalone.get(runner);
  if (/^(?:node scripts\/edition-authoring\/cli\.mjs (?:check|verify-base --offline)|pnpm exec rer (?:build|check --profile first-party)|pnpm run typecheck)$/.test(runner)) return 0;
  throw Error(`Unrecognized Verify command: ${command}`);
}

let total = 0;
for (const shard of [...plan.push, ...plan.nightly]) {
  const shardCount = shard.commands.reduce((sum, command) => sum + commandCount(command), 0);
  total += shardCount;
  console.log(`${shard.name}: ${shardCount}`);
}
console.log(`Total: ${total} tests`);

if (!process.argv.includes('--count')) {
  const { count: recorded, cap } = JSON.parse(await read('test-budget.json'));
  if (!Number.isSafeInteger(cap) || cap < 1) throw Error('Invalid test cap in test-budget.json');
  if (total > cap) throw Error(`Verify runs ${total} tests, exceeding the cap of ${cap}`);
  if (total !== recorded) throw Error(`Record the current Verify count (${total}) in test-budget.json`);
}
