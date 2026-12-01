Beam has two export paths. Use an installation archive to keep a restorable
copy. Use [Learning data export](/docs/data-export) when moving records to a
different system or reading them without Beam.

## Back up a local installation

Stop dev or preview if running, pause writes, and run from the installation's
checkout. Use a new filename for each archive.

```sh
rer export --output exports/beam-before-upgrade.rer
git rev-parse HEAD
git status --short
```

Keep the archive with its embedded integrity receipt, the exact source commit
and any uncommitted business source changes. Store private runtime configuration
separately so you can reconfigure providers. Keep these materials in protected
storage outside any served or tracked directories. An archive contains staff
records, evidence and retained original files.

The archive includes durable business settings (including the employee portal
theme), the directory, courses, assignments, revision history, completions,
audit and import journals, plus retained content-addressed files. App branding
in `src/branding.json` comes from source. Sign-in accounts, sessions, provider
secrets and private configuration do not travel with the archive. Some
short-lived or private records, including tutor questions and answers, are
excluded. Restored grants for features such as application credentials and
report links keep their history and require reissue. The archive manifest lists
its exclusions. This command covers the local installation. Verify hosted
resource coverage separately before relying on a hosted backup.

## Restore into a fresh copy

Start with a fresh clone at the source commit you recorded, including your
business changes. Install dependencies and import **before** running setup,
starting dev, or configuring this copy. Stage the private archive as an
owner-only file inside the new checkout and pass its relative path. This
example starts with the archive in a sibling `backups` directory. Keep the
source installation intact while you verify the restore.

```sh
rer install
mkdir -m 700 -p exports
install -m 600 ../backups/beam-before-upgrade.rer exports/beam-before-upgrade.rer
rer import --input exports/beam-before-upgrade.rer --yes
rer export --output exports/beam-restore-check.rer
rer archive diff exports/beam-before-upgrade.rer exports/beam-restore-check.rer
rer setup --owner-email owner@example.com
rer dev
```

Read the archive diff for changed rows, file objects, payloads, schema and
configuration requirements. Review any reported differences against the
restore policy, including disabled grants. The command prints differences
without changing its exit status. Use the existing owner
mailbox when the same person will continue to own the installation. Finish
first-run confirmation, then open a few known records and download a source or evidence file. Compare
its SHA-256 with the original. Check your business settings, course
categories, rule revisions and scoped reports. Reinvite a staff member and
verify both their access and a boundary they should still have. Keep the
pre-restore archive until those checks pass.

If your installation processed erasure after the backup, supply the later
trusted archive from the same installation using `--journal`. Stage it
beside the backup with the same permissions. See the
[restore command contract](https://github.com/just-every/run-beam/blob/main/SEED-COMMAND-CONTRACT.md#commands-and-flags)
for compatibility and legacy recovery flags. Import validates the archive and
refuses a populated destination. Keep that data and use a separate checkout
for the restore.

## Let your staff back in

People whose accounts need reconnecting show **Needs an invitation** on
**People**. The owner presses **Restore access** and the person accepts the
fresh invitation. Their assignments, completions and certificates stay with
the original staff record. For a local recovery drill, use **Sign in as**
on the keyed dev sign-in screen. A hosted installation needs working mail or
another provisioned staff sign-in method.

## Start over

`rer reset --yes` removes all local data, the owner and the private settings
from this copy. Export first if you want the data back. Archives in the
`exports` folder are kept.
