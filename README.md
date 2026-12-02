<p><img src="public/brand/mark.svg" alt="Beam" width="40" height="47"></p>

# Run it locally

Beam is training for your own procedures: a reviewer publishes an owned
procedure as a course, staff complete the right revision, and managers can
recover who completed what, when and on which evidence. Working name;
first-release seed. Source code:
[just-every/run-beam](https://github.com/just-every/run-beam).
The site is at https://run-beam.com.

To clone and run Beam in one step, use the installer. It places `rer` in
`~/.local/bin` and leaves your shell PATH alone.

```sh
curl -fsSL https://runeditrun.com/install.sh | sh -s -- dev just-every/run-beam
```

Already have Node 22 or later? `npx -y @runeditrun/rer dev just-every/run-beam` also clones and starts Beam.

To start it again later, run `cd run-beam && rer dev`.

<a id="start-from-an-existing-checkout"></a>

### Run an existing checkout

Run these commands at the repository root. If the installer has already run and
`rer` is missing from PATH, use `~/.local/bin/rer` or add `~/.local/bin` to PATH.

```sh
rer install
rer dev
```

On a fresh shell with npm, use this function when `rer` is missing or cannot
download the pinned runtime directly. It uses Beam's pinned runtime and CLI
through the npm registry.

```sh
rer_beam() {
  if [ -x node_modules/.bin/rer ]; then
    npm exec --yes --package=node@22.20.0 --package=pnpm@10.12.4 -- pnpm exec rer "$@"
  else
    npm exec --yes --package=node@22.20.0 --package=pnpm@10.12.4 \
      --package="@runeditrun/rer@$(node -p 'require("./package.json").devDependencies["@runeditrun/rer"]')" -- rer "$@"
  fi
}
rer_beam install
rer_beam dev
```

Use `rer_beam` for the remaining commands in that shell. Update the Node and
pnpm versions in the function if your checkout changes its pins.

For a specific owner mailbox, run setup after install and before the first dev.

```sh
rer setup --owner-email you@example.com --non-interactive
```

Setup builds the app, applies local migrations, claims the first owner and
prints `RER_SETUP_READY` on success. Use the interactive setup prompt or a
private mode-0600 answers file if preferred. Pass that file with
`rer setup --answers exports/answers.json --non-interactive`. Local setup
requires no provider account.

Some Linux containers leave exited worker processes unreaped. If setup reports
a shutdown error after `First owner claimed`, start `rer dev --detach` and check
the owner and branding. A child-reaping init, such as Docker's `--init`, lets
setup finish cleanly in those containers. For a failure before the owner claim,
resolve the reported step and rerun setup.

The first launch may apply migrations and download Chromium to verify owner
entry. Wait for `RER_READY` and open the printed `RER_OPEN` URL on this computer.
With company answers, the claimed owner opens **Manage training** with the
onboarding draft. With manual setup, finish the owner confirmation and save
the business name and time zone. Keep the owner URL out of shared logs.
Use dev personas to try the other roles.

```sh
rer dev --as learner    # Sam Lee, new staff
rer dev --as author     # Ana Ruiz, author and learner
rer dev --as reviewer   # Priya Shah, reviewer and learner
rer dev --as manager    # Tom Okafor, manager, assessor and learner
```

With `dev` already running, these print a fresh `RER_OPEN` for that persona and
exit. Local runs send no email: invitations and sign-in links answer as sent
and nothing leaves this computer. Stop `dev` with
`rer dev --stop` or Ctrl-C, and stop `preview` with
`rer preview --stop` before build or verification.

If `dev --stop` reports `SyntaxError` on Codex Cloud, check `/health` at
the `RER_READY` origin. A connection refusal confirms the listener has
stopped. If you capture `rer preview` output, use a private log outside the
checkout. Writes to a log inside the checkout can invalidate the preview's
source fingerprint while it builds.

```sh
rer verify                                   # build, typecheck, email-link and flow proofs
rer reset --yes                              # removes local data, owner and settings
rer export --output exports/installation.rer # every Beam table and stored file
rer import --input exports/installation.rer --yes  # into an empty checkout only
rer deploy --dry-run                         # validates and builds; no provider request
rer describe                                 # the commands and flags this checkout supports
```

Reset is destructive: export first if you want the data back. Import needs an
empty destination and explicit confirmation; after it, run `setup` and sign in
again (sessions and credentials never travel in an archive). Real `deploy`
needs your own Cloudflare account. To deploy with email off and sign in as the
owner with `rer signin`, follow the [deployment guide](OPERATIONS.md#deployment).
Pins: Node 22.20.0
and pnpm 10.12.4, selected automatically. `RUN-LOCALLY.md` and
`SEED-COMMAND-CONTRACT.md` hold the full command and state contract.

## Adapt Beam to your business

Give the company's agent a private answers file inside the checkout and run
`rer setup --answers exports/answers.json --non-interactive`. Put the verified
owner mailbox in `OWNER_EMAIL` and the organization details in `company`:

```json
{
  "OWNER_EMAIL": "learning@sample-workshop.example",
  "company": {
    "name": "Sample Workshop",
    "timeZone": "America/Denver",
    "about": "We repair and service commuter bicycles.",
    "offers": [{ "name": "Flat repair", "description": "We patch and replace inner tubes." }]
  }
}
```

After the native owner claim, a fresh installation saves the employer name and
due-date zone and adds a private onboarding draft. The company-branded lobby
directs staff to sign in. The owner sees the draft in **Manage training**,
checks the company facts, adds the company's actual procedures, submits the
revision for human review and assigns it after publication. Staff see the
assigned revision in **My learning**. Company setup leaves existing settings
and courses intact. It does not create staff accounts or publish learning.
Rer also saves the shared locale, currency and contact metadata in branding.
If the employer's name exceeds the 80-character sign-in limit, set a shorter
`APP_NAME` alongside the full `company.name`. Use a named IANA time zone for
`company.timeZone`. The overview and offering descriptions must fit Beam's
50,000-character lesson limit. Setup reports how to correct answers that
exceed either limit.

- **Installation name and colour.** Supply `APP_NAME` and `PRIMARY_COLOR`
  (six-digit hex) in the private setup answers. Setup writes `src/branding.json`
  before building the app. Use a separate checkout to try a customer brand and
  keep the seed's default branding in the shared branch. If you keep the new
  brand in your own edition, run `node scripts/edition-authoring/cli.mjs lock`
  before verifying that edition.
- **Workplace identity and wording.** Edit the employer name and time zone
  in **Settings**. Under **Settings → Employee portal theme**,
  set accessible colours, sign-in wording and the mail sender display name.
- **Course categories.** Set **Folder** on a new course. **Courses** lists and
  filters it, the learner catalog calls it **Subject**, and **Settings → Data
  export** includes it in every course record.
- **Assignment exceptions.** Under **Settings → Deferrals and exemptions**,
  choose how long exceptions may last and whether team managers can grant an
  exemption.

- **Custom employee fields.** Define fields in People and populate them with a
  roster import. Authorized people can view and search those fields. The owner
  can download the filtered People workbook.

[Atlas Robotics](examples/atlas-robotics/README.md) walks through those settings
in a fresh local Beam installation.

The [Brightpath Physio example](examples/brightpath-physio/README.md) walks
through setup, branding, a custom field and a change to the deferral workflow.

## What a person can do

- **Owner:** names the business and its time zone, invites adult staff with
  roles (author, reviewer, learner, manager, assessor) and teams, removes or
  restores access, and moves records in from TalentLMS.
- **Author:** uploads owned procedures and media with licence evidence and a
  responsible reviewer, builds courses (lessons citing exact source versions,
  a deterministic quiz, an optional practical assessment) and submits a revision.
- **Reviewer:** publishes or returns the revision, chooses whether open or
  completed learners move to it, and decides source-change notices and
  scheduled content reviews.
- **Manager:** builds role paths with prerequisites and renewal intervals,
  assigns courses and paths with due dates in an explicit time zone, works the
  overdue, retry and renewal queues, records attested offline training and reads
  any learner's record.
- **Learner:** resumes lessons on any device, takes quizzes, submits practical
  evidence and keeps certificates for completed revisions.
- **Assessor:** accepts or returns practical evidence sent to them by name.

Your own agent can prepare work through a scoped, expiring credential: course
drafts with the source passages they rely on, targeted assignment plans,
reminder drafts, question plans, process changes and practice scenarios.
Connect it to `/mcp` (MCP 2026-07-28 or 2025-11-25); `/api/beam/mcp` is an
alias of the same shared door. The owner first chooses the company policy on
`/agents`, with no preset answer. MCP and preparation REST calls share policy,
Pause, audit and replay checks. Existing application grants keep their selected
native jobs, exposed as `beam.material.search`, `beam.report.read` and
`beam.draft.propose`, without adding authority.
Nothing reaches staff until a person approves it at **Agent work**, and every
decision is recorded. Staff answer question plans optionally and without their
names; practice scenarios are never scored. Optional course preparation and the
source-grounded tutor call the employer’s connected model account only after the
owner approves the exact disclosed request and its estimated USD reservation.

This MCP adoption covers existing preparation jobs only. Resources, prompts,
events and subscriptions are undeclared and receive typed refusals. Publication,
assessment and proposal decisions, enrollment, automation and provider tools,
complete Core coverage and the full learning-coordinator week remain gaps. See
[the agent guide](docs/agent-work.md) for the tool inventory and current limits.

Every completion records the exact course and assessment revision and its
evidence. Beam's certificates are the business's own record of completion, not
an accreditation or a statement of competence.

## Moving in

The first move-in kit reads a TalentLMS course list (CSV) and course reports
(Excel: users overview and timeline). The preview writes nothing; apply is bound
to the reviewed preview; imported completions stay labelled as TalentLMS
history; undo keeps anything a manager reviewed after import. See
[CONTRACT.md](CONTRACT.md) (BEAM-15).

The owner can also bring in dated completions from a Trainual **By user** content report CSV. See the [Move in guide](docs/move-in.md#trainual-completion-history).

## Documents

[docs/](docs/site.json) — the owner guides (getting started, courses, assignments, learning, reports,
agent work, moving in, backup and restore), published with the run site. `rer build --site` writes the run site
(the landing page, the Run page and these docs) to `dist/site`. [CONTRACT.md](CONTRACT.md) — clauses and proofs. [ACCEPTANCE.md](ACCEPTANCE.md) —
the first-release outcome and what is still owed. [AGENTS.md](AGENTS.md) — how
to change Beam, including its shared MCP door and JSON preparation API. [OPERATIONS.md](OPERATIONS.md)
— data custody and deployment. Licence: MIT ([LICENSE](LICENSE)); the fonts are
under the SIL Open Font License ([public/fonts](public/fonts/README.md)).
