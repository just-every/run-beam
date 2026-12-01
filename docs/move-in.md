Beam imports TalentLMS course content and training history from TalentLMS, Trainual and Docebo. Imported history never satisfies a current assignment.

## Trainual completion history

In Trainual, open **Reports → Content report**, select a subject, then choose **By user → Download .csv**. In Beam, sign in as the owner and open **Move in → Move in from Trainual**. Upload the original CSV (up to 10 MB), choose **Preview Trainual import**, review the row results, then choose **Apply reviewed import**. Select **Add a new report to the previous Trainual import** when bringing in another subject or a refreshed report. An identical file can be applied again without adding any records. [Trainual reporting instructions](https://help.trainual.com/en/reports)

Beam imports 100% rows with valid completion dates as **Trainual history**, preserving the subject title, user name and email, score, completion timestamp and reported due date. Beam identifies each completion by subject title, work email and reported timestamp so it keeps separate completions on the same day. Review the matched people, unresolved work emails and reasons for skipped rows in the preview. Beam also lists extra columns and keeps their values in the retained original and review plan. Reported due dates are historical, and Beam creates no assignments from them. Beam discards uploads that contain an erased identity. Course mapping, certificates, course content and user provisioning are outside this CSV import. [Trainual's report fields and date example](https://trainual.com/manual/the-five-days-of-trainual-automate-subject-outlining-test-creation-content-enhancements-and-more#report-exporting-enhancements)

## Import a course and quiz

In **Move in → Import a course and quiz**, upload a UTF-8 CSV prepared from the TalentLMS course editor's unit list. Use `Unit Name,Type,Content` in course order. The optional `Content` column carries plain text into an editable lesson. Text units with just a name become outlines to fill in before submitting for review. Upload a question file for one test and enter its exact unit name if the list contains several tests.

Choose an original GIFT or Aiken file, or prepare a UTF-8 CSV with `Question,Type,Answers,Correct,Points` from the exported questions and their verified answers. Select **Printed test PDF (preview only)** to read text extracted from the PDF. Keep the original for images and layout. TalentLMS can print an instructor's correctly completed attempt as an answer reference. [TalentLMS test export instructions](https://help.talentlms.com/hc/en-us/articles/9652304042780-How-to-print-or-export-a-test-in-TalentLMS) · [Print a test attempt](https://help.talentlms.com/hc/en-us/articles/18979508065692-How-to-print-a-user-s-attempts-in-Tests-SCORMS-and-Surveys)

| Type | Answers | Correct |
| --- | --- | --- |
| Multiple choice | One option per line | 1-based correct option numbers, separated by commas or spaces |
| Fill the gaps | One line per blank, with accepted variants separated by a vertical bar | Leave blank |
| Ordering | One item per line in correct order | Leave blank |
| Match the pairs | One `left = right` pair per line | Leave blank |
| Free text | Assessor's grading guidance | Leave blank |

Quote CSV fields that contain commas or line breaks. Leave out empty lines inside answer lists. `Points` is optional and defaults to one. The preview explains skipped rows, names populated fields left out of each imported row and shows the draft answer key. Review scoring rules in the draft, including GIFT questions that awarded credit per option. Beam scores selected choices as a set. The pass percentage and attempt limit start at 100% and one attempt. Set different values in the import form or the draft editor. A draft with written questions needs a named assessor before submission.

The preview saves nothing. **Approve and create draft** opens the editable course. Approve from the same owner session that opened the preview. Repeating an identical approval opens the same course and preserves later edits. Fill in outstanding lessons and submit the draft for human publication before assigning it to a learner.

## Upload and review historical records

Open **Move in** as the owner. Choose a course-list CSV and up to three report XLSX files on the screen (the API accepts five), their TalentLMS course IDs and optional replacement Beam courses, and the source date order. **Preview import** uploads the original files in bounded parts through Base's operator import door; JavaScript is required for that upload. Only this page permits the same-origin static uploader script and same-origin chunk connections under CSP; inline, eval and external scripts or connections remain forbidden. Planning retains originals and a review plan but writes no native training records.

Review the source/effect counts, rejections, explained omissions and differences. **Apply reviewed import** approves that exact fingerprint. If there is more work, **Continue reviewed import** applies the next bounded part. A changed or stale plan must be reviewed again; no hidden retry loop applies it.

The original bundle is JSON containing `courseList: {filename, base64}`, `reports: [{course, file: {filename, base64}}]`, `dateFormat` (`DMY`, `MDY` or `YMD`) and `mappings` keyed by TalentLMS course ID. The CSV/XLSX originals stay inside the retained bundle. Employee matches and course mappings are included in the reviewed interpretation. Unknown people remain explicitly unresolved history. Duplicate completion rows and non-completion events remain explained omissions.

## Reconcile, catch up and undo

**Check native records** compares the imported records with their retained sources. A manager can mark a history row reviewed; undo preserves that later decision. **Undo this import** uses bounded parts too. Import history identifies owner approvals and approvals made through Business separately.

Choose **Update the previous TalentLMS import with this export** to plan a catch-up against the same lineage. Review the differences before applying. Catch-up replaces only unchanged imported records; later native reviews or edits are protected and reported. No import grants sign-in access, publishes a course or sends a message.

## Business imports

To count imported completions as current on cutover day, the owner or the learning administrator of the course's unit decides one credit per mapped course. `credit.preview` with `{ course, intervalDays }` writes nothing and lists who would be credited (the latest matched completion per person) and each exclusion with its reason: `expired` (older than the interval), `unmatched` (no Beam person), `native_current` (a current Beam completion always wins) or `already_credited`. `credit.approve` with the same fields and a written `reason` records the decision; each credited person counts as current on **Compliance coverage**, "credited from TalentLMS history", until the completion date plus the interval in your business time zone, then expiring and missing. `credit.undo` with `{ credit, reason }` ends it. Credits never change imported rows, assignments or completions, and agents cannot decide them. The import-step screen, renewal scheduling from credited expiries, enrollment suppression and transcript lines are still to come.

Owner imports and Business use the same upload → plan → reviewed fingerprint → apply → reconcile → undo pipeline. Self-hosted Business imports start disabled and require the installation's configured trusted claim key ring. Enable or disable them on **Move in**. On a Business-provisioned installation, RER's server-owned `RER_IMPORT_DOOR=on` approval enables the door after the first owner claim. Later owner paths heal a missed enable step; none reopens a door the owner disabled. Grant and signed-claim verification share the configured RER claim app origin and key ring. Revoked key IDs stay revoked after re-enabling, and the owner's own history and undo remain available while Business is off.

## Custody and erasure

The installation archive retains import custody along with native history. Custody includes upload chunks, retained plans, approvals, namespace/destination bindings and failed-apply facts. Beam's employee-erasure door is still an OPS-003 gap: it must cover these records and every erase path before it ships, while retaining permanent settings and revoked signing keys.

## Imports from before the shared door

These remain labeled **Legacy owner import**, with original files, fingerprints, principal bindings and review decisions unchanged. No Business approval is invented. The current owner can undo them while Business is off, one bounded step per click. Interrupted old imports can only be discarded; they cannot resume forward. The original undo policy still protects later native edits.

## Docebo Users – Courses CSV

In Docebo, create a **Users – Courses** custom report in English. Under **View options**, include **Username**, **User unique ID**, **Email**, **Course title**, **Course unique ID**, **Course enrollment status** and **Completion date**. Include **Full name** (or **First name** and **Last name**) and **Final score** if you want those values in Beam. Set the report time zone to UTC and keep it the same on later exports. Export as **CSV** and download the original after the background job finishes. Use the active and archived enrollment filter if you need earlier completions still present in Docebo. [Docebo export instructions](https://help.docebo.com/hc/en-us/articles/360020124159-Creating-and-managing-custom-reports) · [Docebo report columns](https://help.docebo.com/hc/en-us/articles/23942345273874-Configuring-view-options-for-custom-reports)

As Beam's owner, open **Move in**, choose the original CSV (up to 10 MB) under **Move in from Docebo**, and select **Preview Docebo import**. Check each proposed learner match, course, completion date and optional final score before choosing **Apply reviewed import**. Beam matches work emails within your installation and records completions as Docebo history. It reads dates as `YYYY-MM-DD` with an optional 24-hour time, including seconds and fractional seconds.

The preview lists skipped rows and explains why, including non-completions, missing people, invalid dates, duplicate completions and conflicting identities or completion evidence. It names extra columns kept only in the retained CSV, such as branch names, enrollment dates and custom fields. Docebo may omit values for archived enrollments. Each imported completion needs a source user ID, source course ID and completion timestamp or date. If the CSV has dates only, two completions by the same user for the same course on one date cannot be distinguished reliably.

Reusing the same CSV adds no duplicates. For an updated snapshot from the same Docebo tenant, select **Update the previous Docebo import with this export**. If a Docebo user ID now matches a different Beam person, the preview holds their rows, including newly dated completions. Earlier records stay in place when rows disappear from a later export. This import covers training history. Work accounts, assignments, Beam course mappings, course materials, certificates and the Docebo report refresh time require separate handling.
