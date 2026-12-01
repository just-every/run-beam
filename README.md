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

### Run an existing checkout

Run these from the repository root. If the installer has already run and `rer`
is missing from PATH, use `~/.local/bin/rer` or add `~/.local/bin` to PATH in
this shell.

```sh
rer install
rer setup --owner-email you@example.com
rer dev
```

On a fresh Cloud shell with npm, use the following if `rer` is missing or its
automatic Node or pnpm downloads fail. With the npm registry available, this
uses the exact Node, pnpm and rer versions declared in `package.json`.

```sh
rer_beam() {
  npm exec --yes --package=node@22.20.0 --package=pnpm@10.12.4 \
    --package=@runeditrun/rer@0.2.134 -- rer "$@"
}
rer_beam install
rer_beam setup --owner-email you@example.com
rer_beam dev
```

Use `rer_beam` for the other commands below in the same shell, including
`rer_beam dev --stop` and `rer_beam verify`. Refresh the package versions in
the function if your checkout changes its pins.

`setup` builds the app, applies every local migration and claims the first
owner; it exits with nothing running. Use the setup prompt instead of `--owner-email` to enter
the real owner mailbox, or pass a private mode-0600 answers file inside the
checkout: `rer setup --answers exports/answers.json --non-interactive`
with `{"OWNER_EMAIL":"you@example.com"}`. No external email is sent; nothing
needs a provider account.

On Codex Cloud with rer 0.2.134, `setup` can report `Your application is
running locally failed (Error).` after `First owner claimed`. The owner and
migrations have already been saved at that point. Run `rer dev --detach` and
check for `RER_READY` before continuing. If setup fails before the claim, resolve
the indicated step and rerun setup.

After `RER_READY`, `dev` prints `RER_SIGNED_IN` and `RER_OPEN URL`. Open that
URL on this computer. It signs you in as the owner. On the first visit, finish
setup at `/setup`, then save the business name and time zone. Treat `RER_OPEN`
as a credential and keep it out of shared logs. In a non-interactive shell,
`dev` leaves the ready server running in the background. Try the other roles
with dev personas, each a real local member:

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

Use the setup manifest for the application name and the owner's settings for the
business name, due-date time zone, employee portal theme and training policies.
Define custom employee fields on **People** and populate them with a roster.
They are available on the People list and in search within your directory access.
The owner can download the filtered People workbook.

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
