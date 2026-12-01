# Upgrade an adapted Beam checkout

Keep the last upstream release tag and your installed commit in your change
record. Keep business fixtures and code overrides in their own commits and
directory. Set business identity, employee portal appearance, course tags and
role paths through Beam where possible. These settings live in the installation
and travel with its archive. Installation branding in `src/branding.json`
lives in source, so keep that change in its own commit. The
[Fernleaf example](examples/fernleaf-field-services/) shows this split.

## Rehearse on a separate copy

1. Read the target tag's `CHANGELOG.md` and `RELEASE.json`. For a skipped
   release, read each intervening tag's notes and migration list too.
2. Pause writes to the source instance and follow the [backup guide](docs/backup.md).
   Record the source commit and keep the archive and private runtime settings
   in protected storage. Restore into a fresh checkout of the **old adapted
   commit** and verify it before changing versions. Keep the original checkout
   and its state available.
3. In the rehearsal checkout, create a temporary branch at the adapted commit
   and merge the explicit target tag. With `upstream` pointing to the Beam
   repository (use `origin` if it already points there):

   ```sh
   git fetch upstream tag v0.1.2
   git switch -c rehearse-beam-v0.1.2
   git log --oneline v0.1.1..v0.1.2
   git diff --name-status v0.1.1..v0.1.2
   git merge v0.1.2
   ```

   Substitute your old and new tags. Restore the old archive and finish owner
   setup **before** merging so the rehearsal exercises the same local database
   across the upgrade. Stop dev or preview before the merge and install.
4. Install the target's pinned dependencies and run `rer setup` in the
   rehearsal checkout to apply its pending migrations to that same database.
   Start `rer dev` and sign in. Check the portal branding, business settings,
   course category, assignment rules, one existing record and attachment, and
   the second staff member's actual permissions. Stop the app, run
   `rer verify`, and export a new archive from the upgraded copy.
5. Repeat the verified upgrade against the intended installation after a fresh
   backup. For local recovery from a failed upgrade, check out the pre-upgrade
   adapted commit in a fresh directory and restore the pre-upgrade archive.
   Keep the upgraded copy for investigation and reconcile any changes made
   after the backup before returning staff to the recovered copy.

## Resolve overlaps

- Business examples in their own directory and settings saved through the app
  generally need no source merge. Compare `src/branding.json` and other
  intentionally changed tracked files with the target whenever upstream edits
  the same file. Preserve the business values and adopt any new upstream keys.
- Keep the target release's `package.json` version, `seed.json` release metadata,
  and `RELEASE.json`. Preserve your intentional dependency changes and
  regenerate `pnpm-lock.yaml` with the target's pinned pnpm when dependencies
  differ. Stage the intended files, including new example files, then
  regenerate `sources.lock.json` with `node scripts/edition-authoring/cli.mjs lock`.
  Run
  `node scripts/edition-authoring/cli.mjs check` and
  `node scripts/edition-authoring/cli.mjs verify-base --offline`.
- Preserve the installation's project identity and the filenames and bytes of
  all applied migrations. If your own pending migration overlaps an upstream
  one, review both schemas and put any remaining custom changes in a new forward
  migration. If both histories already applied different changes under the
  same migration filename, stop and reconcile the histories in a rehearsal
  before applying anything to the working installation.
