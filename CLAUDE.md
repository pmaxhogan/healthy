# Healthy - notes for agents and contributors

A single-user Cloudflare Worker that syncs medical appointments to Google
Calendar and serves the same record read-only over MCP, plus an Android companion
app that uploads the owner's Health Connect data to it. Read `README.md` for the
architecture and `SECURITY.md` for the threat model.

## Monorepo

- `worker/` is the whole Cloudflare project (`src/` the Worker, `ui/` the Vue SPA,
  `shared/`, `migrations/`, `test/`, `scripts/`); the root `package.json` is an npm
  workspace whose scripts fan into it. Run npm commands from the root, or from
  `worker/` for a single vitest file.
- `android/` is a Gradle project (Kotlin, Compose; application id
  `dev.maxhogan.healthy.companion`). **Gradle is not part of `npm run check`**: it
  has its own CI job and its own release workflow. A change under `android/` still
  runs `npm run check`, which does not exercise it, so run `./gradlew
testDebugUnitTest lintDebug` from `android/` yourself before pushing (JDK 21 and
  Android SDK platform 37.2).
- Health Connect on the Worker side is `worker/src/ingest/**` (the one route above
  the owner gate, with its own device-token auth) and `worker/src/hc/**`. Read the
  header of `worker/src/ingest/route.ts` before touching either: it is a security
  boundary, and `worker/src/app.ts`'s registration order is what keeps it one.
- The phone and the Worker share one wire contract, as a file:
  `worker/test/fixtures/hc/phone-batches.json`. The Android unit test
  `PhoneBatchFixtureTest` writes it (and fails when the checked-in copy is stale;
  accept an intended change by running it with `HEALTHY_WRITE_FIXTURES=1`), and
  `worker/test/unit/hc/phone-contract.test.ts` runs every batch in it through the
  Worker's validator. A change to either side of the wire changes the file.
- Workers Builds is unaffected by the monorepo: root directory `/`, build
  `npm run build`, deploy `npm run deploy`. The root `build` script
  (`scripts/build.mjs`) is the deploy gate: Workers Builds sets `WORKERS_CI=1`,
  and then it runs the whole `npm run check` (which ends in the worker build), so
  a red check fails the build and nothing is deployed. Elsewhere it is a plain
  worker build. The pre-push hook and CI still run the same check, but a push
  that skips the hook can no longer deploy unchecked. The builder must be able
  to run the workerd integration suite; if it ever cannot, deploys stop (fail
  safe) until the cause is fixed or the change is reverted.

## Health Connect store: invariants

The phone is told a batch was accepted and moves its cursor past it, so the queued
body is the only copy of those records. These hold for `worker/src/hc/**`,
`worker/src/db/repos/hc-ingest-queue.ts` and the MCP tools over them:

- **Never delete a queued batch that was acknowledged.** One that cannot be applied
  is parked (`hc_ingest_queue.parked_at`), which keeps it, takes it out of the
  ordered queue and raises the `hc_parked` alert; the Phone page's Retry puts it
  back (along with any rollup or summary mark that was parked). Only an applied batch, or a device wipe, removes queue rows.
- **Sealed payload columns stay last** in every `hc_*` table (`payload_enc`,
  `body_enc`). SQLite spills a large value to overflow pages, so any column after
  it can only be read by walking it. New columns go before it.
- **A chunk may span several `hc_chunks` rows** (`part` 0, 1, ...). Any query over
  `hc_chunks` either goes through the store readers (`readChunks`, `read.ts`) or
  filters `part = 0`.
- **Every field a Health Connect tool emits is declared** in
  `worker/src/policy/hc-fields.ts` (`JOINED_FIELDS` or `OWN_FIELDS`) and in
  `worker/src/policy/tree.ts`; a unit test holds them to the tools' real output.
  A field nobody placed is a field an exposure rule cannot find.
- Applying a batch is replayable and bounded. The chunks of a page share one
  `db.batch` (a round trip to D1 costs far more than the statements in it), cut
  by statements and by sealed bytes, and the cursor moves only after the commit
  that holds its work; a commit D1 refuses falls back to one per chunk. A slice
  that dies is run again, and the runner counts an attempt before each slice
  (eight, then the head batch is parked as `apply_gave_up`). The queue row goes
  in the same transaction that records the batch applied.
  `worker/test/integration/hc/replay.test.ts` kills a run around every commit and
  compares the store with an uninterrupted one: a change to `apply.ts` keeps it
  green.
