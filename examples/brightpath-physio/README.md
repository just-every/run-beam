# Brightpath Physio

Brightpath Physio is a fictional group of four Leeds clinics with 30 practitioners. Each clinic manages training around appointments. The central learning team reviews exemptions, and practice leads use clinical specialties to find staff for service-specific training.

## Start a local copy

Start from a fresh Beam checkout so the sample roster stays out of your existing directory. From the repository root, follow [Run an existing checkout](../../README.md#run-an-existing-checkout) through installation, then use these answers in place of the normal setup command. Use `rer_beam` for `rer` if you used the npm bootstrap.

```sh
mkdir -p exports
install -m 600 examples/brightpath-physio/setup-answers.json exports/brightpath-answers.json
rer setup --answers exports/brightpath-answers.json --non-interactive
rer dev
```

The sample owner is `training@brightpath.example`. If the Cloud setup command fails after claiming that owner, use the [startup recovery](../../README.md#run-an-existing-checkout) and continue with `dev`. Finish setup from the private `RER_OPEN` URL, then save **Brightpath Physio** and **Europe/London** on **Business settings**. Setup writes the name and colour into `src/branding.json` in this checkout. Keep the sample answers here in the example so the seed retains its Beam branding for new installations.

## Brand the employee portal

On **Business settings → Employee portal theme**, enter these settings and save. Check the colours in the app. To check the heading and text on the ordinary sign-in page, follow the [preview steps](../../docs/getting-started.md#make-beam-yours).

| Setting | Value |
| --- | --- |
| Primary colour | `#145A55` |
| Accent colour | `#276C5C` |
| Sign-in heading | Brightpath Physio staff training |
| Sign-in text | Sign in to complete clinic induction and keep your training up to date. |
| Email sender name | Brightpath Physio Training |

## Add and find practitioners

1. In **People → Teams**, add `Headingley`, `Chapel Allerton`, `Roundhay` and `Horsforth`.
2. In **People → Directory fields → Add or change a field**, create **Clinical specialty**. Tick **Managers may read it for people in their teams** and save.
3. In **Import a roster**, upload [practitioners.csv](practitioners.csv), leave invitations off and keep the missing-person policy at **Keep them as they are**. Preview and confirm that **Clinical specialty** maps to the new field, then apply all 30 rows. The rows are fictitious staff records with no work email addresses.
4. Search `sports rehab` in **Search people**. The six matching practitioners should appear with their specialty. **Download people (Excel)** should contain those six rows, with the **Directory field: Clinical specialty** column. Clear search to return to the full directory.

## Review training exceptions

In **Business settings → Deferrals and exemptions**, set **Longest deferral (days)** to `30`, leave **Longest exemption (days)** at `365`, clear **Managers may exempt** and save the policy. Clinic managers can defer up to 30 days to account for rota gaps. Learning administrators can grant exemptions for practitioners in their own units, and the owner can grant them across the group.

The sample uses Beam's setup answers, theme, roster, directory fields and exception policy. The People list, search and Excel download are shared Beam features, so every business can use them with its own directory fields.
