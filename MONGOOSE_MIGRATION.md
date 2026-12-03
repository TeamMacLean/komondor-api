# Mongoose 5.13 → 6.13 migration status and 7.x plan

## Development status — 3 December 2026

The development branch upgrades the resolved Mongoose version from **5.13.23
to exactly 6.13.13**, with **`mongodb@4.17.2` explicitly declared** for native
driver scripts. This migration has not been deployed to production.

The critical advisory [GHSA-pcrw-h46h-c93h](https://github.com/advisories/GHSA-pcrw-h46h-c93h)
allows `countDocuments()` to ignore `sanitizeFilter`. Its 6.x fix is 6.13.11;
6.13.13 also includes subsequent fixes. The old behaviour was reproduced on
5.13.23: an operator object returned both fixture records despite
`sanitizeFilter: true`. The upgraded regression rejects that operator and
still accepts a normal scalar filter. No audit exemptions have been added.

| Check | Status |
| --- | --- |
| Baseline migration and atomic-claim tests, Mongoose 5.13.23 / real MongoDB 6.0.30 | Passed: 7 tests |
| Upgraded migration, atomic-claim and count-sanitisation suites | Passed: 3 suites, 8 tests |
| Full unit suite and coverage gate | Passed: 86 suites, 2,381 tests; statements 79.75%, branches 71.34%, functions 76.25%, lines 81.5% |
| Focused retention repair integration | Passed: 24 tests, including 12 malformed-BSON cases and 4 concurrent-change guards |
| Full integration suite | 154/155 tests passed; 17/18 suites passed. One unchanged baseline failure is documented below |
| Dependency audit | CI policy passed: 0 critical; 7 distinct high findings remain in other dependencies (raw Yarn audit exit 14) |
| Syntax checks for active JavaScript entrypoints | Passed |
| BSON backup compatibility | Type round-trips and all recovery/archive integration suites passed |
| Frozen lockfile installation | Passed; exact Mongoose 6.13.13 / MongoDB driver 4.17.2 / BSON 1.1.6 verified |
| Production indexes, MongoDB version and deployment | Not checked/deployed; required before deployment |

The remaining integration failure is
`__tests__/integration/project-site-visibility.test.js:502`: its retention
report expects a hidden project but receives `[]`. The same failure was
reproduced on clean commit `8bb8fce` with Mongoose 5.13.23. It is an inherited
failure outside this migration; the full integration run is therefore **not
fully green**. All recovery, archive and preservation suites pass.

Mongoose 6 has limited support until **1 February 2027**. It is the first step
in the repository's **5 → 6 → 7** plan, not the long-term endpoint. Keeping the
major upgrades separate makes compatibility failures easier to isolate.

The inventory below explains the changes and the remaining 7.x checks. Its
line references are historical; re-run the searches before the next stage.

---

## The gate: real database behaviour, alongside unit tests

Unit mocks cannot establish query permissions, population, result shapes or
atomic claims. A real MongoDB integration gate now exists in
`__tests__/integration/mongoose-migration.test.js`,
`ingest-queue-concurrency.test.js` and `mongoose-count-sanitization.test.js`.
The baseline and upgrade checks above used an isolated local MongoDB 6.0.30,
not production. The migration gate covers:

- `iCanSee` on `Project`, `Sample`, `Run` and `NewsItem` — for an admin, a
  member of one group, a `FULL_RECORDS_ACCESS_USERS` user, and a user with no
  groups. This is the permission boundary, and it is a _query filter_, which is
  exactly what `strictQuery` changes.
- `Group.GroupsIAmIn` with and without soft-deleted groups.
- The document-populate hooks and path construction listed in section 2, because
  `strictPopulate` turns a typo into a thrown error at runtime rather than an
  empty field.
- One write of each shape: `updateOne`, `updateMany`, `deleteOne`,
  `findOneAndUpdate` with `{ new: true }`, and `save()` on a document with a
  `pre("validate")` hook (`Project`, `Run`).
- `lib/ingest-queue.js` `claimNextJob` against a real server, since the whole
  point of that function is an atomic `findOneAndUpdate` and the atomicity is a
  server property, not a mongoose one.
- `countDocuments()` with normal and injected filter values, proving that
  `sanitizeFilter` is applied on the upgraded version.

Run the full integration suite with an isolated test `MONGODB_URI` before
deployment; a passing unit suite is not a substitute. The new migration and
count-sanitisation tests refuse non-loopback or unexpected database targets.

---

## Compatibility inventory

### 1. Connection and query options — implemented for Mongoose 6

Mongoose 6 dropped the deprecation-shim options entirely ("No More Deprecation
Warning Options"). They are not ignored — the driver rejects the unknown keys,
so the process fails at connect time.

```
rg -n 'useNewUrlParser|useCreateIndex|useUnifiedTopology|useFindAndModify' server.js add_default_*.js lib models routes scripts __tests__/integration/support
```

| Call site                    | Option                     | Action                 |
| ---------------------------- | -------------------------- | ---------------------- |
| `server.js`                  | `useNewUrlParser: true`    | removed                |
| `server.js`                  | `useCreateIndex: true`     | removed; see section 7 |
| `server.js`                  | `useUnifiedTopology: true` | removed                |
| `add_default_groups.js`      | `useNewUrlParser: true`    | removed                |
| `add_default_options.js`     | `useNewUrlParser: true`    | removed                |

`serverSelectionTimeoutMS` at `server.js:367` is a driver option and stays.

`routes/projects.js` already stopped passing `useFindAndModify: false`.
Removed connection shims have also been checked in active maintenance scripts
and test entrypoints. Native driver connections use `maxPoolSize`, with the
explicit `mongodb@4.17.2` dependency replacing reliance on a transitive driver.

### 2. `execPopulate()` — eight call sites migrated with the version bump

In Mongoose 6 `doc.populate()` returns a promise directly and `execPopulate()`
no longer exists. Retaining an old call would throw
`TypeError: doc.populate(...).execPopulate is not a function` at runtime,
including inside document hooks.

```
rg -n 'execPopulate' models lib routes scripts
```

| Call site                     | Context                         |
| ----------------------------- | ------------------------------- |
| `models/Project.js:72`        | `pre("validate")` path building |
| `models/Project.js:166`       | `getRelativePath`               |
| `models/Read.js:62`           | post-save file populate         |
| `models/AdditionalFile.js:54` | post-save file populate         |
| `models/Run.js:115`           | `pre("validate")` path building |
| `models/Run.js:192`           | `getRelativePath`               |
| `models/Sample.js:121`        | `pre("validate")` path building |
| `models/Sample.js:225`        | `getRelativePath`               |

All eight call sites now await `doc.populate(...)` directly. **This is not
compatible with Mongoose 5.13:** there `doc.populate()` returns the document,
and awaiting it does not execute population. The removed `execPopulate()`
calls and the dependency upgrade must therefore ship and roll back together.
The earlier plan's claim that this rewrite could be deployed on 5 was wrong.

### 3. `strictQuery` changes twice

- Mongoose 5: `strictQuery` is `false`. An unknown path in a filter is sent to
  MongoDB as-is.
- Mongoose 6: defaults to the value of `strict`, i.e. `true`. An unknown path
  in a filter is **silently stripped**.
- Mongoose 7: back to `false`.

A filter path that is silently dropped does not narrow the query, so the result
set gets _wider_. In this codebase the filters that matter are the permission
filters — `iCanSee` and `GroupsIAmIn` — where a dropped clause means returning
records the user may not see. That failure is invisible: no error, no log, just
more rows.

Implemented: `mongoose.set('strictQuery', false)` is explicit in the server,
seed scripts, active maintenance entrypoints and integration connection helper.
Keep it explicit for the next upgrade. The real database gate checks that an
unknown filter path is retained and does not broaden the result set.

### 4. Driver 4 write-result shapes (Mongoose 6)

`updateOne`/`updateMany` return `matchedCount`/`modifiedCount` instead of
`n`/`nModified`; `deleteOne`/`deleteMany` return `{ acknowledged, deletedCount }`.

```
rg -n '\.(updateOne|updateMany|deleteOne|deleteMany)\(' lib routes models scripts
```

| Call site                                                               | Reads the result?                                  | Action               |
| ----------------------------------------------------------------------- | -------------------------------------------------- | -------------------- |
| `lib/ingest-queue.js:327`                                               | yes — `result.nModified \|\| result.modifiedCount` | already handles both |
| `routes/options.js:91`                                                  | yes — `result.deletedCount`                        | unchanged in both    |
| `lib/file-utils.js:250, 272, 276`                                       | no                                                 | none                 |
| `lib/ingest-queue.js:190, 228, 251`                                     | no                                                 | none                 |
| `routes/projects.js:224`, `routes/samples.js:313`, `routes/runs.js:388` | no                                                 | none                 |

The real database migration gate exercises these result shapes and the
`new: true` return value. Queue code accepts both legacy and current counts.
The archive integration assertion was updated from `.n` to `.matchedCount`.

### 5. Callbacks dropped in Mongoose 7

Mongoose 7 removed callback support from every model and query method; passing
one throws.

```
rg -n 'function ?\(err|\(err, ' server.js app.js lib models routes scripts
```

The original inventory found no callback-style Mongoose calls. Its hits were
Express error handlers and LDAP callbacks. Recheck active code before 7.x.

Every query is already `await`ed or `.then()`ed, including the nine `.exec()`
call sites (`routes/projects.js:74`, `routes/samples.js:34, 60, 100`,
`routes/runs.js:43, 67, 107`, `routes/search.js:62`).

### 6. Removed `Model.count()`, `Model.update()`, `Model.remove()`

```
rg -n '\.(count|update|remove)\(' lib models routes scripts
```

**No call sites.** The only hits are `crypto` hash `.update()` in
`lib/utils/md5.js:18` and the tus datastore's `remove()` in
`routes/uploads.js`, neither of which is mongoose. Nothing to do.

### 7. `autoCreate` and index builds (Mongoose 6)

`useCreateIndex` is gone (section 1). Review `autoCreate` (collection creation)
and `autoIndex` (declared index creation): startup database work can delay
readiness on a large production database.

**Predeployment check still outstanding:** compare production indexes with
all schema declarations, especially unique indexes and the ingest claim
indexes. No production index inventory or index changes were performed for
this development migration. If required indexes are missing, plan their
creation before deployment; do not disable automatic index creation without
first ensuring the required indexes exist.

### 8. `findOneAndUpdate` return document — **not** a change

This is on the usual list of Mongoose 7 gotchas and it does not belong there.
Neither the Mongoose 6 nor the Mongoose 7 migration guide changes which
document `findOneAndUpdate()`/`findByIdAndUpdate()` returns: it is still the
document _before_ the update unless `new: true` (or `returnDocument: "after"`)
is passed.

Checked anyway, because getting it wrong silently corrupts a response body:

| Call site                           | Uses the returned doc?                                     | `new: true`? |
| ----------------------------------- | ---------------------------------------------------------- | ------------ |
| `routes/accessions.js:42`           | yes                                                        | yes          |
| `routes/projects.js:128`            | yes (null check only)                                      | yes          |
| `lib/ingest-queue.js:106`           | yes                                                        | yes          |
| `lib/ingest-queue.js:153`           | yes                                                        | yes          |
| `lib/md5-verification.js` (9 sites) | no                                                         | n/a          |
| `lib/file-utils.js:368, 411, 424`   | no                                                         | n/a          |
| `models/User.js:15`                 | no — and the `login` static is dead code, nothing calls it | n/a          |

No action. Do not "fix" these by removing `new: true`.

### 9. `ObjectId` requires `new` (Mongoose 7)

```
rg -n 'Types\.ObjectId\(' lib models routes scripts __tests__
```

Production construction sites now exist in routes and maintenance scripts;
the current calls use `new`. `mongoose.Types.ObjectId.isValid()` is unaffected.
Re-run the search before the 7.x upgrade rather than relying on the older
inventory, which incorrectly said all construction was confined to tests.

### 10. `Schema.Types.Mixed`

`IngestJob.payload` holds the data an ingest needs to replay. Mixed paths also
exist for project registration and reconciliation metadata; the earlier
inventory's claim that there was only one is obsolete.

Mixed behaviour is not a 5→7 change, but it is the field most likely to be
blamed for one, so the two rules it has always had are worth writing down
before anyone goes looking:

- mongoose cannot detect an in-place mutation of a Mixed value. Anything that
  edits `job.payload.rawFiles` in place must call `job.markModified("payload")`
  before saving, or the write is a no-op. Queue/recovery code replaces stored
  payloads explicitly; preserve that distinction from an in-place edit.
- Nothing is cast or validated inside a Mixed value. Validate request payloads
  before storage, and do not pass unvalidated request objects into query filters.
  Comparing a trusted stored payload for an expected-state update is different
  from accepting query operators supplied by a caller.

### 11. Also inherited from the 6.x jump

Not blockers here, but they are the ones that bite in codebases like this one,
and each was checked:

- **`strictPopulate` (6)**: populating a path the schema does not know now
  throws. The inventory checks for a real schema path or a declared
  virtual — `samples`/`additionalFiles` (`models/Project.js:146, 153`),
  `additionalFiles`/`rawFiles` (`models/Run.js:167, 173`), `runs`/
  `additionalFiles` (`models/Sample.js:202, 209`). Keep the real integration
  coverage behind this check; mocked population alone cannot establish it.
- **Duplicate query execution (6)**: executing the same query object twice now
  throws. `Model.iCanSee(user)` returns a `Query` that callers chain onto
  (`routes/search.js:58`, `routes/runs.js:40`, `routes/projects.js:31`,
  `routes/news.js:53`); each awaits it once. Any future helper that returns a
  Query and hands it to two callers will now fail loudly instead of silently
  running twice.
- **`Model.exists()` returns a lean document instead of a boolean (6)**:
  existing file-collision, visibility and registration checks use truthiness.
  Preserve that behaviour rather than comparing the result with `true`.
- **Version requirements**: Mongoose 6 needs Node ≥ 12, Mongoose 7 needs
  Node ≥ 14.20.1. `.nvmrc` pins 24. Fine.

### 12. Retention updates must compare the exact stored BSON

Mongoose 6 casts a literal to the Date schema when a `$expr.$eq` comparison
places the date field first. That broke the retention repair's expected-state
check for malformed stored values. In `routes/projects.js`, the comparison
now puts the literal first: `{ $eq: [{ $literal: value }, "$preserveOnHpcUntil"] }`.
Equality is symmetric, and this order preserves the exact raw BSON comparison
instead of converting it before MongoDB sees it. Four concurrent-change
regressions cover the repair guard. All 24 focused retention tests pass,
including the 12 malformed-BSON repair cases, and the preservation suite also
passes in the final full integration run.

---

## Staged plan

### Stage 0 — establish the baseline — completed

The migration and atomic-claim suites passed all seven tests on Mongoose
5.13.23 against real MongoDB 6.0.30. The separate count-sanitisation probe
demonstrated the old bug before the version change. CI already has a separate
real MongoDB integration job; the new suites belong to that gate.

### Stage 1 — prepare compatibility changes — completed with Stage 2

Keep `strictQuery: false` explicit and remove obsolete query options. The
eight `execPopulate()` replacements and removed connection shims are bundled
with the Mongoose 6 upgrade: they must not be deployed independently on 5.
Production index inspection remains a separate predeployment requirement.

### Stage 2 — 5.13.23 → 6.13.13 — implemented in development

The dependency and compatibility changes are in place, including an explicit
native `mongodb@4.17.2` dependency. The focused real-database gate passes all
eight tests, and the full unit/coverage run passes. Full integration passes
154/155 tests; the one reproduced baseline failure and the audit's remaining
findings are recorded above.
The frozen lockfile install reproduced the exact dependency versions without
changing versions for existing unchanged dependency selectors.

`bson@1.1.6` is deliberately retained for the existing `new BSON()` recovery
backup format. Round-trips between BSON 1 and driver 4 have been checked for
ObjectId, Date, Long, Timestamp, Decimal128 and Binary. All recovery/archive
integration suites pass with the upgraded native driver.

Before production: account for the inherited integration failure, confirm the
audit result for the release, inspect production indexes, and check startup/readiness in the
deployment environment. Native driver 4 requires MongoDB server **3.6 or newer**;
the production server version has not yet been checked. Deploy
the code, manifest and lockfile together, then observe this major upgrade
before Stage 3. Do not waive audit findings to make the gate green.

### Stage 3 — 6.x → 7.x

The next planned major upgrade. `strictQuery` is explicit, and the original
inventory found no Mongoose callback or legacy `count`/`update`/`remove`
calls. Re-run those searches and the `ObjectId` check before changing versions,
then rerun the real-database and full test gates. Plan this step before the
6.x limited-support period ends on 1 February 2027.

### Stage 4 — 8.x

Out of scope. Revisit once 7.x has been in production for a release cycle.

---

## Rollback

Revert the migration code, dependency manifest and lockfile together. A
dependency-only rollback to Mongoose 5 leaves the migrated document-populate
calls broken. No document-format migration is intended by this version change.

Database indexes are server state and are not reverted with application code.
Record any deployment-time index changes and review them separately; do not
delete indexes automatically as part of an application rollback.
