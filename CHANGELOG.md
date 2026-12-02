# Changelog

## Unreleased — Upload quota after restarts

- A restart no longer counts finished uploads as in progress. Recovery
  re-registered every claimed upload's leftover `<id>.json` (blob already
  moved into a project) against its owner's 10-upload limit, for an hour after
  each restart. A user who had just submitted eight samples was refused with
  "42 uploads in progress (limit 10)" while running none.
- A genuinely unfinished upload recovered at startup is dated by its last
  write, so one the browser has abandoned no longer holds a slot.
- New `node scripts/uploads-in-progress.js`: lists unfinished uploads written
  to in the last 10 minutes (`--minutes N`), exit 1 if any. Run it before
  `pm2 restart komondor-api`. Read-only, from disk.

## Unreleased — News date labels

- `/news` `dateHuman` now counts calendar days in Europe/London instead of
  elapsed 24-hour periods, and shows London time whatever the host timezone.
  An item from 6:29 PM yesterday read "Today" at 9:49 AM; it now reads
  "Yesterday". komondor-web builds the same label itself from `date`.

## Unreleased — Per-project website visibility

- Added the administrative `Project.displayOnSite` flag. Only an explicit `false`
  hides a Project, with its Samples, Runs, news and file information, from
  website lists, search, profiles, detail, status, ENA export and descendant
  writes, for administrators too. Missing and `true` stay visible, so no backfill.
- The flag is set only by reviewed mongosh commands. Request bodies cannot set
  it, the model refuses non-boolean values, and no web toggle or endpoint was added.
- Archive, reconciliation, retention, worker and Nudge behaviour is unchanged.
  Admin-only audit endpoints still return hidden records.
- `/projects/names` withholds hidden names. `POST /projects/new` now answers any
  taken name with a generic 409 `PROJECT_NAME_UNAVAILABLE`, replacing the E11000 500.
- Nothing was deployed and no production flag was set.

Operation: [project site visibility](docs/PROJECT_SITE_VISIBILITY.md).

## 2026-10-22 — Production registration completed

- Created and verified 22 Projects: 17 under `shrestha`, five under `winj`, each
  with retained creation history. The five existing Saunders owner pairs remain.
- Held `project_2178` after the fresh preview found two existing Runs linking it
  to a named Project. No competing Project or ownership change was made.
- Verified all 30,083 original documents and index definitions were unchanged,
  retained independent BSON evidence, and checked every new Project/history API
  response. API, Power and Nudge recovered after a 3 minute 18 second window.
- No files were moved/deleted, no owner notifications were sent, and no S3 transfer
  or separate bulk checksum sweep was run. Nothing was merged or pushed.

Evidence: [production registration record](docs/archive/batches/2026-10-16/registration-production-2026-10-22/README.md).

## 2026-10-22 — Administrative archive registration

- Added a prepare/apply/inspect command for registering existing, unclaimed archive
  directories with their exact spelling and approved custodian. The current target
  list contains 23 registrations: 18 `shrestha`, five `winj`.
- Added atomic creation history, retained source/Unix ownership evidence, sealed
  plans, independent-plan-copy checks, BSON exports and per-operation receipts.
  Interrupted runs verify existing results before resuming without duplicate rows.
- Protected registered Project identities/history from normal model/API mutation
  and deletion, preserved mixed-case roots on later saves, and added an admin-only
  history endpoint. Existing ordinary projects keep their normal creation behaviour.
- Added refusal checks for changed evidence, claimed roots, unfinished work and an
  expired or absent quiescence receipt. No extra payload checksum sweep is required.
- This release implements registration only. No production registration, path
  correction, notification, S3 transfer or deletion was performed during development.

Deployment and operation: [registration runbook](docs/ARCHIVE_PROJECT_REGISTRATION.md).
