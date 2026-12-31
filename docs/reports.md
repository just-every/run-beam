Beam keeps the record of who completed what, against which revision, with what evidence.

## The training report

Open **Reports**. Filter by **Course**, **Team** and **Status**, then press **Apply**:

| Status | Meaning |
| --- | --- |
| Open | Assigned and not yet complete. |
| Overdue | Assigned and past its due time. |
| Completed | Completed against the named revision, and current beyond the expiring window. |
| Expiring | Completed, and the completion expires within the expiring window: 30 days unless the owner changes it on **Compliance coverage**. |
| Deferred | Assigned, with a deferral that still holds: not counted overdue until its end date. |
| Exempt | Assigned, with an exemption that still holds: the requirement is waived until its end date. |
| Missing | The person lacks a current, approved external certificate for a requirement. |
| Canceled | The assignment ended without completion, including an optional course the learner left. |

Each record counts once. Add the eight status counts to check the total. If a reviewer moves open work, the report counts the replacement assignment. The transcript keeps both assignments.

Deferrals and exemptions leave the due date in place. The row shows any earlier due date and keeps the exception, its end date, reason and approver after it ends.

Each row shows the learner, the course and revision, the due time in its time zone, lessons done, quiz attempts, the practical decision, the completion date with its certificate number, and when it expires.

A running timed quiz shows as in progress. A submitted quiz counts as an attempt, but written answers need a decision before they count toward a best score. Both the report and **Course quality and effort** count attempts carried over with an unchanged assessment. Reset attempts remain in the transcript.

**Download CSV** or **Download XLSX** gives you the same rows. Each CSV row and the workbook’s Definitions sheet include the time, time zone and filters.

For a BI tool, the owner issues a **reports.read** credential on **Access** (optionally for some teams). The tool reads the whole report over HTTPS at `/api/beam/v1/report/feed.csv` or `/api/beam/v1/report/feed.json` with the header `Authorization: Bearer <token>` and the same course, team and status filters. Each refresh is a full snapshot as of its watermark; the schema id `beam.report-feed.v1` keeps the field names and types stable, and evidence files, answers and contact details are never in it. Revoke the credential on Access and the next refresh is refused. Beam has not yet been checked against Power BI Desktop, Excel Power Query or Google Sheets themselves.

## Compliance coverage

From **Reports**, open **Compliance coverage** to see who is covered against what they are required to complete. Every active employee a requirement applies to counts once per course: the current revision of their team's role path, an audience that enrolls them, an assignment, or an external-certificate requirement, each shown with the date its policy took effect. People on leave or no longer employed are not counted.

| Status | Meaning |
| --- | --- |
| Current | A completion of the course that is still valid, or a credit for imported history until its credited expiry. |
| Expiring | Current, but it expires within the expiring window. |
| Overdue, Open | Not current, with an assignment past its due time or not yet due. |
| Deferred, Exempt | Not current, with a deferral or exemption that still holds on the assignment. |
| Missing | Required, with no current completion, credit or open assignment. |

