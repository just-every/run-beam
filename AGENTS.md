# Beam: agent instructions

Beam is a Run Edit Run seed at just-every/run-beam with the run site run-beam.com.
Run commands from the seed root. Use the exact `@runeditrun/rer` version in
`package.json` for package-mode seeds. For example, run
`npx -y --cache .rer-home/npm @runeditrun/rer@PIN dev` with the recorded pin.

## Launch for review

Run `rer dev` for a local look. It sets up a fresh checkout on its own.
Share the ready address and keep `RER_OPEN`, a sign-in credential, private to
the owner. Stop with `rer dev --stop` before building or verifying.

## Set up for a company

Run `rer install`, then `rer setup --answers PATH --non-interactive` with
a private mode-0600 JSON file keyed by `rer-setup.json`. Use the company's
approved details and owner mailbox. Keep answers, credentials and sign-in
links out of Git and logs. Use `rer dev` to check setup and sign-in locally.
Follow [bring-it-up](https://github.com/runeditrun/agent-harness/blob/main/skills/bring-it-up/SKILL.md)
for handover and owner approvals.

## Change, deploy and prove

Read `CONTRACT.md` and the seed notes below. Change the UI, rules, schema or
infrastructure to meet the company’s requirements. Run typecheck, the affected
journeys and `rer build`. Use the owner-approved account and settings for
`rer deploy`. After an authorized deployment, run `rer smoke` against that
environment and check the declared job and its cleanup. Use synthetic records
and local mail sinks during development. The owner handles provider sign-in
and payments.

## Take an update

Follow [take-update](https://github.com/runeditrun/agent-harness/blob/main/skills/take-update/SKILL.md)
to merge the release tag and rehearse schema changes on restored data.
For a rer pin move, run `node /path/to/base/foundation/pin-move.mjs --to VERSION`
from the seed root. Review the reported migrations and run the door tests.
Regenerate the edition source lock after the last source or documentation change.

## Agent door and data

Keep the shared [agent door](https://github.com/runeditrun/base/blob/main/modules/agent-door/ADOPTING.md)
and its declared conformance journey current with the rer pin. Enforce live
authority, scoped grants and consent at the server. Require native human
approval when the door declares it. Preserve audit and erasure guarantees.

Keep applied migrations byte-for-byte and put schema changes in new numbered
files. Back up before destructive work and rehearse restore in an empty
destination. Use the product’s signed-in move-in flow to review and reconcile
incoming records. Keep exports private and follow
[backup-and-restore](https://github.com/runeditrun/agent-harness/blob/main/skills/backup-and-restore/SKILL.md).
List new Markdown in `docs/site.json` as a page or GitHub-only file.

<!-- The sections above are Base's, regenerated from Base's foundation/template/AGENTS.md. Everything below is this seed's own and is kept as it is. -->

## Work on Beam

- Use `OWNER_EMAIL`, `APP_NAME` and `PRIMARY_COLOR` from `rer-setup.json`.
  Give the company's name and named IANA time zone under `company`, with
  optional `about` and `offers` for the onboarding lesson. See [the setup
  example](README.md#adapt-beam-to-your-business).
- The project ID is `learning/beam`. The onboarding draft uses
  `first-run-onboarding`. Keep the project ID and applied SQL when upgrading.
- Keep owner confirmation and scoped agent credentials. Review standalone
  policy at `/agents` or use the paired Business policy. A named human reviewer
  publishes the exact course revision. See [Agent work](docs/agent-work.md).
- Keep progress, completion and competence separate. Completion goes through
  `tryComplete` or `recordCompletion` and carries exact-revision evidence.
  Published course revisions and source versions are immutable.
- Keep imported history labelled and separate from current assignments.
  Treat original uploads as untrusted data and retain the reviewed import,
  erasure and archive safeguards. See [Operations](OPERATIONS.md).
- Run `rer verify` for the installed production door and Beam's core flows.
  Run the affected browser or restore journey from [the verification
  plan](verification.json) when changing setup or portability.

Lander-Regenerate: node scripts/beam/agent-contract-docs.mjs write
