# Atlas Robotics

Atlas Robotics is a fictional 120-person Berlin startup that builds and
services autonomous mobile robots for warehouses. Its assembly, test and field
service teams share training by robot platform. Shift leads can defer a course
for a short staffing conflict. Learning administrators decide exemptions.

## Install with Atlas branding

Use a fresh Beam checkout. Follow the [checkout bootstrap](../../README.md#start-from-an-existing-checkout)
through `rer install`, then run the commands below. `owner@example.test` is a
disposable local owner. Setup copies the brand name and colour into the app's
generated `src/branding.json` in this checkout.

```sh
mkdir -p exports
install -m 600 examples/atlas-robotics/setup.example.json exports/atlas-setup.json
rer setup --owner-email owner@example.test --answers exports/atlas-setup.json --non-interactive
rer dev
```

If setup reports a shutdown failure after claiming the owner, follow the
[checkout recovery instructions](../../README.md#start-from-an-existing-checkout).

Open the private `RER_OPEN` link and confirm the owner. In **Set up your
business**, use `Atlas Robotics` and `Europe/Berlin`. Then go to **Settings →
Employee portal theme** and save these values.

| Setting | Atlas value |
| --- | --- |
| Primary color | `#005b57` |
| Accent color | `#1e4760` |
| Sign-in heading | `Sign in to Atlas Robotics Training` |
| Sign-in text | `Training for Berlin assembly, test, and field service teams.` |
| Email sender name | `Atlas Robotics Training` |

The app header and browser title show **Atlas Robotics Training**.

## Group courses by robot platform

In **Courses → New course**, create a draft named `Shift handover for field
service` in the folder `AR-40 robot platform`. Use `Document open service work
and hand over responsibility before the next shift.` as the summary. Choose a
reviewer from the list. The owner can create the draft before inviting any
reviewers.

The folder appears next to the course in **Courses**. Select it in the
**Folder** filter to find the draft. For the learner view, follow [Review and
publish](../../docs/review.md), then offer the published course through
**Catalog enrollment**. Learners offered the course can choose the same folder
under **Subject** in **Catalog**.

In **Settings → Data export**, download the learning data JSON. Look for the
course by title in `records.beam_courses.rows`; its `folder` is
`AR-40 robot platform`, including while the course is a draft.

## Give shift leads a short deferral window

In **Settings → Deferrals and exemptions**, set **Longest deferral (days)** to
`7` and **Longest exemption (days)** to `30`, clear **Managers may exempt**,
and save. A shift lead can defer training briefly while colleagues cover a
customer handover. The owner or the responsible unit's learning administrator
decides exemptions. Beam keeps the original deadline and the recorded reason.

## Check the public sign-in page

`rer dev` uses a local persona picker for sign-in. To see the page your staff
would use, run `rer dev --stop`, then `rer preview`. Open `/signin` at the
loopback address printed in `RER_READY` in a signed-out browser. It shows the
Atlas heading, wording and teal button. Run `rer preview --stop` when done.

The Atlas values live in this example and in the local installation you apply
them to. The only product change needed is the generic **Folder** field on the
new-course form and creation API. It uses Beam's existing folder, course list,
catalog filters and export format.
