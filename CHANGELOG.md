# Changelog

## 0.1.8 — 2026-12-31

When a new course revision changes the assessment, the learner’s transcript now lists the lesson revision IDs recorded on the earlier assignment at the time of the move. Each progress reset keeps its own list. Later work on the replacement assignment leaves both lists intact.

Update from 0.1.7 without migrations. Keep the same database, files, settings, pairing, access restrictions and history import switch. In Reports, open a learner’s transcript and expand Evidence references. Compare the reset and move with the JSON, CSV and XLSX for that learner.

Download older transcripts again to see retained records. Beam reads the reset archive and the progress still linked to the earlier assignment and revision. It cannot reconstruct missing records. An empty list alone does not prove the learner did no work.

To go back, stop writes and take a backup. Check the signed 0.1.7 release on an isolated copy of the current data with delivery disabled. Serve 0.1.7 with the same data and settings. Its move entries omit lesson IDs again. Reset history and later progress remain available.

## 0.1.7 — 2026-12-27

When a learner moves to a new course revision, the history on their earlier assignment now shows the lessons they had finished. Beam 0.1.6 showed zero there. It separates lessons done in that revision from lessons carried in, names the next lesson, and says when the history is unavailable instead of showing zero. A reset keeps its own history.

Each learner keeps the instructions of the revision they were assigned, with a notice when a newer one is published. Drafts no longer supply the title of published or past training. If the assessment stays the same, a move keeps quiz attempts, granted retries and a running quiz with its saved answers and original deadline. Reports, transcripts and certificates link to the revision and attempts behind each result.

Update from 0.1.6 without database migrations. Keep the rer version, settings, pairing, access denials and the history import switch. Existing assignments, lessons, attempts and certificates stay as they are and the corrected history appears when you open them. Check one learner who was moved to a new revision: open the earlier assignment and compare its history with the transcript.

Reports now count quiz attempts carried over by a move, and offer Canceled as a status. In the CSV, workbook and report feed, Quiz passed can also read awaiting grading or in progress. Update anything that expects only yes or no.

To go back, serve 0.1.6 on the same database, files and settings. Courses, assignments, progress, attempts and certificates stay, but moved learners show zero earlier lessons again until you return. Let running timed quizzes finish first. On 0.1.6 a quiz that was moved while running disappears from the new assignment, and the learner can start a second one with a new deadline.

## 0.1.6 — 2026-12-18

Manage training opens on its counts, the overdue list and the decision panel. Assign a course and Record offline training open from two buttons in the page header instead of two long forms below. The side menu groups its links under Team, Course library, Learning, Operations and Administration, and opens the group that holds the current page.

Update from 0.1.5 without database migrations. Keep existing settings, pairing, access denials and the history import switch. Check that both training buttons open their forms and that every menu link you could reach before is still listed.

## 0.1.5 — 2026-12-12

Business can verify the active Beam owner and revoke individual agent tokens. Open can prefill the sign-in email. Owner verification follows the Beam history import switch and respects revoked keys.

Apply migrations 0142 through 0145 in order. The deployment setting RER_IMPORT_DOOR=off closes Business imports even when the saved switch is on.

## 0.1.4 — 2026-12-04

- Set up Beam with a company name, time zone and an editable onboarding draft built from the company's overview and offerings.
- Use rer 0.2.191 and the refreshed shared MCP door. Standalone installations apply the default policy to already scoped credentials. Paired installations use signed Business policy.
- Check deployed owner mail through `rer smoke` with the configured sender.
- Follow the shared agent instructions for first setup, adaptation, deployment and later updates.

No database migrations are required from 0.1.3.

## 0.1.3 — 2026-12-02

rer 0.2.177: setup finishes inside an agent sandbox that refuses ps

## 0.1.2 — 2026-11-30

Release carries the site bundle for the Run Edit Run catalogue.

## 0.1.1 — 2026-11-26

Beam is training for your own procedures: a reviewer publishes an owned procedure as a course, staff complete the right revision, and managers can recover who completed what, when and on which evidence. It runs in your own Cloudflare account.

Prepare Beam for hosted installation with a digest-bound setup manifest, a deployment specification, dispatch-only Managed delivery and configurable hosted mail. Existing training records retain their existing project identity.

### What changed since 0.1.0

- **Owner sign-in and hosted setup.** The first owner claims Beam through a signed sign-in, and a hosted install reads one setup manifest and deployment specification.
- **Mail optional.** A Business can run Beam with mail off, or set Managed or direct-provider mail.
- **Frontline staff and portals.** Frontline sign-in methods, roster feed previews, themed enterprise portals with claims, learning, timed assessments, practical sign-off and quiz review.
- **Tutor and sources.** A consented tutor, source upload custody, and Microsoft Entra and Microsoft source connections.
- **Agent door.** Agents work through the company agent door with relay, replay custody and privacy rules, and every action an agent prepares still waits for a person.

### Upgrading

Migrations `0017_owner_signin` through `0127_business_retired` under `migrations/core` are added since 0.1.0 and listed in RELEASE.json; shipped migrations are unchanged. Preserve the existing project identity and applied migration bytes, and follow OPERATIONS.md for recovery.
