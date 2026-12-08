# The MCP server

Healthy exposes the aggregated record over the Model Context Protocol,
Streamable HTTP, at `/mcp`. It is OAuth-protected, every tool but one is
read-only (`readOnlyHint`), and every call passes through one server-side
filter before anything is serialised - see [SECURITY.md](../SECURITY.md) for
why that design exists. The two tools that act are `sync_health_systems`,
which asks the server to sync sooner than its schedule (described under
[Asking for a sync](#asking-for-a-sync-sync_health_systems)), and
`refresh_messages`, which re-reads one health system's portal messages now
([Refreshing messages](#refreshing-messages-refresh_messages)). This page covers connecting a client, the consent flow,
the exposure policy's exact syntax, the audit log, and revoking access.

## Tools

The server registers (in `worker/src/mcp/tools/index.ts`): `get_health_summary`,
`list_health_systems`, `get_sync_status`, `sync_health_systems`, `get_patient_profile`,
`get_appointments`, `get_encounters`, `get_conditions`, `get_medications`,
`get_medication_fills`, `get_allergies`, `get_immunizations`,
`get_lab_results`, `get_vitals`, `get_social_history`, `get_procedures`,
`get_diagnostic_reports`, `get_documents`, `get_document_text`,
`get_messages`, `get_message_thread`, `get_message_attachment`, `refresh_messages`, `get_care_team`, `get_care_plans`, `get_goals`, `get_devices`,
`get_coverage`, `get_service_requests`, `get_referrals`, `get_portal_orders`,
`get_portal_documents`, `get_portal_document_content`, and `get_changes` (what is new or
changed since a time; see [What changed](#what-changed-get_changes)). Most accept an optional
`healthSystems[]` filter and an optional `raw` flag that additionally returns
the underlying FHIR resource (filtered by the same policy as the normalised
one). Eleven more read a paired phone's Health Connect data - `hc_coverage`,
`hc_sync_status`, `hc_records`, `hc_aggregate`, `hr_series`, `hr_events`,
`sleep_sessions`, `exercise_sessions`, `blood_pressure`, `daily_summary`,
`data_quality` - and are described under
[Health Connect](#health-connect-the-paired-phone) below. One more,
`google_health_daily`, reads the wearable metrics Health Connect never
receives (SpO2, VO2 max and the rest) from Google Health; see
[Google Health](#google-health-the-wearables-own-metrics-google_health_daily).
The admin UI's MCP page (`/connectors`) lists the live catalogue.

Every answer is the same envelope:
`{ items, total, matched, coverage, warnings, truncated, generatedAt }` (plus `raw` when
asked for). `total` is how many items the exposure policy let through;
`matched` is the output count - how many values `jq` emitted (below), before
`limit`; without `jq`, the number of items `limit` applies to (`total`, or
`groups` after `get_conditions`' `collapse`). `truncated` is true only when a
caller-supplied `limit` cut something - or, on the Health Connect tools alone,
when their soft byte budget did, in which case a `cursor` says where to
continue.

A call that fails answers `isError` with `{ error, message }`: `error` is a
stable code and `message` a fixed sentence, never text from a health system or
from the record. `internal_error` means the failure was unexpected, and it adds
`detail`: its kind, from a closed list in `worker/src/mcp/failure.ts`. The
kinds that begin `d1_overloaded`, with `d1_reset`, `d1_unreachable` and
`network_lost`, say the database could not take the request at that moment and
not that anything is wrong with it. A reading tool that meets one is run once
more by the server, about a second later, before it answers (`get_document_text`
and `get_portal_document_content` excepted: their first read fetches a document), so a client sees
one of these only when that second attempt was refused as well; calling again,
with fewer tools at once, is then the thing to do. Any other kind is a fault
worth reporting. Tools may be called several at a time on one session.

### Filtering server-side with `jq`

Every tool, `get_document_text` included, takes an optional `jq` argument: a
real jq program (jq 1.8.2) run on the server before the answer is returned,
so a model can ask for exactly the slice it needs instead of reading a whole
history. For example, on `get_lab_results`:

```json
{ "jq": ".[] | select(.effective >= \"2026-01-01\") | {code, value, effective}" }
```

- **Order.** Exposure policy, then the tool's own post-policy step (only
  `get_conditions`' `status` filter and `collapse`), then `jq`, then `limit`.
  jq only ever sees what
  the policy released: a denied field is simply absent (`.[].deniedField` is
  `null`), and a denied resource type or health system is not in the input.
- **Input.** The `items` array. With `raw: true` each item also carries its
  policy-filtered FHIR resource under `raw` (`.raw.resource`), and the
  separate `raw` array is not returned, since a program that filters or
  reshapes `items` would leave it misaligned.
- **Output.** The filter runs on the items array; every value it emits becomes
  one element of `items`, even a single one. A stream such as
  `.[] | select(...) | {...}` therefore puts one match per `items` element -
  the usual thing to want. Wrapping it in `[...]` instead (`[.[] | select(...)]`)
  produces one output, itself an array, so `items` ends up with that one array
  as its single element (`[[...]]`), not the flat list; use the unwrapped form.
  `limit` always applies to the `items` array, however many outputs `jq`
  produced.
- **Dates.** Every date the tools return is an ISO-8601 string, so plain
  string comparison (`>=`, `<`) orders them correctly.
- **Honesty.** A compile or runtime error is a tool error, `jq_error`, whose
  `detail` is jq's own message - never an empty result. When a non-empty input
  produces no outputs, or only `null` ones, the answer carries the warning
  `jq_result_empty`, so the model re-checks its filter before concluding the
  data is not there.
- **Cost bounds** (on the program, never on the data): the program may be at
  most 4096 characters; it runs with a step budget (`jq_budget_exceeded` when
  it runs out - in practice only a filter that never terminates, like
  `[repeat(1)]`) and a 64 MiB memory ceiling (`jq_out_of_memory`); nothing is
  ever truncated. See [SECURITY.md](../SECURITY.md#jq-cost-bounds).
- **Large answers.** jq's parsed form of JSON is six to ten times its text, so
  64 MiB holds roughly 6 MB of items at once, and a few hundred exercise
  sessions with GPS routes are several times that. A program that starts with
  `.[] |` - the form above - does not need the array: it is run over the items
  a piece at a time (about 2 MiB of JSON each, never splitting an item) and its
  outputs are concatenated, so it has no such limit and
  `.[] | [.start, .end]` over any number of records of any size returns one
  element per record. The program is not rewritten (each piece is itself an
  array and the caller's text runs on it as written), and the answer is the one
  a single run would give: the same outputs in the same order, the same
  `matched`, `limit`, byte budget and `jq_result_empty`, and on an error the
  same message about the same item with nothing returned. The step budget is
  one for the call, not one per piece (100 million units plus 100 per byte of
  items, of which parsing uses about 8; measured in Node, 290 MB of
  route-bearing items in 150 pieces took 7.5 s with jq's memory flat at
  19 MiB). A program is run this way only when
  everything after that first pipe stays inside its own item, which is decided
  conservatively from its text: the names `input`, `halt`, `debug` and `stderr`
  anywhere after the pipe (they read the input stream, stop the whole run, or
  write to the stream an error is read from) send it the other way, as does
  anything that does not start `.[] |`.
  A program that needs the whole array - `length`, `sort_by(...)`,
  `group_by(...)`, `map(...)`, `[.[] | ...]`, `first(.[] | ...)`,
  `.[] as $x | ...` - is run once over all of it, exactly as before, and has to
  fit: past the ceiling it fails `jq_out_of_memory`, whose `detail` says to
  project with `.[] | ...` and count or sort the small result, to narrow the
  call, or (on `hc_records`) to leave the large field out with `fields`. A
  single item too large for jq on its own fails the same way and says so.
- **Examples, per tool.** Each tool's `jq` argument description carries one
  shared sentence and then one to three examples written against that tool's
  own item fields (`worker/src/mcp/jq-examples.ts`). A unit test
  (`worker/test/unit/mcp/jq-examples.test.ts`) runs every one of them through the
  real tool and the real jq engine over a synthetic record and fails if any
  stops compiling or stops matching anything.

**Engine.** jq-wasm (jq 1.8.2 built with Emscripten), vendored under
`worker/src/mcp/jq/vendor/` by `worker/scripts/build-jq-wasm.mjs`, which adds fuel
metering and the memory ceiling with Binaryen. It was chosen over a jaq
(Rust) wasm build - no wasm32 toolchain on the build machine, and a
not-quite-jq dialect - and over pure-JavaScript interpreters, which cannot be
interrupted once a synchronous loop starts. Measured in Node 26 on synthetic
lab items: 1.04 MB wasm (361 KB gzipped); a fresh instance per call costs
~0.5-1 ms; a call takes ~1 ms on 4 KB of input, ~8 ms on 470 KB and
~40-60 ms on 2.3 MB; metering adds ~10-15%.

### Date windows: `from` and `to`

The tools that take a window compare it against one date field of each item
(`worker/src/mcp/collect.ts`, `bound` and `inWindow`):

- **Both ends are inclusive.** An item dated exactly `from` or exactly `to` is
  kept.
- **A date without a time is a whole UTC period.** `from: "2026-01-31"` starts
  at `2026-01-31T00:00:00.000Z`; `to: "2026-01-31"` runs through
  `2026-01-31T23:59:59.999Z`, so the whole last day is included. `2026-01`
  and `2026` work the same way for a month and a year (`to: "2026-01"` is the
  end of January).
- **An instant without an offset is UTC.** `2026-01-31T09:00` means 09:00Z.
  The server does not know the owner's timezone and never assumes one; to mean
  a local day, pass instants with their offset
  (`from: "2026-01-31T00:00:00+HH:MM"`).
- **Only ISO-8601 is accepted** (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`, or a
  date-time with optional seconds, fraction and `Z`/`+/-HH:MM`). Anything else is
  a schema error, never a guess.
- **Items are compared as instants.** An item's own date is parsed as written;
  a date-only item date (`2025-10-01`) is midnight UTC of that day.
- **Missing dates.** An item without the tool's field falls back to its
  `lastUpdated` (when the health system last changed it); an item with no
  usable date at all is left out of any windowed call, and kept when there is
  no window.

| Tool                                                  | Windows on                                 |
| ----------------------------------------------------- | ------------------------------------------ |
| `get_appointments`                                    | `start` (default `from` is now, see below) |
| `get_encounters`                                      | `start`                                    |
| `get_conditions`                                      | `recorded`, else `onset`                   |
| `get_medications`                                     | `authoredOn`                               |
| `get_medication_fills`                                | `whenHandedOver`                           |
| `get_immunizations`                                   | `occurrence`                               |
| `get_lab_results`, `get_vitals`, `get_social_history` | `effective`, else `issued`                 |
| `get_procedures`                                      | `performed`                                |
| `get_diagnostic_reports`                              | `effective`, else `issued`                 |
| `get_documents`                                       | `date`                                     |
| `get_care_plans`                                      | `period.start`                             |
| `get_goals`                                           | `startDate`                                |
| `get_service_requests`                                | `occurrence`, else `authoredOn`            |
| `get_messages`                                        | `sent`                                     |
| `get_referrals`                                       | `createdOn`, else `validFrom`              |
| `get_portal_orders`                                   | `orderedAt`                                |
| `get_portal_documents`                                | `date`                                     |

The other tools take no window (a `from` passed to them is a schema error).
`get_health_summary` in particular is always "nearest to now".

### Asking for a sync: `sync_health_systems`

The one tool that does something rather than reads. It asks the sync engine
for a run now and answers at once; the run happens afterwards, in the
background, and its result shows up in `get_sync_status` and in every other
tool's `coverage`. It is not annotated read-only, so a client asks the person
before running it.

An assistant rarely needs it. Everything is already synced on a schedule
(see [operations.md](operations.md#cron-cadence)), and `coverage` says how
fresh each part is. It is for "refresh my record" and for a `coverage` entry
that is `stale` or `failed`. It is not for calling before a read as a matter
of course, and the limits below are there because a model will do exactly
that if nothing stops it.

Arguments (anything else is refused):

| Argument        | Meaning                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------ |
| `kind`          | Required, no default. `ordinary`, `full` or `portal` (below).                                          |
| `healthSystems` | Ids, or case-insensitive pieces of display names. Give this **or** `all: true`.                        |
| `all`           | `true` means every health system. There is no default: a call with neither, or with both, is refused.  |
| `dryRun`        | `true` starts nothing and reports, per health system, what would happen and when a refusal would lift. |
| `jq`            | As on every tool, over the result rows.                                                                |

The three kinds:

- **`ordinary`** is the hourly sync, narrowed to the health systems named: the
  appointment search against the health system's API, the calendar, and a read
  of the patient portal's visits and secure messages where its session is
  already signed in.
- **`full`** re-reads every resource type (conditions, medications, results,
  documents and the rest) into the cache the other tools answer from. It is the
  expensive one and has to be asked for by name.
- **`portal`** is the patient-portal pass alone: upcoming visits and secure
  messages, nothing from the API.

**None of them signs in to a portal.** A sign-in can email you a verification
code and spends the portal's daily allowance, so it is never started from
here. A portal that is not signed in is `skipped`; one whose session has
quietly expired is read as far as "expired" and left for the hourly sync or
for you.

The answer is the usual envelope with one row per health system:

```json
{
  "kind": "sync_request",
  "healthSystem": "Example Health",
  "healthSystemId": "...",
  "sync": "full",
  "outcome": "refused",
  "code": "cooldown",
  "nextAllowedAt": "2026-01-31T16:00:00.000Z",
  "lastCompletedAt": "2026-01-31T10:23:41.000Z",
  "lastRequestedAt": "2026-01-31T12:00:00.000Z",
  "requestsToday": 1,
  "dailyLimit": 3,
  "cooldownSeconds": 14400
}
```

`lastCompletedAt` is when a sync of that kind last finished, whoever started
it; `lastRequestedAt` and `requestsToday` are about requests made over MCP.

| `outcome`         | `code`                                                                                          | Meaning                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `started`         | `started`                                                                                       | Queued. `nextAllowedAt` is when the same request may be made again.                         |
| `would_start`     | `dry_run`                                                                                       | A dry run found nothing in the way.                                                         |
| `already_running` | `run_in_flight`, `full_refresh_in_flight`, `portal_sign_in_in_flight`                           | A run that covers it is in flight. Nothing was queued behind it, and no cooldown was spent. |
| `refused`         | `cooldown`, `daily_limit`, `recently_synced`, `backed_off`                                      | A limit said no. `nextAllowedAt` says when to ask again. A refused request is not queued.   |
| `skipped`         | `disabled`, `not_connected`, `needs_reauth`                                                     | There is no API connection this tool can sync. Only you can fix it, from the admin UI.      |
| `skipped`         | `portal_not_configured`, `portal_no_credentials`, `portal_needs_reauth`, `portal_not_signed_in` | There is no signed-in portal to read. Only you can sign it in.                              |
| `failed`          | `start_failed`                                                                                  | Allowed, but the run could not be queued. The cooldown was spent all the same.              |

A target that matches nothing answers no rows and the warning
`no_health_system_matched`. A dry run adds `dry_run_nothing_was_started`, and
anything that started adds `sync_runs_in_background_read_get_sync_status_later`.
A call that says neither `healthSystems` nor `all: true`, or both, is the tool
error `invalid_target`.

The limits, per health system and per kind, checked in this order:

| Check                 | `ordinary`       | `full`            | `portal`          |
| --------------------- | ---------------- | ----------------- | ----------------- |
| Finished recently     | within 5 minutes | within 30 minutes | within 10 minutes |
| Cooldown between asks | 15 minutes       | 4 hours           | 30 minutes        |
| Asks in one UTC day   | 12               | 3                 | 8                 |

Before those: a rate-limit backoff (`backed_off`: a health system asked this
server to slow down, and only the admin UI's buttons override that) and a run
in flight. The cooldown is a row in D1, so it holds across clients and
sessions. To switch the tool off altogether, add a `tool` rule for
`sync_health_systems` on the MCP page.

### Refreshing messages: `refresh_messages`

The second tool that acts, for the conversation the scheduled sync is too
slow for: "I just sent my doctor a message, look at it", "did they reply?".
It re-reads one health system's patient-portal Message Center (every folder,
and any new attachments) and **waits**: it answers once the messages are
stored, a few seconds later, so the next `get_messages`, `get_message_thread`
or `get_message_attachment` sees the inbox as it is now. It reads nothing
else: no visits, no calendar, nothing from the API.

| Argument       | Meaning                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `healthSystem` | Required. One id, or a case-insensitive piece of a display name that matches exactly one health system. |
| `jq`           | As on every tool, over the one result row.                                                              |

A name that matches none or several is the tool error `invalid_health_system`,
and nothing is read. Like `sync_health_systems` it **never signs in** to a
portal.

The answer is one row:

```json
{
  "kind": "message_refresh",
  "healthSystem": "Example Health",
  "healthSystemId": "...",
  "outcome": "refreshed",
  "code": "refreshed",
  "changed": 1,
  "threads": 12,
  "messages": 40,
  "complete": true,
  "refreshesLeft": 4,
  "nextAllowedAt": null,
  "capacity": 5,
  "refillSeconds": 120
}
```

| `outcome`   | `code`                                                                                          | Meaning                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `refreshed` | `refreshed`                                                                                     | Read and stored. `changed` is how many messages were new or changed.                    |
| `refused`   | `rate_limited`                                                                                  | The bucket is empty. `nextAllowedAt` says when the next refresh may be asked for.       |
| `skipped`   | `portal_not_configured`, `portal_no_credentials`, `portal_needs_reauth`, `portal_not_signed_in` | There is no signed-in portal to read. Only you can sign it in. No refresh was spent.    |
| `busy`      | `portal_signin_busy`                                                                            | A sign-in or another refresh holds the portal. No refresh was spent; ask again shortly. |
| `failed`    | `portal_session_expired`, or the portal's own code                                              | The session had expired or the read failed. What was stored before is left as it was.   |

A `refreshed` answer adds the warning
`messages_refreshed_read_get_messages_now`.

**The limit is a token bucket, per health system**, built for a back and
forth rather than for a sync: five refreshes may be asked for at once, and
one is earned back every two minutes (continuously, so a minute banks half).
`refreshesLeft` says how many are available now. The bucket is a row in D1
(`mcp_message_refreshes`), so it holds across clients and sessions. The admin
UI's **Refresh messages** button on a portal card does the same read without
spending the bucket. To switch the tool off, add a `tool` rule for
`refresh_messages` on the MCP page.

### What changed: `get_changes`

`get_changes` answers "what is new or changed in my chart since T" for an
assistant that keeps no state between runs. It reads a change log the sync
writes as it stores the record (`item_changes`, migration 0023), never the
record's own dates.

**Arguments.** Exactly one of `since` (an ISO instant; a bare date starts at
that UTC day's first instant) or `cursor` (the `cursor` a previous answer
returned). Optional `types` (a FHIR resource type such as `Condition` or
`Observation`, or `portal_message`, `portal_visit`, `portal_referral`,
`portal_order`, `portal_document`), `kinds`, `healthSystems`, `detail`
(`problems`, the default, or `all`), `jq` and `limit`. `since` is inclusive; `cursor` is
exclusive.

**One item per change**, oldest first:

| Field                            | Meaning                                                                                                                                                                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `changeId`                       | Stable id of the change (`chg_<n>`). Use it to drop changes already seen.                                                                                                                                                                                                 |
| `type`                           | The item type: a FHIR resource type, `portal_message`, `portal_visit`, `portal_referral`, `portal_order` or `portal_document`.                                                                                                                                            |
| `resourceType`                   | What the item is served (and judged by the policy) as: the FHIR type, `Communication` for a message, `Encounter` for a visit, `ServiceRequest` for a referral or order, `DocumentReference` for a document.                                                               |
| `id`                             | The item's id exactly as `tool` takes it: the FHIR id, a message's `messageId` (with `threadId`), an appointment's `encounterId` or `csn`, a portal page item's `id`.                                                                                                     |
| `healthSystem`, `healthSystemId` | Whose record it is.                                                                                                                                                                                                                                                       |
| `label`                          | A short label read from the item: its code text, a message's subject, a visit's type, a referral's specialty, an order's name, a document's title. Null when the item's own rules hide those fields.                                                                      |
| `kind`                           | See below.                                                                                                                                                                                                                                                                |
| `status`, `previousStatus`       | For a status change, the code after and before (a FHIR status, `clinicalStatus` for a condition or allergy, a visit's or referral's status, `read`/`unread` for a message or a portal document, `upcoming` for an order). Null when the item's own rules hide its status. |
| `at`                             | When the sync DETECTED the change. Never a clinical date.                                                                                                                                                                                                                 |
| `firstSeenAt`, `lastChangedAt`   | The item's stamps (below).                                                                                                                                                                                                                                                |
| `tool`                           | The tool that returns the item in full.                                                                                                                                                                                                                                   |
| `found`                          | False when the item has since left the cache: the change is still reported, with nothing read from the item.                                                                                                                                                              |

**Kinds.**

- `new`: an item the sync had never seen. `new_thread` for a message in a
  conversation it had never seen (one change per conversation, named by its
  earliest message), `new_message` for a new message in a known conversation.
- `status_changed`: the item's status code moved. Takes precedence over
  `updated` in the same pass.
- `updated`: the content moved. Measured as a keyed digest of the NORMALIZED
  item (what a tool serves) without `lastUpdated` and with no reference names,
  so an organisation rewriting `meta.lastUpdated`, or a practitioner being
  cached, is not a change. Two more things an organisation mints afresh on
  every read are left out as well: the query string of an absolute attachment
  link (a re-signed link to the same file), and `issued` on an Observation
  that has no effective time (an answer generated at the moment of the
  search). A message never has `updated`: its identity is its content, so a
  changed message is a new one.
- `now_unread`: a message or a portal document that was read is unread again.
  One read in the portal (unread to read) is not reported.
- `no_longer_listed` / `reappeared`: a portal message, a future visit, a
  referral, an upcoming order or a portal document the portal stopped listing,
  or listed again (a portal page item only once two complete reads agree; see
  the portal pages section). A future visit is no longer listed only after two
  reads in a row that could see it left it out: any read for the portal's own
  organisation's visit, and only a read right after a sign-in for a linked
  organisation's one (a portal lists those on some sessions only), so it
  arrives one pass late, or one to two days for a linked visit (see
  `absencePending` under get_appointments). FHIR removals
  are not detected (a resource that disappears upstream simply expires from
  the cache).
- A portal page item's `updated` is a keyed digest of the parsed item without
  what is not a change to it: the portal's per-session tokens (a document's
  fetch handles), a referral's list bookkeeping, `detailed` flag and the
  portal-wide `authorizationVisible`, a document's read flag (that is its
  status), its offer (extension, download-only, preview-only) and `external`.
  A field one read leaves blank keeps its stored value.

**The answer** carries the usual `coverage`, `warnings`, `total`, `truncated`
and `generatedAt`, plus:

- `cursor`: pass it next time to get every later change exactly once. It
  names the last change returned when `limit` cut the answer, otherwise the
  newest change in the log when it was read, even one this call's filters
  left out, so a filtered walk does not stall. `limit` is applied before `jq`
  so the cursor always names a change the caller was handed. It also carries
  where the next window starts: the time of this answer when it was complete,
  this answer's own window start when `limit` cut it.
- `coverageSummary`: how many (health system, type) pairs are in each
  coverage status (`{"ok": 90, "partial": 4, "unsupported": 4, "failed": 1,
"not_applicable": 1}`; a status nothing is in is left out).
- `coverage` and `trackingSince` depend on the argument **`detail`**:
  - `"problems"` (the default) keeps a record of five health systems and
    twenty types to a few hundred bytes when nothing changed. `coverage`
    lists only the pairs that need attention (every status but `ok`,
    `unsupported` and `not_applicable`); `trackingSince` is
    `{ "default": <instant>, "exceptions": [...] }`: the instant most pairs
    began tracking (the earliest on a tie), then one
    `{healthSystemId, type, trackingSince}` for each pair that began at another
    instant, or has been read but is still in baseline (`trackingSince: null`:
    its changes are not being reported yet). A pair the organisation does not
    offer, or that was never read, is in neither. Nothing before a pair's
    tracking is reported.
  - `"all"` returns the full `coverage` list (as every other tool does) and
    `trackingSince` as one `{healthSystemId, type, trackingSince}` row per pair
    that has begun tracking, as it was before `detail` existed.
- Two warnings in `warnings` say that an empty answer proves nothing:
  - `changes_window_before_tracking:<healthSystemId>:<type>`: the window
    (`since`, or the window start the cursor carries) begins before that
    pair's tracking did, or the pair has been read and is still in baseline.
    Changes before tracking are never reported.
  - `changes_window_gap:<healthSystemId>:<type>`: the pair could not be
    checked recently: its last pass failed (or the portal needs signing in
    again), or it has no successful pass, or its last successful pass is older
    than now minus the source's stale threshold (13 hours for FHIR, 6 hours
    for portal messages, visits and list pages: the thresholds coverage turns
    `stale` at). A list page the portal does not offer is never read, not a gap.
    The window start is not part of the rule, because a change is logged when
    the sync detects it: a window shorter than the sync cadence (30 minutes
    against the four-hourly refresh) raises nothing on a healthy record, and
    for a window longer than the threshold the rule is the same as "older than
    the window start or stale".
  - When two or more pairs of one health system carry the same code and every
    pair of that health system the call covers carries it, one
    `<code>:<healthSystemId>:*` stands for all of them (`*` is every type this
    call covers for that health system, so a call with `types` set collapses
    over those).
- For each portal page the call covers (`portal_referral`, `portal_order`,
  `portal_document`), every gap of that page's last read is one warning,
  `portal_page_gap:<healthSystemId>:<page>:<part>:<reason>:<count>`, exactly
  as the page's own tool gives it, whatever its coverage status: a page whose
  coverage is `ok` can still have a result whose scans cannot be known.
  `unread_not_opened` (an unread test result is never opened, so its scans
  are unknown until the owner reads it), `backfill_pending` and
  `absence_unconfirmed` are expected and clear on their own; `details_stuck`
  and `unparsed_standing` are standing problems that no longer hold change
  tracking back; any other reason means that read missed something. A caller
  that only wants problems can drop the expected three. A healthy record with
  no gap carries none.
- `changes_without_tool:<type>:<n>` counts, per item type, changes left out
  because no tool serves their item (Specimen, and an Observation outside the
  lab, vital-sign and social-history categories).

A synthetic answer with no change on a healthy record (334 bytes as sent):

```json
{
  "items": [],
  "total": 0,
  "matched": 0,
  "cursor": "c1.0.1780272000",
  "trackingSince": { "default": "2026-05-02T00:00:00.000Z", "exceptions": [] },
  "coverageSummary": { "ok": 98, "unsupported": 2 },
  "coverage": [],
  "warnings": [],
  "truncated": false,
  "generatedAt": "2026-06-01T00:00:00.000Z"
}
```

One with a change, a pair still in baseline and a gapped pair (a health
system whose portal messages are failing, and whose Procedure sync failed;
only the parts that differ are shown):

```json
{
  "items": [
    {
      "changeId": "chg_41",
      "type": "Condition",
      "kind": "new",
      "label": "Sprained ankle",
      "healthSystemId": "hs_2",
      "tool": "get_conditions",
      "...": "..."
    }
  ],
  "total": 1,
  "trackingSince": {
    "default": "2026-05-02T00:00:00.000Z",
    "exceptions": [{ "healthSystemId": "hs_3", "type": "Goal", "trackingSince": null }]
  },
  "coverageSummary": { "ok": 96, "failed": 2, "unsupported": 2 },
  "coverage": [
    { "healthSystemId": "hs_2", "resourceType": "Procedure", "status": "failed", "...": "..." },
    { "healthSystemId": "hs_2", "resourceType": "portal_message", "status": "failed", "...": "..." }
  ],
  "warnings": [
    "changes_window_before_tracking:hs_3:Goal",
    "changes_window_gap:hs_2:Procedure",
    "changes_window_gap:hs_2:portal_message",
    "sync_failed:Procedure:hs_2:5001",
    "sync_failed:portal_message:hs_2:portal_session_expired"
  ]
}
```

**The outage guarantee.** Every change carries the time it was detected, and
the registry it is decided against is never purged with the cache. A sync
that is down for days reports, when it comes back, everything that appeared
or changed meanwhile, dated when it was found, and `get_changes(since = an
hour before that)` returns it even when its clinical date is weeks older.
Nothing already known is reported again: not after the eight-day cache
expiry, not after a disconnect and reconnect. **The limit:** the sync polls,
so a change that was made and undone between two syncs is never seen, and a
change seen during an outage is reported once, with the state the sync found,
not every step it went through.

**Baseline.** The first WHOLE successful pass of a (health system, type)
registers what it finds with `firstSeenAt: null` and reports nothing; tracking
begins there. That holds for the migration (everything already cached), for a
newly connected health system, and for any source added later. "Whole" means:

- a FHIR pass that was not cut short (Epic's document cap 4135, or 4127 /
  59133, "matched more than it returns"). A pass with a refused category
  (`category_rejected:*`) does count: several types are partial that way for
  good. A category the organisation later starts answering is then reported as
  new, once.
- a Message Center read that was complete, or whose only gaps are the standing
  `external_org_unsummarised` kind. A read that failed to parse part of the
  inbox does not end the baseline, so what it missed is not reported as new
  later. If a linked organisation's back catalogue later appears (its summary
  starts arriving), those messages are reported as new, once.
- a referrals, upcoming-orders or documents read whose every gap is a
  standing one: `unread_not_opened` (a test result the portal marks unread is
  never opened, for as long as it stays unread), `absence_unconfirmed`, and
  the two a problem becomes after three days on the same items,
  `details_stuck` and `unparsed_standing` (still shown as problems, but one
  referral that never parses must not keep its whole type untracked). A
  referral's details or a result's scans still to be read
  (`backfill_pending`, a fresh `details_failed`, `session_ended`,
  `portal_refused`, `pass_deadline`) keep the type in baseline, so the
  backlog the first passes drain is registered silently instead of being
  reported as `updated` referrals and `new` result scans. A scan found later,
  when the owner reads a result that was unread, is reported as new.

Until a pair's baseline ends, nothing of it is reported (its `trackingSince`
is null in `exceptions` and `changes_window_before_tracking` says so).

**Through the item's own policy.** A change is reported only when its item
survives the policy of the tool that serves it (tool, resource and
health-system rules, field rules, withheld names), and its `label`, ids and
status are read from the filtered item. Then `get_changes`' own rules apply on
top. A message several portals show, or a visit several organisations list,
is reported once, from the copy `get_messages` / `get_appointments` answer
with. A change to a denied resource type or health system is dropped before
anything is counted, and no warning names it. One thing does leak, by design:
`changeId` is a sequence number shared by every change, so a gap between two
ids a caller sees means changes it may not see happened in between (how many,
never what).

**Overlapping syncs.** The hourly sync, a full refresh and a message refresh
can run at once. Every change row is written only if the registry still holds
what that pass read from the registry, in the same transaction as the item's
own write, so two passes that read the registry before either committed log a
shared arrival or status change once, and the slower of them logs nothing. The
guard only sees what a pass read from the registry: a pass that fetched from
the organisation early but read the registry after another pass committed can
still log a change backwards (an older status), and the next pass then logs it
forward again. And, as before this feature, such a slower pass can still write
its older copy of the item into the cache until the next pass corrects it.

**One appointment, two records.** A visit the portal lists and a FHIR Encounter
for the same appointment are two items: a cancellation both report is two
changes (`portal_visit` and `Encounter`, each with its own `tool`). They are not
merged here. A visit's `updated` covers only its time, length, place,
department, practitioner, type, video flag and own instructions; confirmation,
pre-visit tasks, payment and the wait list are not changes.

**The recommended daily call.** For a scheduled assistant on a daily cadence:

- If it keeps a record of what it has already raised (tickets, notes, cards):
  `since` = now minus 48 hours. That survives one missed run, and every change
  is returned on two consecutive runs, so it MUST drop the `changeId`s it
  already raised. `changeId` is stable across calls (the change's own sequence
  number, never reused).
- If it keeps nothing at all: `since` = now minus 25 hours. Each change comes
  back once (the hour covers a late run), but a missed run loses that day's
  changes for good.
- If it can keep one value between runs: pass the previous answer's `cursor`.
  Every change exactly once, missed runs included.

**No `since: "last_call"`.** The audit row is written when a call ends, in
whole seconds, and records nothing of that call's filters or `limit`, so it
cannot say what the previous call saw.

**What is kept.** `item_changes` is never pruned: the record of what changed
is part of the record (see "never cap what is fetched or stored"). It grows by
one row per detected change; what would bloat it is an organisation that
rewrites content on every refresh (every item `updated` every four hours) or a
parser change that re-keys messages (below). Watch `changes` in the
`fhir_cache.upserted` / `portal_messages.recorded` log lines.

**Message identity is content.** A message is keyed by its delivery instant,
author role and text; a conversation by its subject and first message. A parser
change that alters any of those, or a first message that newly parses, re-keys
the message or the whole conversation: it is reported as new, and the old keys
as no longer listed. `CHANGE_DIGEST_REVISION` cannot absorb that; a change to
how message keys are derived needs a migration plan of its own.

**Stamps on every item.** Every item of every tool that reads the record
carries `firstSeenAt` (when the sync first saw it; null: already there when
tracking began, see `coverage[].trackingSince`) and `lastChangedAt` (when it
last detected a change, its arrival included; null: none yet). Both are
detection times on this server. A conversation takes its earliest message's
first sighting and its latest change; a collapsed condition its rows'; a
portal visit that a FHIR Encounter later absorbed keeps the portal's earlier
first sighting. Both are ordinary fields an exposure rule can name.

### Freshness: `coverage` and `get_sync_status`

Every tool that reads a resource type answers with `coverage`: one entry per
(health system, resource type) it read, with a `status` of `ok`, `partial`
(one category of a category-split search was refused), `stale` (no success in
13 hours: three missed four-hourly refreshes and an hour for the next), `failed` (with `errorCode` and `errorMeaning`), `unsupported`,
`never` or `not_applicable` (below). An entry whose last refresh recorded a code that is more than
informational carries it under `notices` as `{code, count, meaning,
severity}`; the informational ones (4101, 4119, 59204) are left out there, as
they are on nearly every search.

`get_sync_status` is the detail behind all of it, and it has many rows, in this
order: one `kind: "health_system"` row per health system; the **health rows**
(below), which say whether anything is wrong right now and since when; then one
`kind: "resource_sync"` row **per resource type per health system** - a couple of
dozen per health system. A `resource_sync` row is:

| Field                            | Meaning                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------- |
| `healthSystem`, `healthSystemId` | Which health system                                                                    |
| `resourceType`                   | The FHIR type                                                                          |
| `status`                         | The same vocabulary as `coverage`                                                      |
| `lastFullAt`                     | Last full-refresh attempt for the type (ISO instant), or null                          |
| `ageHours`                       | Whole hours since `lastFullAt`; null when there has been none                          |
| `staleAfterHours`                | The age at which `status` turns `stale` (13)                                           |
| `lastOk`                         | Whether the last attempt succeeded                                                     |
| `lastErrorCode`, `lastError`     | The last attempt's error code, and `{code, meaning, severity}` for it (or null)        |
| `warnings`                       | Every code the health system reported last time, as `{code, count, meaning, severity}` |

Filter it with `jq` rather than reading every row - the tool's own `jq`
description has examples: only the rows that are not `ok`/`unsupported`, only
rows with a non-`info` warning, one line per health system, and everything that
is not healthy right now with when it started.

#### Is anything wrong right now, and since when

One call answers it, for a script that has no memory of the last one:

- **`healthy` and `problems`** on every `health_system` row, in
  `list_health_systems` and `get_sync_status` alike. `healthy` is false exactly
  when `problems` is not empty; the codes are stable: `needs_reauth` (the FHIR
  connection needs the owner to sign in again), `portal_needs_reauth`,
  `portal_not_signed_in` (a portal account exists and has never signed in),
  `sync_failing` (an open `sync_failing` alert for the health system or its
  portal), `stale` (a connected health system whose last full refresh is older
  than `staleAfterHours`, or one that has none; or a signed-in portal not read
  for six hours), `last_sync_failed` (the connection's or the portal's last
  attempt left an error code) and `resource_sync_failed` (the last refresh pass
  of at least one clinical search type failed: exactly the types `coverage`
  and the `resource_sync` rows report as `failed`, so the verdict can never
  say healthy while coverage says failed). A disabled health system is never
  unhealthy.
  `any(.[]; .healthy == false)` is the whole check.
- **`kind: "alert"`** rows, one per OPEN alert: `{alertKind, subject,
healthSystem?, healthSystemId?, reasonCode, openedAt}`. `alertKind` is
  `reconnect`, `sync_failing`, `hc_parked`, or one of the alerts that watch for
  a silence: `cron_stale` (a cron schedule stopped starting or finishing),
  `hc_upload_stale` (a paired phone stopped uploading), `mail_rejected` (a
  sign-in's code most likely bounced off the mail intake) or `hc_stuck` (a
  phone's uploads stopped being applied); `subject` says what it is about
  (`health_system`, `portal`, `google`, `sync`, `device`, `cron` or `mail`,
  never an id), and the
  health system's name and id come with it when it has one. `openedAt` is when it
  started. `reasonCode` is null on an alert older than the column.
- **`kind: "failing_streak"`** rows, one per pass that has failed since it last
  worked: `{subject, healthSystem?, healthSystemId?, check, failures,
firstFailedAt, lastFailedAt, lastErrorCode}`. `check` is `calendar`,
  `refresh`, `visits`, `messages` or `google_health` (Google's wearable
  metrics, subject `google`), or, for `sync`, a step of the scheduled run that
  threw: `keepalive`, `alert_sweep` or `prune`. A streak is there before it has failed
  enough times to become an alert (three attempts over at least ninety minutes),
  so it is the earlier warning.
- **One `kind: "sync_activity"`** row: `{running: {refresh, calendar},
runningSince, lastRunFinishedAt, nextScheduledAt: {hourly, fullRefresh},
lastCronAt: {hourly, fullRefresh, portalKeepalive}}`. `lastCronAt` is when
  each cron schedule last started, UTC, or null for one not seen since the
  heartbeat was added; a schedule that has stopped firing shows here first (and
  as a `cron_stale` alert once it is two runs late).
  `running` is true while a run is open (a row in the run log started within the
  last half hour) or queued, `refresh` for the four-hourly full refresh and
  `calendar` for the hourly pass and everything else that syncs. `runningSince` is
  the oldest open run's start, null when none. `nextScheduledAt` is computed
  from the two cron schedules and is UTC. The row describes the sync engine as a
  whole: the run log records no health system, so it is **not** subject to the
  owner's health-system deny rules, and a refresh under way for a health system
  the policy hides still shows as `running` (nothing says which or for whom). A
  runner that does not answer leaves its `running` flag `null` (unknown, not "no")
  and adds `sync_activity_unavailable` to `warnings`; every other row is still
  returned.

An alert or streak whose health system the owner's policy hides is left out, like
the health system's own rows. The ones that belong to no health system (`google`,
`sync`, `cron`, `mail`) stay; a phone's (`device`) goes when `hc_sync_status` is
denied.

```json
{ "kind": "alert", "alertKind": "sync_failing", "healthSystem": "Example Health",
  "healthSystemId": "hs_x", "subject": "health_system",
  "reasonCode": "upstream_unavailable", "openedAt": "2026-06-01T00:00:00.000Z" }
{ "kind": "failing_streak", "healthSystemId": "hs_x", "subject": "health_system",
  "check": "refresh", "failures": 4, "firstFailedAt": "2026-05-31T08:00:00.000Z",
  "lastFailedAt": "2026-05-31T23:50:00.000Z", "lastErrorCode": "upstream_unavailable" }
{ "kind": "sync_activity", "running": { "refresh": false, "calendar": true },
  "runningSince": "2026-06-01T00:05:00.000Z", "lastRunFinishedAt": "2026-05-31T23:10:00.000Z",
  "nextScheduledAt": { "hourly": "2026-06-01T01:07:00.000Z", "fullRefresh": "2026-06-01T02:23:00.000Z" },
  "lastCronAt": { "hourly": "2026-06-01T00:07:00.000Z", "fullRefresh": "2026-05-31T22:23:00.000Z",
    "portalKeepalive": "2026-06-01T00:50:00.000Z" } }
```

**`unsupported`** means the health system's FHIR server does not offer that
resource type to patient apps (its CapabilityStatement leaves it out), so it
is never searched. It is harmless and is never reported as a gap. Specimen is
the common one. No tool returns specimens - lab results come from Observation
and DiagnosticReport - so an unsupported Specimen takes nothing away from any
tool.

**`not_applicable`** is the same answer for a whole source a health system does
not have: today only portal messages (`Communication`) for a health system with
no patient portal configured (no portal account, no portal address, and no read
ever recorded), with `reason: "no_portal"`. A health system whose account was
removed after messages were stored reports its real state instead. It is not a gap and
is never a warning, exactly like `unsupported`: it does not raise
`incomplete_no_data_is_not_absence` and gets no `never_synced` warning. It is
told apart from **`never`**, which means a portal _is_ configured and its
messages have not been read yet.

**A `partial` message read says why.** The crawl records, per folder, a reason
code and a count (never an organisation's name or anything from a message), and
the entry carries them as `parts`:
`[{folder, reason, count, meaning, expected}]` (a portal list page's parts can
also carry `standing: true`, for a problem that has lasted three days on the
same items: see the portal pages section). `expected: true` marks a known,
standing limitation of how the portal lists linked organisations
(`external_org_unsummarised`: the portal sent no summary for that many linked
organisations, so their conversations may be missing; it is not a fault of this
server). Everything else is `expected: false`: `messages_unparsed` (messages of
a conversation that could not be read), `thread_unparsed` (whole conversations
dropped), and on a ModMed portal `undated` (rows with no readable date) and
`list_short` (a list ended before the total it reported). A partial read whose
reasons were not recorded (one written before they were kept) has no `parts`.
Each distinct reason also adds `partial:Communication:<healthSystemId>:<reason>`
to `warnings`, beside the existing `partial:Communication:<healthSystemId>`.

#### What the codes mean

Severity is what a code means for someone reading the cache, not Epic's own
Fatal/Warning/Information label: `info` - expected, everything that could be
returned was; `warning` - something was left out or deferred; `error` - the
type (or that attempt) could not be read; `unknown` - no documented meaning,
reported as such rather than guessed. The table lives in
`worker/src/sync/sync-state-codes.ts`. Epic's free-text `diagnostics` is never
stored or shown: it can echo the search's parameters.

**Sources.** "Epic table" is the "FHIR Error Codes" table Epic publishes at
the foot of every R4 API specification on fhir.epic.com (for example
AllergyIntolerance.Search), read 2026-09-28. 59204 is not in it: its meaning
comes from Epic's own `details.text` seen on a live search ("Client not
authorized for <Type> - Outside Record") and from Epic's "(Outside Record)" API
specifications, which describe that variant as data the health system received
from payers, other providers or other FHIR servers.

| Code                                                                                           | Severity | Meaning                                                                                                                                      | Source                                           |
| ---------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `4101`                                                                                         | info     | The search matched nothing.                                                                                                                  | Epic table                                       |
| `4119`                                                                                         | info     | Epic's note on every patient-authorized search: additional data may exist, as a patient's view may not be the complete record.               | Epic table                                       |
| `4117`                                                                                         | info     | An immunization came back without a CVX code; it is still included.                                                                          | Epic table                                       |
| `4122`, `59100`                                                                                | info     | An unknown search parameter was ignored.                                                                                                     | Epic table                                       |
| `59109`                                                                                        | info     | An optional search parameter was invalid and ignored.                                                                                        | Epic table                                       |
| `59204`                                                                                        | info     | Not authorized for the type's "Outside Record" variant (payer and outside-organisation data); the health system's own records were returned. | Live `details.text`; Epic's Outside Record specs |
| `4113`                                                                                         | warning  | Epic's paged-search session expired; the refresh restarts it once.                                                                           | Epic table                                       |
| `4127`, `59133`                                                                                | warning  | The search matched more than Epic returns, so more may exist.                                                                                | Epic table                                       |
| `4134`                                                                                         | warning  | The record is restricted (break-the-glass); some data may be withheld.                                                                       | Epic table                                       |
| `4135`                                                                                         | warning  | The daily document-download cap was reached; the rest are fetched another day.                                                               | Epic table                                       |
| `59101`                                                                                        | warning  | A parameter value (e.g. a category) was not recognised; that part may have returned nothing.                                                 | Epic table                                       |
| `4100`, `4102`-`4104`, `4110`-`4112`, `4115`, `59102`, `59108`, `59111`                        | error    | The request was invalid or the resource could not be built; nothing was returned for it.                                                     | Epic table                                       |
| `4118`                                                                                         | error    | The health system refused this app access to this data.                                                                                      | Epic table                                       |
| `4130`, `4131`                                                                                 | error    | Break-the-glass security withheld the data.                                                                                                  | Epic table                                       |
| `59001`, `59205`                                                                               | unknown  | Seen from Epic; not in Epic's published table and no text was captured.                                                                      | -                                                |
| `category_rejected:<cat>`                                                                      | warning  | That category of a category-split search was refused while the others succeeded (coverage `partial`).                                        | This server                                      |
| `unsupported`                                                                                  | info     | The health system does not offer the type (above).                                                                                           | This server                                      |
| `upstream_error[:<epic>]`, `upstream_auth`, `upstream_unavailable`, `needs_reauth`, `internal` | error    | The attempt failed; with an Epic suffix, the suffix's meaning applies.                                                                       | This server (`worker/src/lib/errors.ts`)         |
| `not_connected`                                                                                | error    | There is no connection to read from; the owner connects it in the admin UI.                                                                  | This server                                      |
| `google_health_not_linked`                                                                     | error    | The Google account has not been moved to Google Health; the owner signs in to the Fitbit (Google Health) app once.                           | Google Health API (`ACCOUNT_NOT_LINKED`)         |
| `google_health_scope_missing`                                                                  | error    | The Google grant does not cover the metric's scope; the owner grants Google Health access again.                                             | Google Health API (403)                          |
| `google_health_api_disabled`                                                                   | error    | The Google Health API is not enabled on the deployment's Google Cloud project.                                                               | Google Health API (`SERVICE_DISABLED`)           |
| `google_health_forbidden[:<REASON>]`                                                           | error    | Google Health refused the call (403) for a reason other than a missing scope; `<REASON>` is Google's own (ErrorInfo reason or status).       | Google Health API (403)                          |
| `google_health_unauthorized`                                                                   | error    | Google rejected the access token even after a refresh; the next read tries again.                                                            | Google Health API (401)                          |

### Documents and report attachments

`get_documents` lists clinical document metadata and `get_document_text` fetches
the plain text of one. A diagnostic report can carry its own document as well: the
report's `presentedForm` (type, title and the Binary to fetch), which
`get_diagnostic_reports` now returns beside the older `presentedFormRefs`
(the urls alone, unchanged). Pass one of those urls (`Binary/<id>`) to
`get_document_text` and it answers with the text, `source: "DiagnosticReport"` and
the report's id as `id`; a document found through a `DocumentReference` answers
`source: "DocumentReference"`, as before, and wins when both name the same Binary.
`get_document_text` reads the text formats it always did (HTML, RTF, plain text)
**and now a PDF's text layer**: a document or report whose attachment is
`application/pdf` is fetched like any other (one metered request, cached for thirty
days), and its answer carries `pageCount`, `pages` and the text of every page in
`text`, each behind a `--- page N of M ---` line. `pages` is one entry per page,
`{page, chars, hasText}`, and a page with no text layer (a scan wrapped in a PDF)
has `hasText: false` and `code: "no_text_layer"`; when no page has text the item's
`code` is `no_text_layer` and `text` is empty, and a password-protected PDF answers
`code: "encrypted"` with no text. None of these is an error. The words are in the
one `text` field (not repeated per page), so a rule that hides `text` withholds a
PDF exactly as it withholds a note. A document that offers both a text format and a
PDF is still read as the text format, so no request is spent on the PDF. A PDF the
reader cannot open (including bytes that are not a PDF at all) is
`document_corrupt`, or `document_render_failed` when the fault is the reader's. The
failure is remembered like the text is (a `document_corrupt`,
`document_too_large` or `unsupported_document` for thirty days, a
`document_render_failed` for an hour), so asking again answers the same code
without spending another metered request; a failure that is not the document's
(the daily cap, an upstream error, an unknown id) is never remembered. A text too
long for one stored row is kept in parts and comes back whole. The PDF's bytes are never cached. Any other type (a TIFF
or an image, for instance) is still refused as `unsupported_document` before any
fetch is spent on it. The owner's policy applies: a `DiagnosticReport` resource rule, or a
field rule on `presentedForm` anywhere, stops a report's Binary being reached
(`not_found`), so a body is never reachable through a report that is withheld.

### Appointments: FHIR and the patient portal

Epic's patient-facing FHIR view does not return an Encounter until a visit
has happened, so the only record of an _upcoming_ appointment is the patient
portal. The hourly portal pass stores every visit the portal's upcoming list
returns (all of its buckets, however far ahead) in `portal_visits`, sealed
like the FHIR cache, and `get_appointments` merges those with the cached
Encounters:

- **One visit, one item.** A portal visit and an Encounter for the same
  health system are the same appointment when their CSNs match, or - when either
  side has no CSN - when their starts are within five minutes and both name the
  same practitioner (the calendar sync's own dedupe rule). A shared start time
  alone is not enough: a cancelled Encounter would otherwise absorb a different,
  live visit at the same time. The answer then carries the FHIR item, with any
  field it lacks (practitioner, department, location, end, visit type)
  filled from the portal's copy, and never both.
- **`absencePending: true`** (portal visits only; absent otherwise): the
  portal did not list this visit on the last read that could tell; one more
  such read marks it no longer listed (and `canceled`). Until then it is
  served as the live visit it was. A read that could tell is any complete read
  for the portal's own organisation's visit, and only one right after a
  sign-in for a linked organisation's (a portal lists those on some sessions
  only; a reused session's silence about them is never counted). The
  health system's `PortalVisit` coverage row then carries a part with reason
  `absence_unconfirmed`, its `count` the number of such visits, and
  `expected: true`; the row's status is not lowered for it. Limit: a visit only a linked
  organisation's portal shows can stay live after a cancellation until two
  such reads confirm it (about one to two days, or sooner after the owner's
  "Sign in now") or its start time passes.
- **Every item says where it came from**: `source: "fhir"` or
  `source: "portal"`. A portal item has the same flat shape as a FHIR one
  (`start`, `end`, `status`, `visitType`, `practitioner`, `department`,
  `location`, `telehealth`, `csn`, `health_system`) but no `encounterId`, since
  there is no Encounter behind it. Its `status` is the portal's own word
  (`scheduled`, `confirmed`, `canceled`, ...); a future visit the portal has
  stopped listing (two reads in a row that could see it, as for
  `no_longer_listed` in `get_changes`) is reported as `canceled`, mirroring
  the grey "Cancelled" event on the calendar.
- **What only the portal knows.** Read each hourly pass with the session it
  already holds - the upcoming list itself, plus one read-only GET of each
  visit's details page - and stored sealed with the visit. Each field is
  _absent_ when unknown (a FHIR-only visit, or a copy stored before it was
  read) and `null` when the portal says it does not apply to that visit:
  - `confirmed`: `true`/`false`; `null` when there is nothing to confirm.
  - `getReady`: the pre-visit tasks (eCheck-in), `{ complete, stepsRemaining }`;
    `null` when not offered.
  - `payment`: `{ kind, amount, amountDue, amountPaid, paid }` in US dollars,
    `kind` being `copay`, `prepay`, `balance` or `null`; `amount` is what is due
    while unpaid and what was paid once paid. `null` when the portal names no
    payment for the visit.
  - `waitlist`: `{ enrolled }` for the earlier-appointment wait list
    (`enrolled: null` when the list is offered but its state could not be
    read); `null` when the visit offers none.
  - `directions`: the department's directions, with the health system's
    boilerplate removed - a paragraph two different departments' directions
    both carry is the health system's, not the department's. Only applied
    once the health system has stored at least three visits with directions,
    across at least two practitioners and two departments; below that nothing
    is removed. `visitInstructions`: the visit's own instructions, as written.

  A FHIR item merged with a portal copy takes these from it too. The calendar
  shows only the directions and instructions (first, under the "Synced by
  Healthy" line), and links the visit line to that visit's own page in the
  portal when the portal lists it first-hand.

- **Window and order.** With no arguments the window is "from now", with no
  upper bound, soonest first - every upcoming visit the portal lists is
  returned, up to `limit` when one is passed (no default). `includePast: true` or an explicit
  `from` widens the window into the past, and the answer is then newest
  first. `to`, `healthSystems` and `limit` apply to portal items exactly as to
  FHIR ones.
- **Policy.** Portal items are tagged `resourceType: "Encounter"`, so a
  `resource` rule on `Encounter`, a `health_system` rule, and every
  `Encounter.<field>` rule reach them through the same choke point.
- **`raw: true` never carries the portal payload.** Its keys are in neither
  vocabulary a `field` rule is written in, so a rule meant to hide, say, an
  address could not be relied on to reach it. A portal item's `raw` entry is
  a bare `{ "resourceType": "Encounter" }` placeholder (one per item, so
  `items` and `raw` stay aligned), and the answer carries the warning
  `portal_items_have_no_raw`.

- **One visit, one item, across organisations.** A portal can list visits
  booked at _other_ health systems the account shares records with, so the
  same visit can arrive from two health systems. Two sightings from different
  health systems are one visit when their starts are within five minutes and they
  share a CSN, or name the same practitioner, or - when no practitioner
  disagrees - the same department or location (all compared after
  normalising case, punctuation, word order and credentials). Time alone
  never merges two visits, so two different appointments at the same time
  are both kept. The copy that answers is, in order: a FHIR Encounter; a
  portal copy that does not say it is another organisation's; one that does;
  a portal copy not refreshed for two days (its portal is failing). Nothing
  is ever dropped for being second-hand: when the owning organisation has no
  copy - not connected, or failing - the second-hand one is kept, marked
  `firstParty: false` and `via: <health_system id>` (the portal it was seen in).
  Every other item carries `firstParty: true`. Whether a visit is
  second-hand is read from the portal's own markers, which no captured
  payload has shown yet; without one a visit counts as first-hand. The
  calendar sync applies the same rule, so such a visit gets one event; a
  second-hand event already on the calendar when the owner's copy turns up
  is deleted - not ghosted, since the visit is not cancelled.

`get_health_summary`'s appointments section uses the same merge: the five
appointments nearest to now, upcoming ones first (soonest first), then the
latest past ones.

### Secure messages: the patient portal's Message Center

Each hourly portal pass, after the upcoming visits and with the same session
(never a sign-in of its own), reads every conversation in every Message
Center folder - conversations, appointments, automated letters and notices,
archive, bookmarked - of every organisation the portal shows, every page, and
every message in each conversation, older pages included. It never opens a
conversation the way the portal's own page does (that marks it read), and
stores each message in `portal_messages`: the body as plain text (the portal's
HTML is flattened, never kept), sealed and padded like the FHIR cache, keyed
by a blind of its content rather than the portal's per-session ids.
`portal_message_sync` records how each health system's last read went.

The same pass then fetches every attachment it has not stored yet: the
Message Center's own attachment link asks for the file's document details
(`GetDocumentDetailsLegacy`) and downloads the file they name, relative to the
portal's mount. It has to be the same run, because the portal names a file only
by a per-session token. Every file is kept whole, sealed and padded in
`portal_message_attachment_chunks` (base64, cut into pieces that each fit one
D1 value), under a key derived from the message's content and the file's
position in it, so a later run knows it is already stored. There is no size
limit. A file on a message the portal still marks unread is left until the
message has been read (whether the download marks a message read has not been
observed, and the owner's unread messages must stay unread); a download that
fails is recorded with its error code and tried again a day later; a session
that ends mid-pass leaves the rest for the next run.

- **`get_messages`: one item per conversation**, newest activity first
  (`kind: "message_thread"`): `threadId`, `subject`, `folder`,
  `firstMessageAt`, `lastMessageAt`, `messageCount`, `unreadCount` (the
  portal's own unread flags, read without marking anything read; absent for
  messages stored before the flag was kept), `attachmentCount`,
  `hasAttachments`, `practitioners[]` (the care team), `participants[]`
  (everyone who wrote in it: `role` - `patient`, `proxy`, `practitioner` or
  `system` - and `name`), `lastMessage` (`id`, `sent`, `direction`, `from`,
  and `preview`: the newest message's first 160 characters, whitespace
  collapsed, with `previewTruncated`), and the health system tags. `total` is
  the conversations; the envelope's `messages` is how many messages they hold.
  `from`/`to` window on `lastMessageAt` and keep a conversation whole;
  `folder` filters; `search` keeps conversations whose subject or any
  message's full text contains the given text, ignoring case and spacing.
- **`get_message_thread`: one conversation, every message in full**
  (`kind: "message_thread_detail"`): the same conversation fields and
  `messages[]`, oldest first - `id`, `sent`, `direction` (`from_patient` /
  `to_patient`), `from`, `unread`, `body` (plain text), `attachments[]`
  (`name`, `extension`, `id`, `status` - `stored`, `failed` with `errorCode`,
  `waiting_until_read` or `not_fetched` - and, once stored, `contentType` and
  `size`), and `noLongerListed` where it applies.
- **`get_message_attachment`: one attached file**, by the `id` a message's
  `attachments[]` reported (`kind: "message_attachment"`): its metadata and
  status, and its content where it can be shown - a text file (plain text,
  HTML, RTF, converted exactly as `get_document_text` converts them) as `text`;
  an image a model can view (PNG, JPEG, GIF, WebP) as an MCP image content
  block beside the JSON, only when the policy releases the item's `image`
  field; **a TIFF scan, one page at a time, as a PNG image content block** in
  the same way (the page is rendered only when the policy releases `image`);
  **a PDF as its text layer**; anything else as its type and size with a
  `note`, never as base64. A PDF or TIFF is told by its bytes, whatever type the
  portal reported. It reads storage only; it never talks to a portal.
  - Arguments beyond `attachmentId`: `page` (TIFF, 1-based, default 1) and
    `maxEdge` (TIFF, the longest side in pixels, 16 to **2048**, default 1600; a
    larger value is refused as an invalid argument, and a smaller page is never
    enlarged) choose and size the page; `pages` (PDF, a list of 1-based page
    numbers, default every page) limits the text. An argument that does not
    apply to the file comes back as an `argument_ignored:<name>` warning. A page
    past the end is an `invalid_page` error whose `detail` names the page count
    (or only the page, when the policy hides `pageCount`; and when the policy hides
    `image`, the page is not looked at and there is no error); page through a scan
    by calling again with the next `page`.
  - A TIFF answer adds `pageCount`, `page`, `width`, `height` and
    `rendered: "png"` to the item, and the image block follows it. `width` and
    `height` say what the page came out at: a colour page whose picture would pass
    6 MiB (a letter page at `maxEdge` 2048 would) comes out smaller than asked.
    A PDF answer adds `pageCount`, `chars`, `pages` (`{page, chars, hasText}`,
    with `code: "no_text_layer"` on a page with no text) and `text` (every page
    asked for, each behind a `--- page N of M ---` line). `code: "encrypted"` (no
    text) and `code: "no_text_layer"` (no page has text) also appear on the item
    with a `note`. A rule that hides `text` withholds a PDF's words without
    reading the file, and one that hides `image` withholds a TIFF page without
    rendering it. Rendering CPU is the only cost; nothing is cached or stored.
  - A file the reader cannot decode keeps its metadata and gets a `code`
    (`document_corrupt`, `document_unsupported_format`, `document_too_large`,
    `document_render_failed`), a fixed `note` and the same code as a warning.
    Logs carry the code and the tool name, never a byte of the file.
  - What the decoder reads and refuses. TIFF strips (none, PackBits, LZW, Deflate,
    CCITT Group 3 and 4); tiles, planar data, CMYK, JPEG-in-TIFF and BigTIFF are
    refused. A bilevel page from an unusual writer (CCITT with BlackIsZero
    follows libtiff) can come out inverted; it is still legible. The PDF reader
    reads a text layer only (a scan inside a PDF has none, and cannot be shown as
    an image here).
  - What rendering may cost: the Worker's isolate is about 128 MB and serves every
    MCP call, so the work is bounded before it starts, and a refusal is always a
    typed `document_too_large`, never a partial image. A page is at most 100
    million pixels and 256 MiB decoded in all; a strip that must be decoded into
    a buffer of its own (compressed, with a predictor, or with FillOrder 2) is at most 25 MiB, so a
    300 dpi letter or A4 page in one RGB strip fits and a 600 dpi gray letter
    page in one compressed strip does not (the same page in the 8 to 64 row strips
    scanners write has no such limit); an uncompressed strip is read in place.
    The page that comes out is at most 2048 on a side and 6 MiB, and the PNG is
    written a band at a time. Measured peak extra memory in Node (RSS over a
    process that has read the file; the page renders alone): a 200 dpi letter
    RGB LZW strip 31 to 33 MB, a 300 dpi letter RGB one-strip page 45 MB (57 MB with
    incompressible noise), the worst admitted by the strip bound (a 300 dpi A4
    RGB noise strip at 25 MiB) 55 to 58 MB, an 8192 x 8192 bilevel page of 1 KB
    17 MB. Before these bounds the same files cost 41, 56 (69), 71 and 207 MB, and
    a 4000 x 2600 RGB page 129 MB.
    A conversation whose messages come from two health systems' portals (one has a
    reply the other has not listed yet) is one item per health system, in both tools.
- **One message, one item, across organisations.** Each portal also shows the
  conversations of the other organisations the chart is linked to, so one
  message can be stored twice. Two copies are one message only when they carry
  the same content - the same delivery instant to the second, the same author
  role, the same text; time alone never merges two messages. The copy that
  answers is the one whose own organisation the conversation belongs to
  (`firstParty: true`); a second-hand copy is kept, with `firstParty: false`,
  `via` and `organization`, only when no first-party copy is stored (the same
  ranking as visits, including the two-day staleness rule). `threadId` and
  `id` are the same from either portal.
- **Never deleted.** A first-party message its portal stops listing is kept
  with `noLongerListed: true`; a second-hand one is never flagged, because a
  linked organisation can drop out of the Message Center for a while with no
  error at all.
- **Policy.** The policy judges each message on its own, before any grouping:
  both tools read one item per message (`resourceType: "Communication"`,
  the rule builder's "Secure message" shape), filter those, and only then
  group what the policy released into conversations (`respond()`'s reshape,
  `worker/src/mcp/message-threads.ts`). So a `resource` rule on Communication
  removes every conversation and the coverage, and every
  `Communication.<field>` rule on a message field (`body`, `from.name`,
  `subject`) reaches the participants, previews, bodies and search built
  from it. `from.name` and `practitioners[].name` are names of people, judged
  like any reference, one message at a time: a clinician's name goes
  wherever the owner withholds clinicians' names (a denied Practitioner type,
  a `Practitioner.name` rule, a rule on an Encounter's `practitioners`), the
  patient's wherever the patient's name is withheld - and hiding one never
  takes the other with it. The policy then runs over the conversation items
  too, so a rule on their own fields (`lastMessage.preview`,
  `messages[].body`, `participants`) reaches them. `search` matches only what
  the first pass released: to keep bodies out of search, hide the message
  field `body`, not only `messages[].body` in `get_message_thread`. The body is
  prose and is not scrubbed (see SECURITY.md's known limits). There is no
  `raw`.
- **Coverage** is `Communication` per health system, from the portal pass's own
  record: `failed` with the error code when the last read failed (for example
  `portal_session_expired`), `partial` when it could not prove it saw
  everything (with `parts` saying why, and which parts are a known limitation:
  see Freshness above), `stale` after six hours without a successful read,
  `never` for a portal that is configured but not yet read, and
  `not_applicable` (`reason: "no_portal"`) for a health system with no patient
  portal at all.

### Referrals, upcoming orders and documents: three more portal pages

The same hourly portal pass (same session as the visits and messages, never a
sign-in of its own, never a call that marks anything read) reads three more of
the portal's pages and stores them in `portal_referrals`, `portal_orders` and
`portal_documents`, sealed and padded like the messages. It reads them last,
after every calendar write and after Google's outcome for the run is settled,
so a slow portal costs the calendar nothing. `portal_page_sync` records how each
health system's last read of each page went. Each page is read in its own
`try`: one the portal answers badly costs that page's freshness and nothing
else. A failing page is recorded on its sync row and in `coverage`; it does not
yet open a sync-failing alert.

How the pass stops asking:

- Every page request has a 20-second deadline (the bound every retried
  upstream call here gets per attempt), headers and body alike; a portal that
  does not answer in time is `portal_unreachable`. The three pages together get
  90 seconds per health system, checked before each page and each details
  call (not between the pages of one paged list, which is read to its end or
  not at all); details not reached in time are `pass_deadline`, a page not
  started is simply read next pass.
- A refusal (`portal_bot_blocked`: a 403, a 429, a challenge page) or a dead
  session stops the pass for that health system at once: no later page and no
  later details call. A page that fails outright on a 5xx or a timeout does
  too (the portal is down). One item's details call meeting a 5xx or a
  timeout stops only that page's remaining details calls (`portal_refused`);
  the next pages' lists are still read. Nothing it did not get to is held back.
- The item whose call met the 5xx or timeout gets a strike (a refusal or a
  dead session strikes nothing: it says nothing about the item). Next pass it
  is tried after every item never tried; a second strike in a row holds it
  back a day, like an item whose own details fail to parse. So one item that
  always fails can never stop the rest of the queue, or the other pages.
- A pass whose messages read ended on a refusal, a 5xx, a timeout or a dead
  session asks for no page at all.
- A page the portal answers with a web page (or a non-200 status) where its JSON
  belongs is `failed` (`portal_parse_failed`). Once that has gone on for at
  least three passes AND at least a day, it is `failed` with
  `portal_page_unavailable` and asked again only once a day - never
  `unsupported`, which is kept for a vendor whose portal has no such page, so
  `get_changes` keeps warning about the gap. One part of the documents page
  answering so is that part's `part_unavailable` gap, not the page's.
- The session's cookie jar is saved afterwards only when some page answered and
  nothing said the session was gone.

- **`get_referrals`** - every referral the portal lists: `referralNumber`,
  `status` (`open`, `closed`, `code_<n>` for a numeric status the portal uses
  that has not been named yet, or `unknown`) with the portal's own
  `statusCode` and `statusText`, `createdOn`, `validFrom`/`validThrough` (the
  dates the referral is valid for), `referredBy` and `referredTo` (name,
  specialty, department, facility, where the portal says), `specialty`, and
  `services` (`{code, description}`, the code usually a CPT). A referral's
  details are one more portal call each, so a pass opens only the referrals
  that are new or whose list entry changed, ten at a time; `detailsRead` is
  false until it has.
- **`get_portal_orders`** - the portal's "upcoming tests and procedures"
  list: `name`, `status` (`upcoming`, or `no_longer_listed` once the portal
  stopped listing it - usually done or cancelled), `orderedAt`,
  `earliestDate`, `latestDate` (the portal's "due by"), `standing` and
  `standingInfo`, the full `instructions` as plain text, `category`,
  `orderedBy`. These are the portal's own list, separate from FHIR's
  `get_service_requests`.
- **`get_portal_documents`** - metadata of the portal's letters (`kind:
letter`), My Documents (`kind: document`: scanned and uploaded paperwork,
  with the portal's own `docType` label) and scans attached to test results
  (`kind: result_scan`, with the result's `name`, `date` and `type`). Each has
  `title`, `date`, `unread` (the portal's own flag), `contentType`,
  `fileExtension` and `fetchable`: exactly whether `get_portal_document_content`
  will fetch it (below) -- false while the portal marks it unread or does not
  say it was read, when the portal offers it only as a preview or waits for a
  signature on it, and when the list named no handle to fetch it by. It is not
  part of any change digest, so its value moving logs nothing.
- **`get_portal_document_content`** - one of those documents read, by its `id`
  (see [Reading a portal document](#reading-a-portal-document-get_portal_document_content)).

Three rules shape what is there:

- **Nothing is marked read.** Only list calls are made for letters and My
  Documents. A test result's scans are named only in its details, so each
  result is opened once to find them - but never while the portal marks it
  unread (or it has an unread comment), because whether opening it marks it
  read has not been observed. Such a result's scans are a standing gap,
  `unread_not_opened`, until the owner reads it in the portal. Results are
  opened fifteen a pass; the rest wait as `backfill_pending`.
- **A read result is opened again on a clock.** A scan can be attached days
  after its result, and the results list does not change when it is, so a
  result already opened is opened again: whenever its list entry changes; once
  a day while its own date is within the last 45 days (once its last check is a
  day old, give or take a quarter of an hour so the hourly passes do not drift);
  and every other read result once a fortnight. The pass opens, from its
  fifteen: results never opened, then those whose entry changed, then those
  whose last try failed, then the daily re-checks and last the fortnightly
  ones, each oldest check first. A re-check the pace or the pass's time leaves
  out is no gap (it still has its last read, and `backfill_pending` counts only
  results not opened for their current entry); one that finds the same scans
  changes nothing and logs nothing; a scan it finds is one `new` change. A
  failed re-check follows the hold and strike rules below and keeps the scans
  already stored. In a steady state this costs about R + (N - R) / 14 calls a
  day for N read results of which R are recent: 118 results with 10 recent is
  about 18 a day. So a scan attached to a recent result the owner had already
  read is found within a day of its last check.
- **My Documents is read to the end, and trusted only so far.** The portal
  hands it out 25 at a time, keeping the position in the session (a live check
  confirmed asking for the first page resets it, and that one position is
  shared by everything reading that session); the pass asks for more until a
  page is short. A page that repeats a row an earlier page of the same read
  gave, or a row twice in one page, makes the part `part_failed`. A read a page
  (25) or more shorter than the last complete read, or empty where that read
  was not, is `shorter_than_last` and flags nothing - unless the read before it
  was short in exactly the same way (the same count, the same documents): two
  reads that agree are taken as the list's truth. An EMPTY read where the last
  was not (what a session that never reset its position would give, every
  time) needs agreeing empty reads over at least a day and three passes.
- **No row is flagged missing on one read.** On all three pages, an item a
  complete read did not return is marked no longer listed only when the next
  complete read agrees (`absence_unconfirmed`, expected, meanwhile); one that
  comes back in between is never flagged. A scan its reopened result no longer
  lists is confirmed the same way: the result is reopened once more on the
  next pass, and only a second reopen without it flags it.
- **A details call that fails is held back a day** for that list entry, so a
  few that always fail cannot use up every pass; they count as
  `details_failed` meanwhile, and `details_stuck` once they have failed (unread
  since) for three days. Only the item's own failure is: a refusal or a
  failure of the portal is a strike instead (above).
- **The portal's fetch handles are kept apart.** A document's per-session
  tokens (what a later download needs) are sealed beside the item, outside its
  content hash, and replaced on every read that names different ones.
- **Identity is the item's own row.** A document is its type, description and
  date; a letter its date, reason and the raw department and author ids; an
  order its name and date; a test result (whose scans are numbered under it)
  its name and type, same-named results numbered oldest first; a referral its
  number. Never a name looked up in a map the same answer carries, never how
  the portal offers a file, never anything that changes over an item's life.
  Items identical in all of that are twins, told apart by a number
  (`#1`, `#2`, ...) that is assigned once and remembered, never recomputed
  from anything that can change: each row is paired with its stored twin by
  the portal's own id for it (a document's, a letter's, a result's or an
  order's id), the rest with the twins still listed, oldest first (one the
  last complete read already missed is claimed back only by its own id), and
  a new twin always takes a number above every one in use. So reading one of two twins, a new twin arriving, an old one
  leaving, a list reordered, or a new session's ids never moves another
  twin's identity, its flags or its file.
- **One blank read is not a change.** A live read has returned a My Documents
  row with its extension blank and its download-only flag flipped for one
  call. A field a read leaves blank where the stored copy has a value keeps the
  stored value: a document's extension and offer flags, a letter's author and
  department, an order's clinician, category and organisation (a blank
  organisation lookup reads as local, so the order stays another
  organisation's), a referral's names, a scan's `external`. No rewrite, no
  `updated`. Change digests also leave out what is not a change to the item: a
  referral's `detailed` and the portal-wide `authorizationVisible`, a
  document's read flag (its status), offer and `external`.
- **Another organisation's items are kept, never flagged missing.** An order
  or a result scan another organisation linked to the chart placed is marked
  `firstParty: false` with `via`, as messages are.

Every item carries `firstSeenAt` and `lastChangedAt` from the change registry
(`portal_referral`, `portal_order`, `portal_document` in `get_changes`), and
each coverage entry its `trackingSince`; see
[What changed](#what-changed-get_changes) for when a page's baseline ends.

Every gap the last read recorded is a warning,
`portal_page_gap:<healthSystemId>:<page>:<part>:<reason>:<count>`, whatever
the status, and the same gaps are the coverage entry's `parts`, each with a
plain `meaning`, `expected` (a known limitation of the portal, not a fault) and,
for a problem that has lasted three days on the same items, `standing: true`
(still a problem, but no longer holding change tracking's baseline):

| Reason                | Meaning                                                                                      | expected | standing |
| --------------------- | -------------------------------------------------------------------------------------------- | -------- | -------- |
| `unparsed`            | Rows the portal sent that could not be read; the list is not complete.                       | no       |          |
| `unparsed_standing`   | The same, in every read for three days or more (a page's clock: one clean read restarts it). | no       | yes      |
| `part_failed`         | A part could not be read at all, or its paging repeated rows.                                | no       |          |
| `part_unavailable`    | A part answered with a web page where its data belongs.                                      | no       |          |
| `paging_unverified`   | The list may go on past what was read.                                                       | no       |          |
| `shorter_than_last`   | My Documents a page or more shorter than the last complete read (first time).                | no       |          |
| `absence_unconfirmed` | Rows missing from a complete read, flagged only if the next complete read agrees.            | yes      |          |
| `details_failed`      | Items whose details failed; each keeps what was stored, tried again a day later.             | no       |          |
| `details_stuck`       | The same, for items failing (unread since) for three days or more.                           | no       | yes      |
| `session_ended`       | The session ended while details were being read; the rest wait a pass.                       | no       |          |
| `portal_refused`      | The portal refused or failed a details call; this page's details stopped.                    | no       |          |
| `pass_deadline`       | The pass ran out of time for this health system before these details.                        | no       |          |
| `backfill_pending`    | Details waiting their turn at the pace (10 referrals, 15 results a pass).                    | yes      |          |
| `unread_not_opened`   | Test results the portal marks unread are never opened, so their scans are unknown.           | yes      |          |

`coverage` is `portal_referrals` / `portal_orders` / `portal_documents` per
health system, in the usual vocabulary: `not_applicable` (`reason:
no_portal`) for a health system with no portal, `unsupported` for a vendor
whose portal has no such page, `failed` with `portal_page_unavailable` for a
page this portal kept answering with a web page for a day.

**Prior authorization.** The portal shows no insurance authorization status
on a referral: on every portal read so far the referral's details carry an
empty authorization list and the portal says it does not show
authorizations (`authorizationVisible: false`, `authorization: null`). Where
the health system sends authorization paperwork, it arrives as a My Documents
item - look in `get_portal_documents` for a `document` whose `docType` names
an authorization or a referral, and check its `unread` flag. The referral's
own `status` and `validFrom`/`validThrough` are the only status signals the
referral itself carries.

The policy reaches these items as FHIR's analogues: referrals and orders are
`ServiceRequest`, documents `DocumentReference`, so a `resource` rule on those
types removes the portal copies with the FHIR ones and their field rules apply.
The referring and ordering clinicians' names (and a letter's author) are
judged like every other clinician's name, departments and facilities as
Locations, another organisation's name as an Organization's. The `status`,
`kind` and `unread` arguments filter what the policy released, as
`get_messages`' `search` does: a field the policy withholds is not there to
match, so filtering on it returns nothing whatever value is asked for. Free
text - an order's `instructions` and `comments`, a referral's service
descriptions and `statusText`, a document's `title` - is prose and is not
scrubbed for names (see SECURITY.md's known limits).

### Reading a portal document (`get_portal_document_content`)

`get_portal_document_content` reads one letter, My Documents entry or test-result
scan by the `id` `get_portal_documents` gave it, and answers in
`get_message_attachment`'s shape, so a client learns one:

- **Arguments**: `id` (required); `healthSystems` (as everywhere; an `id` that
  names documents in two health systems is an `invalid_health_system` error asking
  for it); `page` and `maxEdge` (a TIFF: the 1-based page, default 1, and the
  longest side in pixels, 16 to 2048, default 1600) and `pages` (a PDF: the pages
  whose text to return, default every page), with the same validation and the same
  `argument_ignored:<name>` warning for one that does not apply.
- **The item** is the document's metadata exactly as `get_portal_documents`
  releases it, plus `status`: `stored` (with `servedFrom` -- `store`, no portal
  request, or `portal`, fetched by this call -- `fetchedAt`, `size` and
  `detectedType`, the type its bytes show), `not_fetched` or `failed`, each of the
  last two with a `code`, a fixed `note` and the code again as a warning, and
  `retryAfter` on a failure. A stored TIFF adds `pageCount`, `page`, `width`,
  `height`, `rendered: "png"` and the page as a PNG image content block; a PDF adds
  `pageCount`, `chars`, `pages` and `text` (each page behind a `--- page N of M ---`
  line; `no_text_layer` and `encrypted` as `code`); a letter's body or an HTML
  document adds `chars` and plain `text` (converted as `get_document_text` converts
  HTML); a PNG, JPEG, GIF or WebP an image block. A page past the end is an
  `invalid_page` error, exactly as `get_message_attachment` answers it (naming the
  page count only where the policy releases `pageCount`, and none at all where it
  hides `image`); `width` and `height` are the rendered page's, which may be
  smaller than `maxEdge`; a file the reader cannot decode keeps
  its metadata with `document_corrupt` and the other render codes.
- **Codes**: `unread_not_opened` (below), `not_fetchable` (`fetchable: false` for
  any other reason), `portal_not_signed_in` and `portal_session_expired` (only the
  owner, or the hourly pass, can re-establish the session), `handle_stale` (the
  portal refused the stored handle; see below), `document_unavailable` (a 404, an
  error page, a web page where a file belongs, or nothing),
  `document_unsupported_format` (bytes that are none of the kinds above),
  `portal_unreachable`, `portal_bot_blocked`, `fetch_in_progress` (another call is
  fetching it: ask again in a few seconds), `content_withheld` (below) and
  `document_store_damaged`.

What it does, and never does:

- **It never marks anything read.** Opening a document in the portal is what clears
  its unread flag, and whether fetching one does has not been observed (both
  captured downloads were of documents already read). So a document the portal
  marks unread -- or whose list entry carries no read flag at all -- is never
  fetched: `not_fetched`, `unread_not_opened`, and no request. The owner opens it
  in the portal first; once the next hourly pass has seen it read, it can be read
  here. There is no override. The flag is the one the last hourly pass stored, so
  it can be up to an hour old: a document the portal marked unread again since (an
  amended letter under the same identity, say) could still be fetched in that
  window. A refusal whose reason is a field the owner's rules withhold (`unread`,
  `fetchable`, `previewOnly`, `signaturePending`) is a plain `not_fetchable` with a
  note that says nothing more. (Result scans are only ever stored for results the
  owner already opened.)
- **It never signs in.** It uses the session the hourly pass left, as a read-only
  copy: the cookie jar is never saved back, no liveness probe is spent, and the
  account's state, failure streaks and alerts are never touched. A portal that is
  not signed in is `portal_not_signed_in` with no request; a session the portal
  says has ended is `portal_session_expired`. No document is stored for either.
- **It never pages a list.** My Documents keeps one paging position per session,
  shared with the hourly pass, so the tool uses the handles the pass stored and
  makes only a token-page GET (the details call needs that page's antiforgery
  token), the document's details POST (`GetDocumentDetails`, or `GetLetterDetails`
  for a letter) and, for a file, the download GET: three requests, two for a
  letter, none of them a list call. The download URL the details name is resolved
  under the portal's mount, never its origin, and refused if it would leave it.
- **One fetch, then storage.** The first read stores the file whole, sealed, in
  `portal_document_file_chunks` (576 KiB of the file per chunk, written a few
  chunks per batch, the row marked stored last, read back a window of chunks at a
  time, so no query nears D1's 50 MB result limit), and every later read of any
  page of it makes no portal request. There is no size limit. A file is kept as
  long as its document row, which is until the health system is deleted: a
  document the portal stops listing keeps its file. Rendered pages and extracted
  text are not stored; rendering is CPU only.
- **One fetch at a time, and a failure remembered.** A claim is taken before the
  first request, so parallel calls for one cold document start one download
  (`fetch_in_progress` for the rest; a claim abandoned for three minutes is taken
  over). A failure is remembered with its code for five minutes and answered from
  memory (`retryAfter`); one that is the portal's or the session's rather than the
  document's (`portal_session_expired`, `portal_bot_blocked`, `portal_unreachable`,
  ...) is remembered for every document of that health system, so a client reading
  ten documents from a dead session costs the portal one refusal. Memory yields at
  once when the portal has answered since (a sign-in, or the hourly pass).
- **The answer is treated as hostile.** HTTP 200 only; a login page is
  `portal_session_expired`; a 404, an error page or an empty body is
  `document_unavailable`; what the file IS comes from its bytes, never the type
  the portal reported or its extension. A web page is accepted as the document
  only for a letter, or for a My Documents entry the list names as HTML served at
  the download URL itself (inferred: no HTML document download has been captured).
  Such a page cannot be told from an error page by its bytes, so it is kept for a
  day and then fetched again, where every other file is kept for good.
  Nothing refused is stored, and neither logs nor answers carry a byte of it or a
  library's message: logs have the health system id, codes, sizes and durations.
- **Handles.** A letter's and a My Documents entry's handles are replaced by every
  hourly read that names different ones (outside the item's content hash and
  change digest, so nothing is logged). A test-result scan's are named only in its
  result's details, so they are refreshed when that result is reopened (daily
  while recent, fortnightly otherwise); a `handle_stale` on a scan asks the next
  pass to reopen its result ahead of every other re-check of its kind, which finds
  the same scan, replaces its handle, and logs nothing.
- **Policy.** The document must be one `get_portal_documents` would serve: a
  `DocumentReference` resource rule, a denied health system or a denied
  `get_portal_documents` makes it `not_found`, with no request. Content is released
  as `get_message_attachment` releases it: a TIFF page is rendered only when the
  item's `image` is released, a PDF or a web page read only when `text` is. A rule
  that withholds the only kind of content the document's extension says it holds
  stops the fetch itself (`content_withheld`). `unread_not_opened` says the portal
  marks the document unread even where a rule hides `unread`.
- **Beside the hourly pass** it is harmless: the tool writes nothing the pass reads
  (its copy of the jar is discarded), and its calls are not list calls. The only
  lock in this area is the per-health-system sign-in gate (a Durable Object) that a
  sign-in and `refresh_messages` hold; this tool does not take it, because it never
  writes the jar.

### Conditions: the problem list and encounter diagnoses

An Epic record re-mints a diagnosis as a new Condition at every visit it is
coded at ("encounter diagnosis", tagged with both the FHIR
`encounter-diagnosis` category and Epic's own `visit-diagnosis`), next to the
handful of problem-list entries - so the raw list is mostly the same few
conditions again and again, and most of those rows carry no clinical status.
`get_conditions` keeps every row (no arguments still returns all of them) and
makes the useful view one argument away:

- **`category`** - a list; a row is kept when it is in any of them:
  `problem-list-item`, `encounter-diagnosis`, `health-concern`. The display
  strings (`"Problem List Item"`, `"Encounter Diagnosis"`, `"Health Concern"`)
  and Epic's `"Visit Diagnosis"` are accepted and mapped; anything else is
  refused. Matched against the category codes, displays and text of the raw
  resource and the normalized `category`, compared as slugs.
- **`status`** - the clinical status (`active`, `resolved`, ..., compared as a
  slug), or `unknown` for exactly the rows that have none. A status filter
  that leaves out rows with no status says how many:
  `status_filter_excluded_unknown:<n>`. It runs after the exposure policy, so
  a hidden `clinicalStatus` reads as unknown rather than being filtered on.
- **`collapse: true`** - one item per condition (`kind: "condition_group"`).
  Identity is the health system plus the row's first ICD-10 code, else its
  first SNOMED code, else its text (lower-cased, whitespace collapsed); a row
  with none of those is a group of its own. ICD-10 comes first because a
  problem-list entry and its visits' copies reliably share it, while which
  coding a health system sends _first_ differs between them - so every row's
  normalized `code` carries all its codings as `code.codings`. A group has the
  representative row's `code`, `clinicalStatus`, `verificationStatus` and
  `abatement` (the problem-list row when there is one, else the latest row
  with a status), `categories` (the union, as codes), `onProblemList`,
  `firstSeen` / `lastSeen` (the earliest and latest onset or recorded date -
  every cached encounter diagnosis carries a recorded date, so the visit's own
  date is not read separately), `occurrences`, `ids` (the Condition ids) and
  `encounterIds` (each visit named, once). Groups are newest `lastSeen` first.
- **Counts.** `total` is the rows after the policy and the filters, before
  grouping; `groups` (only with `collapse`) is how many groups, and it is the
  groups that `jq` and `limit` see, so `matched` and `truncated` are about
  groups. With `raw: true`, `raw[i]` is the list of group `i`'s rows' resources.
- **Policy first.** Grouping runs on what the exposure policy released: a
  hidden `onset` does not feed `firstSeen`, a hidden `encounterId` (or a denied
  Encounter type) leaves `encounterIds` empty, and a hidden `code` leaves every
  row its own group. A rule on `code.code` or `code.system` (or the raw
  `code.coding[].code` / `.system`) reaches every entry of `code.codings`, not
  just the first coding. The policy then runs over the groups once more, so a
  rule on a group's own field (`Condition.firstSeen`, `Condition.encounterIds`)
  applies too.

`get_health_summary`'s conditions section is the same collapse: problem-list
entries first, then the most recently seen encounter diagnoses, then anything
else, each labelled `source: "problem_list" | "encounter_diagnosis" | "other"`.

### Health Connect: the paired phone

A phone paired on the admin UI's **Phone** page uploads its Health Connect
records in the background ([setup-android.md](setup-android.md)). They are a
source of their own, beside the health systems and never merged into them:
`get_vitals` stays what a clinic measured, and eleven tools read the phone.

| Tool                | What it answers                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hc_coverage`       | Per record type that has data: `availability`, first and last record, count, typical cadence, the apps that wrote it. Call it first.                                      |
| `hc_sync_status`    | Per phone: last upload, backlog, backfill, battery-optimisation exemption, queue depth, recent failed uploads, the newest sync runs. Then one row per type that has data. |
| `hc_records`        | Raw records of one `type` in a range, exactly as stored.                                                                                                                  |
| `hc_aggregate`      | One `type` in calendar buckets (`hour`, `day`, `week`, `month`, `year`, `<N>min`), duplicates between apps handled.                                                       |
| `hr_series`         | Heart rate as a series: `resolution` `raw`, `5s`, `1min` (default), `5min`, `1h`.                                                                                         |
| `hr_events`         | Sustained rises in heart rate, with baseline, peak, time to peak and a `context`.                                                                                         |
| `sleep_sessions`    | One row per night: stage minutes, the wearable's wake and the heart-rate-checked wake, overnight heart rate, HRV, respiratory rate, skin temperature, resting heart rate. |
| `exercise_sessions` | Workouts, overlaps merged, with heart rate, energy, distance, steps and `likelyLeftRunning`.                                                                              |
| `blood_pressure`    | Readings, duplicates dropped, grouped into sittings with their means and the cuff's pulse.                                                                                |
| `daily_summary`     | One row per local day joining all of the above.                                                                                                                           |
| `data_quality`      | Duplicates, artefacts, gaps, source switches and precision changes in a range, with every threshold.                                                                      |

`get_health_summary` carries three `kind: "phone"` items per phone: its last
upload (`section: "sync"`), its newest blood-pressure reading and last night's
sleep.

**Rows and the envelope.** The envelope is the usual one, plus `timeZone`,
`units`, `freshness` (how current the phone's data is; see below) and, when
rows were cut, `cursor`. Every row is tagged
`healthSystemId: "device:<id>"` and `resourceType: "hc:<Type>"` (the Health
Connect record class without `Record`: `hc:HeartRate`, `hc:SleepSession`),
which is what `coverage`, the warnings and the exposure policy key on. Numbers
are numbers; a unit is declared once per field in `units`, never on a row.
These tools take `devices` (a `device:<id>` or part of the phone's name) where
the others take `healthSystems`, and have no `raw` flag: `hc_records` is the
raw view. Without `devices`, every paired phone answers, revoked ones
included: revoking a phone keeps its data. So a phone that was paired again
without the old pairing's data being wiped answers twice and doubles every
total; an answer whose rows come from more than one phone warns
`multiple_devices:<n>`, and `devices` is the way to pick one.

**Times.** `start` and `end` are a calendar date (`2026-01-31`, that whole
local day) or an instant that carries its offset (`2026-01-31T09:00:00-05:00`,
`...Z`); a date-time with no offset is refused, not guessed at. Ranges are
half-open in instants, `[start, end)`, and `end` defaults to now. What that
means for `end` depends on how it is written: an **instant** `end` is
exclusive (the range stops just before it), while a **calendar-date** `end`
includes that whole local day, because the instant it stands for is the
midnight that ends it. So `start: 2026-01-30, end: 2026-01-31` is two days
(and 48 hourly buckets), and the same date in both is one day. "Local" means the zone
of the `tz` argument, or the owner's `timezone` setting when it is omitted;
the answer names the zone it used in `timeZone`, day, week and month buckets
begin at that zone's midnight (so a day is 23 or 25 hours across a clock
change), and every returned time is ISO-8601 with that zone's offset: the
times of records and buckets, and the bookkeeping instants of `hc_coverage`
and `hc_sync_status` (`lastUploadAt`, `pairedAt`, `receivedAt`) and the
phone's `sync` item in `get_health_summary` alike. Every tool that takes a
range refuses one whose `end` is before its `start` (`invalid_range`) rather
than answer it empty. `daily_summary` takes `date` for one day or `start` and
`end` for a range, and today with neither; `end` without `start`, `date`
beside a range and an `end` that is not after `start` are `invalid_range`
too, with `detail` saying which.

**The byte budget.** These eleven tools stop at a soft budget of 25,000 bytes
of serialised rows. This is the one place the server limits an answer on its
own, a deliberate exception to "a tool returns everything it was asked for":
a day of heart rate at one-minute resolution is megabytes. It is soft in both
senses. It cuts at a row boundary and never below one row; it always says so,
with `truncated: true` and a `cursor`; and the caller lifts it by passing a
larger `max_bytes`, which has no maximum. To continue, repeat the call
changing only `cursor` (`limit` and `max_bytes` may change too). A cursor is
bound to the question that produced it, and is refused (`invalid_cursor`) if
anything else changes. It is also bound to the phone's data as it stood: a
continuation recomputes the answer and skips what was already sent, which
only lines up while nothing moved. All eleven tools check that: once an
upload has arrived or been applied, or a rollup rebuilt, a cursor is refused
with `cursor_expired` and the caller starts again without one.
`hc_records` is the exception to "recomputes": its cursor carries the start
time of the next row, so a continuation reads the store from there, returns
exactly the rows a single call would have, and reports the whole answer's
`total` and `matched` on every page. An answer from these tools is sent as
compact JSON (no indentation), and the budget counts those bytes: what is
measured is what is sent. The budget is measured on what `jq` emits, so a
projection such as `.[] | [.t, .mean]` fits several times as many rows in a
page; there is no columnar or CSV mode, because that is what `jq` is for.
`hr_series` has a second, separate ceiling, `max_points` (default 2000 per
series): a longer series is made coarser rather than cut short, by moving it
to the next width of a fixed ladder that fits (2, 5, 10, 15, 30 minutes; 1,
2, 3, 6, 12 hours; 1, 2, 7, 14, 28 days), always a whole multiple of the
resolution asked for. Each series (one per phone and app) is resampled on its
own, and `series` in the answer lists each one's `bucketMs`, `decimated`,
`decimation`, `totalPoints` and `points`, in the order the series appear in
the rows. The top-level `bucketMs` and `decimation` are given only when every
series shares them and are null otherwise; `hr_series_decimated:<factor>`
warns with the largest factor.

**What a phone has, and what it does not.** These tools talk about data, not
about permissions. A record type is there when the store holds at least one
record of it, and absent when it holds none:

- A type with no stored records is **not mentioned**: no `coverage` entry, no
  warning, no row in `hc_coverage`, no `type_sync` row in `hc_sync_status`, no
  place in any count, nothing in `daily_summary`, `data_quality` or the
  summary. It makes no difference why there are none. The owner may not have
  the device that would record it, may have chosen not to let the companion
  app read it, or the phone may not offer it; in every case the honest answer
  is that this data does not exist here, and that is usually by design.
- The first record stored makes the type appear everywhere, with nothing to
  configure: the rule reads the store's own record counts.
- A type **asked for by name** is always answered. `hc_records`,
  `hc_aggregate`, `hc_coverage` with `types`, `data_quality` with `types`,
  and the tools that are about one type (`hr_series` and `hr_events` are
  heart rate, `blood_pressure`, `sleep_sessions`, `exercise_sessions`) answer
  with empty `items`, a `coverage` entry of `ok` with `recordCount: 0`, and
  the warning `no_data:hc:<Type>:device:<id>`. The answer is the same
  whatever the reason there is nothing. A name that is no record type at all
  answers `unknown_type:hc:<Type>` instead; that includes an `Agg.<Metric>`
  name that is no platform total, such as `Agg.` put before a type Health
  Connect does not total (`Agg.Weight`). A known type the owner's policy
  withholds answers `policy_resource_denied:hc:<Type>`. No named type is
  dropped without one of the three.
- Whether the phone may read a type is not exposed to a client in any field,
  notice or warning. The owner sees and manages that on the admin Phone page.

For a type that does have records, `hc_coverage`'s `availability` is one of:

| `availability` | Coverage `status`          | Meaning                                                                  |
| -------------- | -------------------------- | ------------------------------------------------------------------------ |
| `ok`           | `ok`                       | There are records, and the phone uploaded within six hours.              |
| `stale`        | `stale`                    | There are records, but no upload for six hours; they are still returned. |
| `no_data`      | `ok` with `recordCount: 0` | Only for a type the caller named: there are no records of it.            |

`stale` produces the usual `stale:hc:<Type>:device:<id>:<n>h` warning. It is
about the phone, not the type: a phone that has stopped uploading goes stale
on every type it has data for, including one it may no longer read. Ages
(`hoursSinceUpload`, `staleHours`, `ageHours`) are never negative: an upload
stamped a moment after the answer's `generatedAt` is zero hours old.

**How current an answer is.** The phone uploads about every fifteen minutes,
and an answer holds nothing newer than its last upload. Every Health Connect
answer says how current it is in `freshness`, one entry per phone:
`lastUploadAt`, `hoursSinceUpload` (hours to one decimal, never floored) and
`dataThrough`, a map from each `hc:<Type>` the answer's `coverage` lists with
records to the end of the newest stored record of that type. Nothing of the
type after that instant is in the answer. It is read from the store's own
bookkeeping and opens no record. Once the last upload is more than **one
hour** old every answer also warns `hc_upload_stale:device:<id>:<hours>h`
(`<hours>` to one decimal): hours of heart rate and steps may be missing, and
the gap must not be read as inactivity. That warning is separate from, and
much earlier than, `stale`: the coverage status, `hc_coverage`'s
`availability` and `hc_sync_status`'s `status` still turn `stale` at six
hours, and nothing about the one-hour warning raises an alert for the owner.
A revoked phone is not warned about this way; its types already read `stale`.
`hc_sync_status`'s `backfillOldestAt` is the one time written in UTC (`...Z`)
whatever the answer's zone: the phone walks its history back in UTC calendar
months, so it is normally a UTC month start. `hc_coverage`'s `lastRecordFrom`
is the app (and hardware and recording method, when the app gave them) behind
the record that ends last; it is null only for a type with no records.
`hc_store_pending:device:<id>` means uploads are still
being applied (or rollups rebuilt), so the newest one may not be in the answer
yet. `hc_batches_parked:device:<id>:<n>` means `n` uploads could not be
applied and are set aside: their records are missing from every answer until
they are queued again, and `hc_sync_status` reports the count as
`parkedBatches`. `hc_rollups_parked:device:<id>:<n>` means `n` rollups or
session summaries could not be rebuilt and are set aside; a figure answered
from them may be missing or out of date. That is not "pending" (nothing is
working on them) and does not stop the day rollups being used.

**Sync runs: `recentUploads`.** The phone syncs in runs: something starts one,
it uploads a batch per page of what changed, and it ends with a closing batch
that carries only its state report. `hc_sync_status` lists the newest runs on
the phone's row, newest first, `recent_uploads` of them (default 20, no
maximum), each `{ startedAt, receivedAt, trigger, batches, upserts, deletes,
closed, ended }`. A run is listed even when it found nothing new and sent only
its closing batch, so this is the record of when the phone actually synced,
which `lastUploadAt` alone cannot show for a quiet stretch.

- `startedAt` is when the run began by the phone's clock; `receivedAt` is when
  its last batch arrived at the server. Both are written in the answer's zone.
- `batches`, `upserts` and `deletes` are what the run sent: every batch of it
  is counted, however many there were.
- `trigger` is what started it: `periodic` (the 15-minute background job),
  `alarm` (the watchdog alarm, set because nothing had run), `manual` (the
  owner pressed Sync now, or an automation asked), `app_open` (the app was
  opened), `backfill` (history upload). A newer build of the app may send a
  code that is not in this list; it is passed on as given. A run that was
  `periodic` or `alarm` happened with nobody touching the phone.
- `closed` is true when the run's batches include its closing report (a batch
  with no upserts, deletes or rejected records) and false when they do not:
  the run stopped before it could report.
- `ended` is what a later run said of this one: `ok`, `interrupted`, or the
  error code it failed with (`network`, ...), worded like `lastPhoneError`. A
  run that is cut off cannot say so itself, so each run reports how the one
  before it ended. Null means nothing has said yet (the newest run always), or
  the app is too old to say.

`closed: false` or `ended: "interrupted"` means the run was cut off part way.
Nothing is lost by that: the record types it had not reached arrive with the
next run, about fifteen minutes later. An upload from a build of the app that
does not report runs is listed as a run of one batch, with `startedAt`,
`trigger` and `closed` null.

**Whose numbers: `origin_mode`.** Several apps write the same thing to one
Health Connect store, and adding everything up counts a walk twice.
`hc_aggregate` (and `daily_summary`, which uses it) therefore says whose
numbers each bucket holds, in the row's `method` and `origins`:

- `hc_priority` (the default). The phone uploads Health Connect's own
  priority-merged hourly totals for the types the platform aggregates (steps,
  distance, active calories, floors, elevation, wheelchair pushes, hydration,
  exercise and sleep duration). A bucket is answered with them
  (`method: "platform"`) when the platform has a figure for **every hour of
  the bucket in which something was recorded**. Where there are none the
  answer falls back, by what the type is:
  - A sensor's running count (steps, distance, active and total energy,
    floors, elevation, wheelchair pushes) is decided **hour by hour**: in each
    UTC hour one app is taken, and the hours are summed into the bucket
    (`"max_origin"`). The app taken is the one with the largest total among
    those that recorded something in or around the hour itself. An app that
    has only its share of a record **longer than an hour** there -- a day's
    energy written as one record, typically an estimate of basal energy -- is
    taken only for an hour no other app recorded, so such a record is never
    counted on top of a tracker's own total (which already includes basal
    energy). What a row's total owes to such records is its `longRecordSum`;
    the answer warns `hc_long_record_used:<rows>` and `daily_summary` flags
    the day `long_record_used`. The hour is the unit whatever the
    bucket size, so a month is the sum of its days and of its hours in every
    zone, and an app that recorded the first half of a month does not erase
    the app that recorded the second. `duplicatesDropped` counts only another
    app's records in an hour the chosen app also recorded in.
  - Sleep and exercise are answered from the stored sessions, grouped by the
    session rules (`"merged_sessions"`): two apps writing the same workout
    are one and the extra copies are counted in `duplicatesDropped`, two
    different workouts are two. For exercise, `duration` is the platform's
    where its hours span every session of the bucket; `records` is always the
    number of stored sessions.
  - Everything else is every app merged (`"all_origins"`): a measurement such
    as heart rate or weight, and an entry someone logs (a drink, a meal),
    since two entries from two apps are two entries.

  A bucket the platform has a figure for only some of those hours is composed
  hour by hour, the platform's figure where there is one and the fallback
  elsewhere (`"platform_and_max_origin"`, `"platform_and_all_origins"`). So a
  day is always the sum of its hours as answered at the same moment, and a day
  still going on is called `platform` only when the platform has every hour
  recorded so far. The answer warns `hc_priority_fallback` when any bucket
  fell back and `hc_duplicates_dropped:<n>` with the total.

  Step, distance and the other platform totals are therefore **composed from
  the platform's hourly figures**, and can differ from the daily figure the
  Health Connect app or a tracker's own app shows. On an ordinary day by a few
  steps: the platform gives each hour as a whole number, having divided the
  records that straddle an hour, and the hours are added here as they were
  uploaded, with no further rounding. On a day several apps wrote overlapping
  steps by far more: the platform's own daily figure is then not the sum of
  its own hours (it is not additive across bucket sizes), and can exceed
  every single app's count. The hour-composed figure is the one that adds up.

- `origin:<package>`: that app's records alone.
- `all_separately`: one row per bucket per app.

A record counts in the bucket its **start** falls in (`bucketing:
"start_time"`), with two exceptions. A running count's interval record (steps,
distance, energy, floors, elevation, wheelchair pushes) that runs past the end
of its bucket is **divided**: each bucket gets the share of its value that the
time it spends there is of its length, as Health Connect's own aggregation
does. A day's total written as one record is a twenty-fourth in each hour, not
all of it at midnight. Only `sum` and `duration` are divided; `records`, `n`
and the other statistics stay with the bucket the record starts in, and a
record longer than two days is not divided at all. And a night of sleep counts
in the bucket it **ended** in, the day you woke up (`bucketing: "end_time"`),
which is the `date` `sleep_sessions` gives it and the day `daily_summary` puts
it on. For that reason sleep is never answered from the platform's hourly
figure, which would split a night at midnight. For sleep, `duration`
(`durationMs`) is the time **asleep**, which is what Health Connect reports as
a night's duration, and the `in_bed` metric (`inBedMs`) is the night from start
to end; both are returned by default.

Every bucket from `start` to the end of the range (or to now) is returned.
Empty ones have `hasData: false` and are filled with
zero or, with `fill: "null"`, null (a mean or an extreme of nothing is null
either way). A long answer is still cut by the byte budget: it then says
`truncated`, `total` counts every bucket, and the `cursor` continues. Nothing dated after now is counted unless `exclude_future` is
false. Total calories are what was recorded: Health Connect pads unrecorded
hours with basal metabolic rate, which turns "no data" into a plausible
number, so that padding is off unless `bmr_fill: true`, and then shown per row
as `bmrFillKcal`. `answeredFrom` says which level of the store was read:
whole local days come from day rollups, whole hours from hour rollups, and
only a sub-hour bucket or the ragged edge of a range opens raw records
(`session_summary` for sleep and exercise). Day rollups answer a type unless
that type's days in the range are waiting to be rebuilt or a change of zone
is under way.

`hc_aggregate` applies the artefact rules below to the types that have one
(heart rate, speed, weight) unless `exclude_artefacts` is false. It never
does so silently: each row says how many values were left out
(`artefactsExcluded`) and the answer warns `hc_artefacts_excluded:<n>`. Only
the hours a rollup shows could hold an artefact are opened to find them.

**Rules applied when answering.** The store keeps everything the phone sends;
duplicates and artefacts are handled when a question is answered, and counted
in the answer. They live in one module, `worker/src/hc/rules.ts`: a
blood-pressure reading written twice (the same time to the nearest second, the
same values to 0.1 mmHg) is counted once; heart-rate samples above 200 or
below 20 bpm and speeds above 15 m/s are left out; a weight written within a
minute of a height record by the same app is a profile screen, not a weighing;
overlapping sleep or exercise sessions are one row; an exercise session over
three hours is `overThreeHours`, and one of those that also ends in resting
heart rate and no steps is `likelyLeftRunning`. There is a second way to earn
that flag, for the session forgotten
while its wearer stayed on their feet (a raised pulse and a few steps are not
"at rest"): over three hours, with a last 30 minutes at least 20 bpm below the
session's own busiest half hour AND at most 20 steps a minute where that
busiest half hour held at least 40. An activity that makes no steps is never
judged that way, and a steady hike keeps its cadence to the end.
`leftRunningReason` (`resting_tail` or `tail_below_active_phase`; `reason` on
the `data_quality` finding) says which rule fired. Both rules are applied when
the session's summary is built, so the flag is stored and `exercise_sessions`,
`daily_summary`, `hc_aggregate` and `data_quality` all read the same one. It is
a flag only: no time, duration or figure changes. A flag takes a value out of a figure, never out of a
listing: `daily_summary`'s `weight` is the last weighing that was not flagged,
and its `weighings` lists every one with the `flag` it earned. `daily_summary`
adds one rule of its own: a "resting heart rate" written by an app within a
minute of its own blood-pressure reading is the cuff's pulse and is excluded.
`data_quality` lists what each rule found.

A merged session row is described by ONE session, the longest of its group
(among equally long ones the one carrying the most figures, then the lower
app name): `start`, `end`, `durationMin` (or `inBedMin`), heart rate, steps
and energy are all that session's, so they describe the same span. The
stretch the whole group covers is beside them in `spanStart`, `spanEnd` and
`spanMin`, and `members` lists every session the row stands for, so nothing a
merge absorbed disappears. The row's `id` and each member's `id` are the
session records' own ids, the ones `hc_records` returns for `SleepSession` and
`ExerciseSession`, so a row or a member can be looked up there (`null` only
for a record deleted on the phone whose summary has not been rebuilt yet).
Which row a session is in is read off `members` or the span, never off
`start`/`end`: a member that only partly overlaps the longest one sticks out
of them. Not everything that overlaps is merged: two
exercise sessions of different `exerciseType` are two activities, and a
session that is `likelyLeftRunning`, an exercise session longer than 12 hours
or a sleep session longer than 18 is never merged with anything but an exact
copy of itself. A session nobody stopped would otherwise absorb every real
workout recorded while it ran. `contextClamped` is true when a session
claimed so long a span that only its first 48 hours of surrounding data were
read for the joined figures.

A rule that needs a second record type to tell an artefact by applies only
when the exposure policy lets that type be read: the cuff rule needs the
blood-pressure readings, the profile-weight rule the heights. A withheld type
is never read to apply a rule. The rule is then not applied, the figure is as
recorded, and the answer says so with a warning that names the rule and
nothing else: `resting_hr_cuff_rule_not_applied` (`daily_summary`'s
`restingHr` may include a cuff's pulse) or `weight_artefact_rule_not_applied`
(`daily_summary`'s `weight`, or an `hc_aggregate` of weight, may include a
profile entry). `daily_summary` counts what it left out per kind:
`hc_bp_duplicates_dropped:<n>`, `hc_other_origins_dropped:<n>` and
`resting_hr_cuff_pulse_excluded:<n>`.

`data_quality`'s `types` narrows which findings are reported, never what a
rule may read: asked about `Weight` alone it still tells a profile weight by
the height beside it, and asked about `ExerciseSession` alone it still reports
`likely_left_running`. Only the policy withholds context. Its `long_session`
finding is every exercise session over three hours; `source_switch` is
reported only when the app that supplied a type is absent, or nearly (at most
a tenth of the day's total, weighed by the field's sum and not by record
counts), on the day another takes over, so two apps recording side by side
are not a switch. A `gap` is reported only for what a device records by
itself, day in and day out: the sensor counters (steps, distance, energy,
floors), the vitals a wearable samples unasked (heart rate, resting heart
rate, HRV, respiratory rate, oxygen saturation, skin temperature) and sleep.
Event data, which exists when a person does something (a workout, a
blood-pressure reading, a weighing, a meal), has no gaps: a week without a
workout is not a hole in the data. `session_missing` is the night the
wearable measured whose session is not in the store: a date with readings of
at least two different overnight types (resting heart rate, respiratory rate,
HRV, skin temperature; `vitals` lists them) that no stored sleep session
accounts for, a reading being accounted for when it is timed inside a session
or within 30 minutes of either end. It is a `hc:SleepSession` finding. A
platform total named in `types` (`Agg.Steps`) is not something to judge the
quality of: it yields no finding and the answer warns
`not_assessed:hc:Agg.<Metric>`, so that silence does not read as "nothing
found". What `stale_platform_total` reports is about the totals' agreement with
the records, under the type they are totals of: a run of hours whose stored
platform total has a figure where the type has no record at all
(`reason: no_records`; `origins` are the apps the total says it counted),
`start` to `end`, `count` hours. That is a total from before those records
were deleted; `hc_priority` and `daily_summary` read high there until the
phone works the hours out again, which the server asks it to do on its next
syncs. A total that still counts a deleted app in an hour another app also
recorded in is not reported: the apps Health Connect lists with an hourly
total are those of the whole span the phone asked about, not of the hour, so
they cannot tell it apart from a fresh one. The server marks those hours
itself as it applies the deletion, and the phone repairs them all the same.

`data_quality` answers a long range **in pages**. It assesses the range half a
year at a time, oldest first, each window with the half year before it in
view, and one call reads at most two windows (a year), or fewer once it holds
`max_bytes` of findings: a single request cannot open years of the store. When
it stops short of the end the answer is `truncated: true` with a `cursor`,
even when the page holds few findings or none, and `total` and `matched` are
then the findings **so far** (this page and those before it). Follow the
cursor until `truncated` is false; no finding is dropped or repeated.

**Minutes of exercise: which total.** Three figures can be called that, and
they differ:

- `hc_aggregate` on `ExerciseSession` with `duration` is Health Connect's own
  total where the phone uploaded one: overlapping sessions are counted once,
  **including sessions of different exercise types**. This is the figure to
  quote for "minutes of exercise" over a period, and the one that matches
  what Health Connect shows.
- The sum of `exercise_sessions` `durationMin` is larger whenever two
  sessions of different types overlap (a walk recorded inside a longer
  hike): this tool merges only same-type overlaps into one row, because two
  different activities are two things to list. Use its rows to see what the
  sessions were, not to total them.
- The sum of `exercise_sessions` `spanMin` counts no hour twice within one
  exercise type, and still counts it twice across types.

An exercise row's `energy` is active kilocalories only: the sum of the
`ActiveCaloriesBurned` records ONE app wrote during the session (the
session's own app when it wrote any, otherwise the app that wrote the most).
It is null when no app recorded active calories then, which is common for
older history, and is never derived from total calories or a basal rate.
`steps` is a whole number: records that straddle an end of the session count
in proportion, and the sum is rounded once.

**Which mean.** Heart rate is sampled unevenly, every second during activity
and every few minutes at rest, so "the mean" depends on what is averaged:

| Field                                                     | What it is                                                                         |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `hr_series` `mean` at `1min`                              | The plain mean of that minute's samples.                                           |
| `hr_series` `mean` at `5min`, `1h`, or decimated          | The mean of the minute means in the bucket.                                        |
| `hr_series` `mean` at `5s`                                | Time-weighted: each reading counts for as long as it stood.                        |
| `hr_series` `mean` at `raw`                               | The reading itself.                                                                |
| `sleep_sessions` `hr.mean`, `exercise_sessions` `hr.mean` | The mean of per-minute means. `min`, `max` are single samples; `n` counts samples. |
| `hc_aggregate` `values.bpm.mean`                          | The plain mean of the samples of the records that start in the bucket.             |
| `daily_summary` `respiratoryRate`, `restingHr`            | The plain mean of the day's records.                                               |
| `daily_summary` `hrvRmssdMean`                            | The plain mean of the day's records; `sleep_sessions` `hrv.median` is a night's.   |

`hr_events` works on the minute means. An event's baseline is the 10th
percentile of the quiet minutes in the `window_s` seconds before it, with the
minutes of an earlier event left out. With the defaults (30 bpm over a
ten-minute window) a slow climb of a couple of beats a minute is **not**
reported, because the baseline climbs with it: lengthen `window_s` or lower
`min_delta_bpm` to look for one. `sleep_sessions`' `hrWake` is when the heart
rate left its sleeping level **for good**: the start of the sustained rise (12
bpm over the night's baseline, held five minutes) that follows the LAST time
the pulse was settled, searched from 90 minutes before the session's end to an
hour after it. It is therefore the final get-up, not the first stirring: a
pulse that rose on waking, settled again for five minutes or more and rose a
second time gives the second rise, which can be most of an hour after `end`.
An awakening the sleeper went back to sleep from is never it. `hrFirstRise`
is the first stirring instead: the first rise of the same size, held five
minutes, that begins at or after `end` and within the hour after it, whether
or not the pulse settled again afterwards. It is `end` itself when the pulse
was already up as the session closed, the same instant as `hrWake` when there
was one rise and it came after `end`, and null when nothing rose in that hour.
`stagesOverlap` says the wearable's
stages overlapped and were cut so that no stretch counts twice. An exercise
session's `steps`, `distance` and `energy` count a record that only partly
overlaps the session in proportion to the overlap.

**The exposure policy.** All four rule kinds apply to phone data. A
`health_system` rule on `device:<id>` removes that phone from every tool,
`hc_sync_status` and the summary included, and it is never queried; a
`resource` rule on `hc:<Type>` removes the type from every tool and from
`coverage`; a `field` rule removes one measurement, as described below.

A `tool` rule denies one of the eleven tools and nothing else. **It does not
hide that tool's data from the other ten:** with `sleep_sessions` denied, the
same nights are still in `hc_records`, `daily_summary` and the summary. To
withhold data, deny the type (`resource`) or the measurement (`field`); a
tool rule only removes one way of asking.

`hc_sync_status` reports two kinds of thing. Its per-type rows (and the
`records`, `phoneBacklog` and `typesWithData` on the phone's row) cover only the
types the policy lets the call see; a denied type has no row and is in no
count. The queue, rollup and upload figures on the phone's row (`backlog`,
`lastUploadAt`, `recentFailures`, `recentUploads`) are bookkeeping for the
whole phone, are not per type, and are shown whenever the phone is: the
`upserts` and `deletes` of a sync run count every record it sent, of every
type.

The error codes in `lastPhoneError`, `recentFailures` and a run's `ended` are
pipeline health,
and nothing else. They are the stable codes the companion app and the server
use (`network`, `hc_rate_limited`, `backlogged`, `unsupported_media_type`,
`apply_gave_up`, ...), with one change made for MCP clients: what the phone
may read is not reported. An error that is only about one record type the
phone does not read is left out (`lastPhoneError` is null), because that is
by design and the type is simply absent from the data. When the phone is
reading nothing at all, the code is `phone_not_reading`, whatever the cause;
any code that words itself in those terms is replaced by it too. The Phone
page shows the true codes, and
[setup-android.md](setup-android.md) lists them.

A `resource` rule's type is checked when the rule is saved: it must be one of
the record types the companion app maps (all of them, including the ones with
nothing numeric to summarise, such as `hc:SexualActivity` or
`hc:MenstruationFlow`) or one a paired phone has reported, spelled exactly as
rows are tagged. `hc:sexualactivity` is refused with the right spelling, not
stored as a rule that matches nothing. A type nothing maps
(`Agg.<Something>` from a newer app) answers `unknown_type:hc:<Type>`, not a
policy warning.

**Field rules on phone data.** One measurement appears under several names:
a record's `data.systolic`, an aggregate's `values.systolic.mean`, a
session's `readings[].systolic`, a day's `bloodPressure.systolic`. A field
rule on a type names the measurement, not one spelling of it: written as any
of those (or as plain `systolic`), it removes all of them, in every tool the
rule's scope covers. That includes the places the measurement is joined onto
another type's row -- a rule on `hc:HeartRate` `bpm` removes a night's `hr`
and `hrWake`, a workout's `hr` and a reading's `pulse` -- and numbers derived
from it (`bmr_fill` is not applied, and says
`policy_field_removed:hc:BasalMetabolicRate.bmr`, when the rate is hidden). A
value computed from two types (`likelyLeftRunning`) is not reached by a field
rule on either; deny a type to remove it. One table of names
(`worker/src/policy/hc-aliases.ts`, over `JOINED_FIELDS` in
`worker/src/policy/hc-fields.ts`) drives this, and a test plants every
numeric field of every type and checks it is gone from every tool's answer.
A field rule that could remove nothing -- a field the type does not have, in
a tool that never carries that type -- is refused when it is saved, with the
reason and the names that would work.

Two things follow a type across rows of another type:

- A figure measured as one type but shown on another type's row belongs to
  the type it was measured as. A night's `hr` and `hrWake` are heart-rate
  data, its `skinTempDelta` is skin-temperature data, a reading's `pulse` is
  heart rate, a workout's `likelyLeftRunning` was read off heart rate and
  steps, a day's `weighings` are weight data. Denying `hc:HeartRate` removes those fields from `sleep_sessions`,
  `exercise_sessions`, `blood_pressure` and `daily_summary` as well, with a
  `policy_resource_denied:hc:HeartRate` warning. The field is removed, not
  recomputed and not nulled. One table (`JOINED_FIELDS` in
  `worker/src/policy/hc-fields.ts`) says which field comes from which type, and a
  test fails if a tool emits a field the table does not name.
- The platform totals are stored as `Agg.<Metric>` types (`Agg.Steps`).
  They are not policy objects of their own: `Agg.Steps` is step data, is
  denied whenever `hc:Steps` is, and its rows are tagged `hc:Steps`.

### Google Health: the wearable's own metrics (`google_health_daily`)

A third kind of source, beside the health systems and the paired phone. A
Fitbit or Pixel Watch measures some things it never writes to Health Connect
-- blood-oxygen saturation above all -- so the phone path cannot supply them.
This server reads them from the Google Health API (the successor to the Fitbit
Web API, switched off in 2026) with the same Google grant the calendar uses,
once the owner has widened that grant to the Google Health read scopes (see
[setup-google.md](setup-google.md#5-google-health-optional)). The hourly cron
reads the last 14 days of every granted metric after the calendar sync; the
first read of each metric, and a **Re-read all history** from the admin UI's
Calendar page, reads its whole history.

`google_health_daily` answers one row per metric per day:

| `resourceType`                        | Fields                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `gh:DailyOxygenSaturation`            | `averagePct`, `lowerBoundPct`, `upperBoundPct`, `stdDevPct` (SpO2 while asleep, percent)               |
| `gh:DailyHeartRateVariability`        | `averageRmssdMs`, `deepSleepRmssdMs`, `nonRemHeartRateBpm`, `entropy`                                  |
| `gh:DailyVo2Max`                      | `vo2Max` (ml/kg/min), `vo2MaxCovariance`, `cardioFitnessLevel`, `estimated`                            |
| `gh:DailySleepTemperatureDerivations` | `nightlyTempC`, `baselineTempC`, `nightlyDeltaC` (nightly minus baseline), `relativeNightlyStddev30dC` |
| `gh:DailyHeartRateZones`              | `zones[]`: `zone` (light, moderate, vigorous, peak), `minBpm`, `maxBpm`                                |
| `gh:ActiveZoneMinutes`                | `fatBurnMin`, `cardioMin`, `peakMin`, `totalMin`                                                       |
| `gh:TimeInHeartRateZone`              | `lightMin`, `moderateMin`, `vigorousMin`, `peakMin`                                                    |

Every row also carries `healthSystemId: "google_health"`, `healthSystem:
"Google Health"` and `date`, the calendar date Google gives the value. A
metric with no value on a day has no row for it. Only the trackers' own data
is read (Google's `google-wearables` data source family): not values typed
into the app, and not what other apps wrote through Health Connect.

Arguments: `date` (one day), or `start` and optionally `end` (both inclusive;
`end` defaults to the newest stored day); with neither, the 30 days ending on
the newest stored day. `types` narrows to some metrics. `jq` and `limit` work
as everywhere else. There is no byte budget: a long range is a long answer.
The envelope adds `range: { start, end }`, the days the answer covers.

`coverage` has one entry per metric asked for: `ok`; `stale` once a metric
has not been read for three hours; `failed` with an `errorCode` and its
`errorMeaning` (`not_connected` and `needs_reauth` are the Google account's own
state; `google_health_not_linked`, `google_health_scope_missing`,
`google_health_api_disabled`, `google_health_forbidden[:<REASON>]` and
`google_health_unauthorized` are below); or
`never`. `recordCount` is the days stored. A metric the Google grant does not
cover is `never` and is also warned as
`google_health_scope_not_granted:<Type>`.

The exposure policy treats it like any other source: a `tool` rule on
`google_health_daily` switches it off; a `resource` rule on a metric's
`gh:<Type>` withholds that metric (it is not read and gets no coverage); a
`health_system` rule on `google_health` withholds the whole source; and a
`field` rule may name any field above, scoped to the tool, a `gh:<Type>`, or
`google_health`. Every field is declared in `worker/src/policy/tree.ts`, and a
unit test fails if the tool emits one that is not.

A single settings toggle, **MCP enabled**, is a kill switch: when it is off,
every tool call answers `mcp_disabled` immediately, without reading
anything. It does not revoke any grant - turning it back on resumes exactly
where it left off.

## Connecting a client (claude.ai)

1. In claude.ai: **Customize -> Connectors -> + -> Add custom connector**. Give it a
   name and the server URL, `https://<your-host>/mcp` (no trailing slash).
   Click **Continue**.
2. The **Authentication** screen that follows auto-detects "Register
   automatically (DCR)" - leave the Advanced settings empty. Click **Add**,
   then **Connect**.
3. claude.ai registers itself as an OAuth client via Dynamic Client
   Registration (`POST /oauth/register`, which bypasses Access, like the
   rest of the MCP-facing surface) and then redirects your browser to the
   consent page at `/authorize`.
4. **The consent page requires both gates**, exactly like the rest of the
   admin surface: Cloudflare Access, then the password session. If you have
   not already signed into the admin UI in that browser, `/authorize`
   answers with the login form instead of the consent screen; sign in and
   it resumes automatically.
5. The consent screen shows the client's name, id, redirect URI and
   requested scope, and warns plainly that approving grants read access to
   appointments, conditions, medications, results and documents from every
   connected health system, subject to your exposure policy. **Approve**.
6. claude.ai is redirected back with an authorization code, exchanges it at
   `/oauth/token`, and can now call tools at `/mcp` with a bearer token -
   this is the same flow Claude Code or any other MCP client speaking
   OAuth 2.1 (PKCE required, no implicit flow) would use.

The one scope this server ever issues is `health:read`; a client asking for
anything else still only receives that one.

### From Claude Code

```sh
claude mcp add --transport http -s user healthy https://<your-host>/mcp
```

Then, inside a session, run `/mcp` and complete the same consent flow in the
browser tab it opens.

## Managing what is exposed: the policy deny-list

The model is **allow-all with a deny-list**. On a fresh database, every
tool answers with everything it can reach. Rules only ever remove; nothing
in this system can be used to grant _more_ than a tool would otherwise
return, except "show a withheld field", below.

Manage rules from the admin UI's **MCP -> Exposure policy** section
(`/connectors` - it moved off `/mcp` because `/mcp` is the transport, not a
page). There are four kinds:

| Kind            | What it names                            | Effect                                                                                                            |
| --------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `tool`          | a tool name, e.g. `get_lab_results`      | That tool answers `policy_denied` and reads nothing at all.                                                       |
| `resource`      | a FHIR resource type, e.g. `Observation` | Every item of that type disappears from every tool, the raw projection, and the summary's counts and sections.    |
| `health_system` | a health system                          | That health system disappears everywhere, `list_health_systems` included, and is never even queried.              |
| `field`         | a scope and one or more field paths      | Each path is removed from every item the scope reaches - the normalised item and the raw FHIR resource behind it. |

Every rule has an on/off switch: a rule switched off is kept, listed, and
enforces nothing until it is switched back on.

### Field rules: the builder

A field rule is built, not typed:

1. **Scope.** Every tool, one tool, or one resource type - and, optionally,
   one health system. With one tool you can also narrow to that tool's items
   of one type (the summary carries several).
2. **Fields.** An expandable tree of the real structure of those answers: the
   normalised item and, separately, the raw FHIR resource (`raw: true`), with
   nested objects and arrays, a short description where one is known, and a
   search box that matches names and descriptions. Arrays are marked "list":
   a field picked under one is removed from _every_ element. Fields present in
   your own cached data carry a dot; fields your data has that the model does
   not know are added and marked "not modelled" (names only are read - never
   values). Tick as many fields as you like: they become one rule. A path the
   tree does not show can be typed under **Type a path instead**, with
   autocomplete from the tree.
3. **Preview.** Before saving, the draft runs - in one request - over the
   real answer of every tool its scope reaches. The preview lists only the
   tools it changes, each with its count ("get_appointments - 7 of 106 items
   change"), and shows the first item it changes in the chosen tool before
   and after - removed keys struck through - for the item and the raw FHIR.
   When it changes nothing anywhere, it says so and why (the field is not in
   your cached data, or the scope does not reach it) instead. The preview is
   the live check too: a draft that would be refused on save is refused here,
   with the reason. It is for your eyes only: the samples are read by the
   admin API behind Access and the password, are not audited or logged, and
   `get_document_text` is only previewed when a rule names it, on a made-up
   item, rather than spend a metered document request.

The rule list reads each rule as a sentence - "Hide participants -> name in
get_appointments at all health systems" - grouped by what it applies to,
with the tools it changes, the switch, edit and delete.

### Field paths

A path names a key below the root of one answer item (or one raw resource),
one segment per level:

| Path                               | Meaning                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `location.address.lines`           | nested objects                                                              |
| `participants[].name`              | `[]`: the `name` of every element of `participants`                         |
| `code.coding[].display`            | a raw FHIR coding's display text, in every coding                           |
| `component[].referenceRange[].low` | arrays inside arrays: the low bound of every range of every component       |
| `value[x]`                         | `[x]`: every FHIR choice-type variant - `valueQuantity`, `valueString`, ... |
| `components[]`                     | a path _ending_ in `[]` removes every element, leaving `"components": []`   |

`participants.[].name` is the same path, and so is `participants.name`: a
named segment that meets an array steps into every element whether or not the
path says `[]`, so two missing brackets can never turn a rule into a silent
no-op. The builder stores the canonical spelling.

**One rule, both vocabularies.** The normalised items rename things (`value`
is the raw `valueQuantity`, `practitioners[].name` is the raw
`participant[].individual.display`, `address.lines` is `address.line`), and
many normalised fields are a raw element _rendered_ to text (a code's
`display`, a reference's `display`, a date picked out of a period). A rule in
either vocabulary is translated through those renames
(`worker/src/fhir/normalize/<type>.ts` `FIELD_ALIASES`, plus the same-name
renderings the field tree implies), so hiding a coding's raw `display` also
removes the normalised text made from it, and hiding a normalised
practitioner name also removes the raw display and the appointment view's
`practitioner`. Where a normalised value came from another, referenced
resource (a location's address on an Encounter), the raw resource holds only
the reference, and there is nothing to translate.

**Refused, with a reason.** A path that matches nothing in any shape the
rule's scope reaches - in either vocabulary - is refused with `400
bad_request` and a sentence saying where it stopped, what was there, and a
suggestion for a near miss (`there is no "nmae" under participants[] (there:
name, role). Did you mean "name"?`). So is a tool that does not exist, a
health system that does not exist, and a tool/resource-type pair that never
meet. Structure the model does not describe (extensions, for instance) is
accepted below that point, because it cannot be proven wrong.

**Redaction removes the key.** It never substitutes a marker: a placeholder
is something a model can mistake for data, and something a `jq` filter could
select. The answer's `warnings` say what went instead:
`policy_field_removed:<Type or *>.<path>`.

### Names inside references, and narratives

A FHIR resource names other resources in passing: every `Reference` carries a
`display`, the referenced resource's name, wherever it sits - `subject`,
`performer[]`, `resultsInterpreter[]`, `participant[].individual`, inside an
extension or a contained resource. No path rule could list them all, so the
policy judges each reference by the type it points at, taken from its
`reference` (`Practitioner/...`, an absolute URL, `#id` for a contained
resource) or its `type`. A reference's `display` and `identifier` are removed,
anywhere in the resource, when that type is:

- denied by a `resource` rule;
- `Patient` or `RelatedPerson`, when a hide rule reaches the patient's `name`
  (or the sensitive default withholds it);
- `Practitioner`, `PractitionerRole` or `Person`, when one of those is
  denied, a hide rule reaches its `name`, or a hide rule reaches a field a
  clinician's name is rendered into (`practitioners[].name`, the appointment
  view's `practitioner`, a `requester`, an `author`, `performers[].name`,
  `participants[].name` - in either vocabulary).

A reference whose type cannot be read (a bare `{ "display": ... }`, a
`urn:uuid:`, a `#id` with no contained match) is removed whenever any person
type is restricted - it fails closed - and so is an annotation's
`authorString`. A coding's `display` (a code's text) is never touched. The
normalised strings rendered from these references (`practitioners[].name`,
`requester`, `author`, `payor`, ...) go too, and so does what was read from a
withheld resource itself (a clinician's `specialty`, a denied Location's
address): judged by the raw reference they were read from, or - where no raw
resource is behind the item, as for a portal visit - by every type that field
may point at (for a portal visit's clinician, a practitioner). A
restriction applies at the health systems the triggering rule is scoped to,
in every resource type. A rule on a person's own `name` (`Patient.name`,
`Practitioner.name`) applies in every tool whatever its tool scope, since the
copy of that name in other tools' resources would otherwise be a way around
it; a rule on a field a name is rendered into keeps its tool scope. The
warning is
`policy_reference_display_removed:<TargetType>` (`unknown` for the untyped
kind), never the value.

`contained[]` resources are filtered as resources of their own type: a denied
type is dropped from the array, and every field rule for that type applies.

**Narratives.** A raw resource's `text` (the health system's HTML rendering of
the whole resource) cannot be filtered by path, so it is removed from any
resource that a field rule reaches, that has a sensitive field withheld, that
lost a reference display, or whenever any person type is restricted at all.
The warning is `policy_field_removed:<Type>.text`.

What no rule reaches is free prose: a report's `conclusion`, a note's text, a
document's decoded text (`get_document_text`). A name written into prose stays
there; hide the field or deny the tool if that matters.

### Show a withheld field

Some fields are withheld by default because the resource marks them
sensitive (currently `Patient.birthDate` and `Coverage.subscriberId`). A
field rule with the effect **show** (the builder's "Show a withheld field";
`effect: "allow"`) is the only way to put one back, and only such a field can
be named; it can be scoped like any other field rule. Everywhere a withheld
field is held back, the item's `sensitive` array is replaced with `withheld`,
so the model is told a field exists rather than left to assume it is empty.

### Order, and warnings

A tool deny short-circuits everything first; then health system and
resource-type denies drop whole items; then field rules; then the
sensitive-by-default stripping; then the caller's `jq`; then `limit`. Every
warning the policy produces is stable and free of values -
`policy_tool_denied:<tool>`, `policy_resource_denied:<Type>`,
`policy_health_system_denied` (deliberately without the id - the deny-list
itself is not for a third-party model to see, which is also why a field
rule's warning never names its tool or health system scope),
`policy_field_removed:<Type or *>.<path>`, `sensitive_withheld:<Type.field>`.

### The API

`GET /api/mcp/policy` lists the rules; `POST` adds one (`{ ruleType, target }`,
or for a field rule `{ ruleType: "field", field: { effect, tool, resourceType,
healthSystemId, paths } }` - a legacy `ResourceType.path` `target` is still
accepted and converted); `PATCH /api/mcp/policy/:id` switches, edits or
re-notes one; `DELETE` removes one. `GET /api/mcp/policy/schema` is the field
tree; `POST /api/mcp/policy/structure` (key names of one tool's real answer)
and `POST /api/mcp/policy/preview` (a draft's before and after) read real data
and so are POSTs behind the CSRF guard. Rules stored before migration 0012 as
one `ResourceType.path` string are converted by the migration.

## The audit log

Every tool call writes exactly one row to `mcp_audit`: the tool, the
calling client and grant id, which health system ids it touched, how many items
came back, whether it succeeded, and how long it took - never the content
of the answer. A call with a `jq` program also records the program's SHA-256
and length and how many items went into it and came out - not its text,
because a filter can name what the caller was looking for
(`select(.code | test("..."))`). A row the database was too busy to take is
written again, twice at most, and the server logs `mcp.audit_write_failed` if
it still could not be. View it in the admin UI's MCP page (`/connectors`), or `GET
/api/mcp/audit?limit=`. Rows older than 365 days are pruned automatically
(by the daily cron, and probabilistically on a small fraction of tool
calls, so an idle deployment does not accumulate them indefinitely either).

## Revoking a client

The admin UI's MCP page (`/connectors`) lists every linked client (name,
scope, when it was linked, last used) with a **Revoke** button, which deletes
its grant from the OAuth provider's store (Workers KV, not D1) via `DELETE
/api/mcp/grants/:id`. A revoked client's existing access token stops
working immediately; it has to complete the whole consent flow again,
including the two-factor consent page, to get another one.
