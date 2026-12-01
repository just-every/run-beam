// CI selects one shared partition; a person's rer verify keeps Beam's existing wall.
import { run } from './verify-app.mjs';

if (process.env.SEED_VERIFY_SHARD) {
  run('node scripts/verify-app.mjs');
} else {
  // The verify workflow already holds a queue slot. Run its tests directly
  // so a single-slot runner can finish while standalone test scripts still queue.
  for (const command of [
    'node scripts/edition-authoring/cli.mjs check >/dev/null',
    'node scripts/edition-authoring/cli.mjs verify-base --offline >/dev/null',
    'pnpm run build',
    'pnpm run typecheck',
    'node tests/email-link.mjs',
    'node tests/beam/flows.mjs',
    'node tests/beam/regressions.mjs',
    'pnpm run test:site',
  ]) run(command);
}