- **A record id comes back.** Health Connect gives a record rewritten under the
  same client record id the id it had, and the app's own ids for the platform's
  hourly totals (`agg:<Metric>:<hour>`) are deleted and upserted as an hour
  empties and fills. A tombstone in `hc_record_index` carries WHICH batch
  deleted the id, as its place in the order batches arrived (`deleted_seq`, the
  batch's `hc_ingest_queue.seq`, which a parked batch keeps when it is queued
  again), and only refuses an upsert from a batch that arrived no later: a
  lower number, or the same batch. `deleted_at` (that batch's `received_at`, in
  whole seconds) decides only for a tombstone written before the number was
  kept, where a tie in one second goes to the upsert. Never compare either with
  a record's `lastModified`.
- **A deletion makes the hours' platform totals stale, and the store says so.**
  Health Connect gives a deleted record's id and nothing else, so the phone
  cannot know which hours' `Agg.<Metric>` totals counted it. Applying a batch
  marks every hour the OLD copy of a record of a totalled type covered (deleted,
  moved, or replaced) in `hc_platform_stale`, in the same `db.batch` as the chunk
  write, stamped with the batch's `seq` -- except the hours whose total the
  batch carries itself, and never for `Agg.*` records. A total from a batch with
  a higher `seq` clears a mark (a scanned mark, with no `seq`, by arrival
  second). The ingest route's 200 tells the phone its marks; nothing else ever
  reaches it, and no route may be added for it. The list of totalled types is
  `PLATFORM_PAIRS` (`worker/src/policy/hc-fields.ts`), which must match the
  app's `AggMetric` (a unit test reads both). See
  `worker/src/hc/store/platform-stale.ts`.
- **A stored rollup holds every record whole, where it starts.** Dividing a
  record among the buckets it spans is done when an answer is made
  (`worker/src/mcp/hc/aggregate.ts`), from the `crossing` list a rollup carries.
  A change to what a rollup holds raises `ROLLUP_REVISION`
  (`worker/src/hc/store/read.ts`): that re-rolls every stored day, and the hour
  rollups under them, by the path a change of zone takes, with nothing to run
  by hand.
- **Nothing every tool call runs may read in proportion to what is stored.**
  `hc_chunks` and the rollup tables are `WITHOUT ROWID`, so walking their key
  walks the sealed payloads: a `GROUP BY` or a `!=` over one read tens of
  thousands of fat rows a call, and several calls at once had D1 refuse every
  statement in flight as overloaded (2026-12-08). Seek instead (`LIST_ORIGINS_SQL`,
  `STORE_BACKLOG_SQL` and `sessionRowsSql` in `worker/src/hc/store/read.ts`), and
  pin the plan and the rows read in `worker/test/integration/hc/plans.test.ts`.
  A new index can change the plan of a statement that never named one: that
  file is where it shows.
- Statements are nearly free in production (about a millisecond); round trips
  are not (about 20 ms a read, 65 to 80 ms a commit). `hc.slice` logs
  `roundTrips`, `executed` and `sqlMs`: measure there before optimising, and do
  not trust a local timing, where a round trip is in-process.

## Change registry: invariants

`item_registry`, `item_changes` and `item_tracking` (migration 0023,
`worker/src/db/repos/item-changes.ts`) are what `get_changes` and every item's
`firstSeenAt` / `lastChangedAt` read. They hold:

- **Written in the same batch as the source upsert.** `fhirCache.upsertMany`,
  `portalMessages.record`, `portalVisits.record` and the portal list pages'
  `portalPages.plan*` (through `portal-page-items.ts` `planItems`) read the
  registry in their existing read batch (no extra round trip) and put an
  item's registry and log rows in the same group of statements as its own
  upsert (`packGroups` never splits a group). A new source does the same;
  nothing writes the registry on its own.
