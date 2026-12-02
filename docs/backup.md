Beam exports durable learning records to an archive you keep and restores them into a fresh copy. Private tutor questions and answered caches are deliberately excluded.

## Schedule encrypted local backups

Run these commands as the operating-system user that owns the local Beam
checkout. The schedule starts paused. The example runs once a day and keeps
the seven latest successful backups in `exports/backups`.

```sh
mkdir -m 700 -p "$HOME/beam-recovery"
pnpm run backup keygen --key "$HOME/beam-recovery/backup.key"
pnpm run backup configure --key "$HOME/beam-recovery/backup.key" --interval-minutes 1440 --keep 7
pnpm run backup status
```

Use `--directory /absolute/path` to select an existing owner-only directory
(mode `0700`) on a local disk or mounted volume. Keep the key outside the backup
directory and copy it separately to private recovery storage. Keep any earlier
key needed to open archives made with it. Each checkout tracks its own schedule.
Retention counts successful archives from this schedule in its current
destination. Older destinations are left intact.

Set up a recurring job under the same user's Linux scheduler to run
`node /absolute/path/to/beam/scripts/installer/backup.mjs tick`. For example,
add this line to that user's crontab. Set the job's `PATH` to include the pinned
Node and pnpm binaries used by this checkout.

```cron
* * * * * /absolute/path/to/node /absolute/path/to/beam/scripts/installer/backup.mjs tick
```

The first tick is due immediately. Later runs follow the configured interval.
Use `pnpm run backup run` for an immediate backup or `pnpm run backup pause` to
pause the schedule. Reserve a maintenance window with `rer dev` and
`rer preview` stopped. If a local runtime still owns the checkout, the export
fails and the prior backup stays in place. `pnpm run backup status` shows when
the next run is due, the latest successful archive, and the latest failure.
A failed run is eligible again at the next interval.

Archives use AES-256-GCM. Creating or restoring one needs enough space for a
temporary plaintext archive on Linux `/dev/shm` (tmpfs). The scheduled command
runs the same export policy as the ordinary Beam export below. It publishes
the encrypted file before applying retention.

### Recover an encrypted backup

From an empty Beam checkout with its dependencies installed, use the backup
file and the matching key. Both files need owner-only permissions and private
parent directories. The command authenticates the whole backup before it
starts the ordinary Beam import.

```sh
pnpm run backup restore --input "$HOME/beam-recovery/backups/beam-archive.rer" --key "$HOME/beam-recovery/backup.key" --yes
rer setup --owner-email you@example.com
rer dev
```

To restore an archive that predates an erasure, supply the later trusted
privacy journal as `--journal exports/later.rer`, using an owner-only ordinary
`rer export` archive from the same installation. The schedule and key belong to
the original host. Configure a schedule again on the restored host when it is
ready to take over.

## Export

Stop Beam first, then export:

```sh
rer dev --stop
rer export --output exports/beam.rer
```

The archive holds durable Beam records (your business, people and teams, sources and every version, courses and revisions, paths, assignments, progress, attempts, decisions, completions, certificates, imported history and the audit trail) and every stored file. It excludes tutor questions and answers, sign-in accounts, sessions, authentication secrets and private settings. Tutor source grants restore disabled and require a fresh owner grant; model and OCR connections require fresh provisioning and consent. Keep it somewhere safe: it contains your staff's names, email addresses and records.

Save archives in the `exports` folder or anywhere outside the Beam folder. Beam refuses to write one where it would be served to visitors.

## Restore

Restore into an empty copy of Beam, such as a fresh clone on a new computer:

```sh
npx -y @runeditrun/rer install just-every/run-beam --dir beam
cd beam
mkdir -p exports && cp /path/to/your/beam.rer exports/
rer import --input exports/beam.rer --yes
rer setup --owner-email you@example.com
rer dev
```

The import checks the archive and restores it all at once, or not at all; it refuses a copy that already holds data. `rer setup` makes you the owner of the restored copy, and `rer dev` opens it signed in. Finish setup again: the confirmation belongs to each installation, not the archive.

## Let your staff back in

Archives omit sign-in accounts. Restore access for the staff who should still
have it.

- For email sign-in, choose **Restore access** on **People** to send a fresh
  invitation.
- For frontline sign-in, open **Frontline sign-in settings** from the person's
  row on **People**, or go to **Access → Shared tablets**. Turn on frontline
  sign-in and the method you use.
- For a shared tablet, register and pair the tablet again. Issue each learner a
  fresh PIN setup code from the same settings page.
- For password sign-in, use the owner API `POST /api/beam/frontline.issue` with
  the existing person's `member` ID and `mode` set to `password`. Omit
  `username` to reuse the saved username. Staff with a work email need to
  accept their fresh invitation before password setup.

After signing in, staff can open their original assignments, completions and
certificates.

## Start over

`rer reset --yes` removes all local data, the owner and the private settings from this copy. It cannot be undone: export first if you want the data back. Archives in the `exports` folder are kept.