A Beam completion always wins over a credit. The line above the tables adds up: required = current + expiring + overdue + open + deferred + exempt + missing, out of the active people in your report scope. Filter by **Team**, **Role**, **Location**, **Course**, **Status** and **Policy effective by**, and open any course, role, location, team or requirement to see only its people. Each row names the requirements behind it and the evidence: the completion and its revision, the open assignment and its due time, or the credit "credited from TalentLMS history" with its expiry and the decision behind it. History imported from a previous system is counted beside a row and never counts as current learning. Role and location are shown, filtered and grouped only for people whose directory record you may read (the owner, their units' learning administrators and their team managers).

The owner sets the **Expiring window** (1 to 365 days) at the foot of the page; the training report, **Manage** and learner records use the same window. The same figures are at `GET /api/beam/coverage` with the same filters as query parameters.

## Course quality

**Course quality and effort** (from the training report) shows, for each course, every published revision side by side over the people your report covers, or one team: how many were assigned, completed, still open or canceled; the median days from assignment to completion; how many finished each lesson and where unfinished learners stopped; how each quiz question was answered and how many learners needed a retry; and how much feedback came in. Each figure shows what it is out of, and what is missing is named rather than guessed. Per course it also shows review cycles and turnaround (Beam does not record time spent writing or reviewing) and how long ago the current revision was approved, with its next review date.

These are learning activity, not work results, and nothing is shown per person: private practice, anonymous answers and the nameless survey are never included (survey results stay on each revision, shown once enough people have answered).

## Saved dashboards

From **Reports**, open **Saved dashboards**. Owners, managers for their teams, learning administrators for their units and custom roles with report access can save a name, course/team/status filters and selected fields: name, course, due time, status and completion time. A dashboard is live data, not a snapshot: its as-of instant and saved filters appear on every view and CSV download. URL query changes do not change that saved selection. Dates in these selected fields are UTC.

The creator or owner adds a named viewer by work email. Viewers must already have their own current report authority; sharing grants no new access. Every opening and download uses the people both the creator and viewer can currently report on. A team outside either person's reach, ended grants or an empty common scope refuses access. Private answers, practice, evidence files and learner/evidence links are excluded.

A **restricted link** is for one named signed-in viewer, expires within 90 elapsed days and is shown only once. The form's expiry is UTC. Copy it when it appears; Beam stores only its hash and never puts the reusable link in Audit. A signed-out recipient signs in and then opens the original link again. **Revoke access** ends one share or link; **Revoke entire dashboard** ends them all immediately, including already-open sessions' next request. The owner can revoke a dashboard after its creator loses report authority. Restricted-link responses (including sign-in guidance and refusals), one-time URL output and CSV suppress the browser referrer. Ordinary management and named-view pages use same-origin; every mutation checks the exact application Origin.

## Weekly manager reports

The owner opens **Reports → Scheduled reports**, chooses a saved dashboard and a named manager, then sets a weekday, local time and IANA time zone. Beam checks for due reports every 15 minutes. When clocks go back, Beam uses the later occurrence of a repeated time. When clocks skip the chosen time, Beam moves it forward by the clock change. The manager can open the live CSV in **Scheduled reports** for seven days from the scheduled time. When email is configured, Beam also sends the manager a link that requires their work sign-in.

The owner sees each recent run’s release, withholding and email status. An email marked **accepted** was accepted by the provider. The creator and manager must still have access when Beam runs the schedule and when the manager opens the download. **Stop schedule** closes its downloads and stops future runs. The owner can replay a known failure in **Scheduled reports** after resolving it under the current **Automation** policy.

Installation restore keeps the schedules and run history and stops active schedules. The owner creates a new schedule to resume delivery from the restored installation.

## A learner's record

Select a person's name in **Reports** to see assignments, completions with certificates and any imported history. Beam labels imported history separately and excludes it from the completion count. Authorized report readers can check the source, historical completion, status, expiry, approver, date and written reason for an active credit decision. Credit creates no Beam completion or certificate. A current native completion takes precedence.

## Transcripts

Open **Transcript** on a person's record or on your own **My learning** page. Select a course title to inspect that assignment, an attempt to see the submitted response, or a completion to see the certificate. The transcript also records assessor decisions, attendance, due-date changes, access extensions, resets, cancellations and imported history with its source.

Expand **Evidence references** to match an assignment and revision to the IDs in the report. A completion identifies the lessons and passing attempts it used. A carried attempt keeps the earlier revision where the learner answered the questions. **Download CSV** and **Download XLSX** preserve these references and include the time zone and time of export.

For a **progress reset**, look for the lesson revision IDs saved with that reset. For a **move that changed the assessment**, look for the IDs on the replaced assignment through the time of the move. These can include credit carried in from an earlier revision. Open the earlier assignment to check which lessons carried over. A move with an unchanged assessment does not create a reset entry.

For example, if a learner finished two lessons, started over and finished only the first before the move, the reset lists both and the move lists just the first. Finishing the second lesson on the new revision changes neither entry. Match the record IDs in the downloads to the transcript JSON and compare `references.lessonRevisions`.

Download a fresh copy for older events. Only retained records can appear. A missing lesson reference can mean the evidence is unavailable.

## What a completion means

A completion records what happened against an exact revision: the lessons, the quiz attempt that passed, the practical decision or the offline attestation. It is not a statement of competence.

## Audit

As the owner, open **Audit** to see every recorded decision and change, newest first (a learning administrator sees the events about their unit's people and courses, and an auditor the completions shared with them): who made it and when, whether it came through their own sign-in or an agent's preparation credential they delegated, the exact inputs, and for automatic outcomes (a timed quiz scored when its time ran out) the rule that applied. Search by words, **Category**, **Person** and a **From**/**To** day range (whole days in your time zone), and press **Download CSV** for the same events. Events are never edited or removed: use **Add a correction** to record an explanation beside one. Anonymous answers appear without the person or their words, and practice runs are not recorded.