- **Never purged with the cache.** Neither `purgeExpired` nor a disconnect
  touches them; only deleting the health system does (cascade). That is what
  keeps a resource that returns after an outage or a reconnect from being
  reported as new.
- **Detection time, not clinical time.** `item_changes.at` is when the sync
  found the change. Never filter or date a change by the item's own dates.
- **Only a whole successful pass ends a baseline**: the
  `fhirSyncState.record(ok)` batch for a FHIR type (never `upsertMany`, which
  the hourly calendar sync calls with a partial Encounter window), and not a
  pass cut short (`CUT_SHORT_WARNING_CODES`); for messages, a read that is
  complete or whose only gaps are standing (`readMayEndBaseline`); the record
  call for visits. For this owner a missed change is worse than a one-time
  flood: when in doubt, stay in baseline rather than end it early.
- **Every log and registry write is guarded** on the registry state its pass
  read, and runs in the item's group BEFORE the item's own write, so passes
  that read the registry before either committed log a change once. It does not
  catch a pass that fetched upstream early but read the registry late: that one
  can log a backwards change, corrected by the next pass. Never add an
  unguarded `INSERT INTO item_changes`.
- **`item_changes` is never pruned**, and message keys are content: a change to
  how they are derived re-keys messages and needs a migration plan, not a
  revision bump. The one documented exception is migration 0028, a one-off
  that removed `updated` rows a bug logged for documents that never changed (a
  re-signed attachment url), selected by vendor, type, kind and a closed time
  window.
- **Bump `CHANGE_DIGEST_REVISION`** (`worker/src/db/item-vocabulary.ts`)
  whenever a normalizer changes what it emits for a tracked type, or the portal
  visit parser changes what a `PortalVisit` holds (a visit's digest is the
  parsed visit itself); the next
  pass then re-takes every digest silently instead of reporting every item
  `updated`. `test/unit/fhir/change-facts.test.ts` fails, naming the constant,
  when a pinned fixture's output moves.
- **No PHI.** Keys are the source tables' blinds, `status` only a code that
  passes `statusCode`, the digest keyed. Nothing sealed lives there.
- A new tracked type is one line in `ITEM_TYPES` plus a resolver in
  `worker/src/mcp/changes.ts`; see "Adding a type" in the repo's header.

## Privacy: the one rule that is never negotiable

This repository is public and the application handles health information.
**Never commit personal data.** Not in code, not in comments, not in tests, not
in a commit message, not in a fixture.

That means none of:

- health-system, hospital, clinic, or practitioner names
- FHIR base URLs, organisation ids, or patient portal URLs
- email addresses, patient identifiers, or anything read from a real record
- the Cloudflare Access team domain or application AUD
- locations, timezones, Trello board or list ids
- device serials, wireless-debugging addresses, or the package names of the apps
  on anyone's phone

Cloudflare **binding** ids in `worker/wrangler.jsonc` - the D1 database id, the KV
namespace id, the account id - are allowed. They are not credentials.

Consequences for how code is written:

- No configuration value above has a default in source. If the code needs it, it
  reads it from a Worker secret or the D1 `settings` table.
