# Fernleaf Field Services

Fernleaf is a fictional 40-person Portland, Oregon landscaping company. It
runs three crews: North Grounds (13), River Properties (12) and East
Enhancements (12). Three people handle dispatch, scheduling and training.
Use a few invented staff records for a local rehearsal.

## Owner setup

- Use **Fernleaf Field Services** for the installation name and business name.
  The example [installation branding](branding.json) belongs at
  `src/branding.json` in the adapted checkout before setup or build. Keep
  that source change in its own commit. In **Settings**, set **Business
  name** and choose `America/Los_Angeles` for due dates.
- In **Settings → Employee portal theme**, use forest green `#245840`,
  accent `#355C33`, heading **Fernleaf crew training**, and sign-in text
  **Sign in to find your crew checklists and refreshers.** Use **Fernleaf
  Field Services** as the sender name. Check the ordinary sign-in in preview.
- Create the three crew teams from **People**. Make the course **Irrigation
  controller handoff** and save the tag **Irrigation** in **Catalog details**.
  Use **Courses → Tag** to find it and see the category in the list. The
  owner’s [learning export](../../docs/data-export.md) retains the tag in
  `records.beam_courses` (the `tags` cell is a JSON array encoded as a string).
- Publish a reviewed revision using an owned procedure. Under **Paths**, create
  **River irrigation refresher** for River Properties. Add the published
  course with **Days after enrollment** set to **7** and **Renew every
  (days)** set to **365**. This gives the crew one week to do it during
  scheduled work and keeps a yearly refresher on record. Preview the due
  dates and assign the path. Saving a new path revision preserves earlier
  assignments and their original rules.

## Hand off a scoped role

Invite dispatch coordinator Avery Chen with only **Learner** selected and
membership in River Properties. In **People → Custom roles**, create
**River training reports** with only **Reports** checked, limited to
**River Properties**. Open the saved role, choose Avery and **Grant role**.
Use a separate browser context when signing in as Avery (the keyed dev
sign-in screen accepts an ordinary local invitation).

Avery should be able to open **Reports** and download the River crew report.
Put a sample assignment on North Grounds as a control. Avery should see no
North training records or owner settings and should be unable to create an
assignment. In a recovery drill, re-invite Avery before repeating these
checks. See [Backup and restore](../../docs/backup.md) and
[Upgrade an adapted checkout](../../UPGRADING.md).