- Test fixtures are synthetic (Epic's sandbox patients), never real.
- Cron comments do not translate schedules into local time - that would leak the
  timezone. Schedules are UTC and described as UTC.
- Logs carry an explicit field allowlist. Never a token, a bearer header, an
  email, clinical content, or a health system name.

## Develop and validate locally before pushing - always

**Every change is made working locally first. Nothing is pushed to find out
whether it works.** A push to `main` deploys to production through Workers
Builds, and a deploy-and-retry loop is slow, burns live resources, and for the
portal flows emails the owner a verification code and spends the portal's daily
sign-in attempts.

1. Run the stack locally: `npm run dev:worker` (the Worker on port 8787) and
   `npm run dev` (the admin UI, which proxies `/api`, `/auth` and `/oauth` to
   that Worker). Apply migrations with `npm run migrate:local`.
2. Exercise the change end to end there - the real flow, not only the unit
   tests - until it works completely.
3. For code that talks to a third party (Epic, a patient portal, Google,
   Trello), drive it from a local harness against the real service and save
   every page or response it receives under the gitignored `.local/` directory
   (for example `.local/portal-pages/01-login.html`, with status and final URL
   noted), so it can be inspected, diffed and turned into synthetic fixtures
   offline. Reuse persisted session state from `.local/` between runs instead
   of signing in again. Never copy those captures into tracked files.
4. Only then add synthetic-fixture tests, run `npm run check`, commit and push.

## Android: privacy rules

The app reads the owner's most personal data, so the Worker's privacy rule holds
for `android/` unchanged:

- No personal data in the app, its fixtures, its tests, or a commit. Test
  fixtures are synthetic; a record's origin is always a `com.example.*` package
  (for instance `com.example.wearable` or `com.example.phone`), never a real
  app's.
- **No analytics, crash reporting, advertising id or any third-party SDK that
  contacts a server.** The only host the app talks to is the Worker it was paired
  with. Do not add a dependency that phones home.
- A release build refuses cleartext traffic outright and takes only an `https`
  pairing address; only a debug build (application id suffix `.debug`) may reach
  the phone's own loopback over `http`, for the `adb reverse` development loop.
- The device token is never logged, displayed or put in a log string; it is stored
  only encrypted under the Android Keystore. Logs carry counts and stable error
  codes.
- The keystore and its passwords live in `.local/` or a password manager and in
  repository secrets, never in the tree. Captured payloads go under `.local/`.

## Never cap what is fetched or stored

Paginate every upstream read to the end and cache every page, however unlikely
a large result looks (more than 100 appointments in a month, medications,
conditions, allergies - it does not matter). No `MAX_*` ceiling on what is
fetched, parsed or stored, and no silent truncation anywhere. An MCP tool
returns everything the caller asked for, even if that is megabytes of JSON; a
`limit` is only ever applied when the caller passes one, and the response says
so. Honest and noisy beats quietly incomplete.

There is exactly one documented exception: the Health Connect MCP tools (heart-rate
series, records, aggregates and the rest) can match far more than an assistant
can read, so they apply a **soft byte budget**, `max_bytes`, default 25 KB. It cuts
at a row boundary, always sets `truncated: true` and returns a cursor to continue
from, and the caller can lift it by passing a larger `max_bytes`. It never
applies to what is fetched from the phone or stored: the upload, the store and
the rollups are uncapped in total. The upload route does bound a single request
(8 MiB compressed, 16 MiB decompressed, 25,000 records, a rate limit and queue
backpressure), but it refuses an oversize batch whole with 413 so the phone splits
it, and never truncates one. `data_quality` additionally stops at a window
boundary: it assesses a range half a year at a time and reads at most two
windows a call, because one request cannot read years of rollups, and when it
stops short it always says `truncated: true` with a cursor (nothing is dropped,
and `total` is then the findings so far). Do not copy this pattern to another
tool without recording it here.

## Naming: "health system", not "provider"

In a medical app "provider" naturally means a clinician (doctor, nurse, NP).
Do not use it for a connected organisation. Call that a **health system**
(`healthSystem`, `health_system_id`, ...) in new code, docs and UI text; a
clinician is a **practitioner**. The codebase was migrated in migration 0010; the
only `provider`s left are the OAuth sense (`@cloudflare/workers-oauth-provider`),
FHIR's `serviceProvider`, the frozen `providers.*` AAD strings, and a patient
portal's own JSON field names for the clinician.

## Where secrets live

- **Worker secrets** (`wrangler secret put`): the full list is in the README's
  setup table. `npm run set-password` rotates `PASSWORD_HASH`;
  `npm run gen-data-key -- --put` mints `DATA_KEY`.
- **Local development**: `worker/.dev.vars` - gitignored, never committed.
- **D1**: per-organisation FHIR client secrets, encrypted with `DATA_KEY` before
  they are written. One per health system, rotated independently, so they are not
  Worker secrets.
- **`.local/`**: gitignored scratch space for planning docs and anything that may
  mention personal specifics. Nothing personal from `.local/` may be copied into
  a tracked file.

## Before you finish

```sh
npm run check   # ascii, lint, typecheck, knip, test, build -- the whole gate
npm run fix     # eslint --fix + prettier --write
```

`npm run check` is what CI runs and what the pre-push hook runs. It is the only
definition of "done".

Also worth knowing:

- Tracked text is ASCII: `scripts/check-ascii.mjs` (first step of `npm run check`) fails on
  em and en dashes, smart quotes, arrows and ellipses. Runtime text that needs a real glyph
  is a `\uXXXX` escape in `worker/src` and `worker/shared`; its allowlist covers only the
  SPA, its tests, generated data and vendored jq.
- The pre-commit hook runs eslint and Prettier on staged files, the unit suite,
  and `gitleaks git --pre-commit --staged`. gitleaks must be on PATH.
- Integration tests run in real workerd against real D1 and Durable Objects,
  driven from `worker/wrangler.jsonc`, so schema and config changes are exercised.
- `worker/worker-configuration.d.ts` is generated by `wrangler types` at the head of
  `npm run typecheck` and is gitignored. Do not hand-edit or commit it.
- No eslint rule is disabled without a comment saying why. Keep it that way.
- `worker/src/**` must not import `worker/ui/**`, and `worker/ui/**` must not
  import `worker/src/**`; shared code goes in `worker/shared/`. eslint enforces this.
- `agents`, `@modelcontextprotocol/sdk` and `@modelcontextprotocol/server` are
  pinned to exact versions on purpose - their APIs churn between releases, and the
  three move together: the SDK and server pins must equal what `agents` names in
  its `peerDependencies`. Check the pinned version's own types before writing
  against them. `.github/dependabot.yml` tells Dependabot to
  ignore their minor and patch bumps, and never to propose `jq-wasm` at all; keep
  it that way.
- `jq-wasm` is pinned exactly too: `worker/src/mcp/jq/vendor/` (the fuel-metered
  jq wasm plus its glue) is generated from it by `node worker/scripts/build-jq-wasm.mjs`
  and checked in. After bumping it, re-run that script; a unit test fails until
  you do.
- The brands data pipeline (`worker/scripts/slim-brands.mjs`, `worker/scripts/lib/**`,
  `worker/data/**`, `.github/workflows/brands.yml`) is owned separately and has a
  temporary lint carve-out at the bottom of `worker/eslint.config.js`.

## Browser automation in this repository

For this project the owner's instruction is that browser automation uses the
`mcp__claude-in-chrome__*` tools, driving the owner's real Chrome so existing
logins (Cloudflare, Google, the Epic developer portal) work. This deliberately
overrides the owner's global "use /browse, never claude-in-chrome" rule, for
this repository only. Patient-portal logins are never automated; only the owner
types those.

<!-- stack:begin (managed by the stack plugin; edit via /stack:remember or by hand, keep the markers) -->

## Stack

- mode: deps.dependabot-mechanism=native
- mode: test.coverage-ratchet=compare-job
- exception: deps.dependabot-mechanism - dependabot-automerge.yml (file name differs from the template) is hand-written: it holds agents, @modelcontextprotocol/sdk, @modelcontextprotocol/server and jq-wasm for a human even on security PRs, which the template would auto-merge. Reason: a grouped bump of one pinned package alone broke npm ci (PR #6). (2026-12-01)
- exception: deps.dependabot-policy - dependabot.yml is hand-written and unstamped: ignore entries for agents, the MCP packages, jq-wasm and typescript 7.0.x, a gradle ecosystem, chore(deps) conventional prefixes, no timezone key; cooldown 14/3/0 added by hand. Reason: the template adds a security group that would bundle pinned packages and a timezone that the public-repo privacy rule forbids. (2026-12-01)
- exception: repo.no-protection - Classic branch protection on main (required checks check, gitleaks, codeql, dependency-review, android; enforce_admins off so the owner can push directly) plus a code-scanning ruleset. Reason: they are what make native auto-merge wait for CI. (2026-12-01)
- exception: lint.eslint-prettier - The strict ESLint flat config (unicorn, sonarjs, security, vue) lives in worker/eslint.config.js; the root eslint.config.mjs only lints scripts/. Reason: the workspace layout, and ESLint uses the nearest config file. (2026-12-01)
- exception: test.vitest - vitest is a devDependency of the worker workspace, not the root package.json, so the root-only audit check misses it. Reason: the workspace layout. (2026-12-01)

<!-- stack:end -->
