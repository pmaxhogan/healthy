# Operations

Running day-to-day: what the three cron triggers do, how a rate limit is
handled, what the reconnect-alert lifecycle looks like, what "needs
re-auth" actually means, how ghosted calendar events behave, how to run the
phone's Health Connect upload, how to rotate every secret, and how to wipe the
deployment's data.

## Cron cadence

All three schedules are UTC, and deliberately never translated to local time
anywhere in the code or its comments - doing so would disclose the
deployment owner's timezone in a public repository.

- **Hourly, `7 * * * *`.** Runs a token keepalive for every connection
  (including Google) first, then an Encounter-only appointment sync. The
  keepalive runs first on purpose: if a grant has died, the sync's own
  token calls would each rediscover that separately and less usefully than
  one clear keepalive failure.
- **Every four hours, `23 2,6,10,14,18,22 * * *`.** Runs the full-scope FHIR refresh that
  repopulates the cache the MCP reads from (every resource type, for every
  connected health system; the Practitioners that the orders, reports and
  documents it just fetched name are read too, once a month each, so a
  requester has a name even when no Encounter points at them), then a
  calendar sync - cheap immediately afterward,
  since the refresh just filled the cache the sync's reference resolution
  reads from. Finishes by pruning expired FHIR cache rows, expired OAuth
  states, and `mcp_audit` rows older than a year.
- **Every ten minutes, `*/10 * * * *`.** The patient-portal session
  keepalive: one signed-in page load per `active` portal account, and the
  cookie jar saved back when the session is still alive. A portal's chart
  session idles out in less than an hour, so a session touched only by the
  hourly run is dead at every run -- and re-establishing it can mean an
  emailed code. The keepalive never signs in and never spends an attempt; a
  dead session is left for the hourly run. It writes no `run_log` row, only a
  `portal.keepalive` log line per account. The same tick also wakes the
  Health Connect ingest runner of every paired phone, as a safety net under the
  wake the upload route does itself (see below).

Each step of a scheduled run is on its own: one that throws (a D1 error while
the keepalive opens its run row, say) is logged as `cron.step_failed` with the
step and a code, counted as a failure of that step (below), and the steps after
it still run. On the hourly run the order is keepalive, appointment sync, alert
sweep, then the Google Health read, last because it is the slowest to fail. The
prune tries each table on its own, so one table that cannot be pruned does not
stop the others, and a prune that fails three runs running opens a card instead
of retention stopping quietly. The alert sweep also gives a card to every open
alert that has none (Trello was down, or not yet configured, when it opened),
of every kind.

An unrecognised cron string is logged and ignored, not guessed at, so a
schedule added to `worker/wrangler.jsonc` without matching code is a visible
no-op rather than an accidental full refresh running on the wrong minute.

## Portal sign-ins the scheduled run makes on its own

When the hourly run finds a portal session dead it may sign in again, but it
is held to limits the owner's own "Sign in now" is not, because nobody is
watching it and every code it asks for is an email to the owner:

- **It leaves the day's last two attempts for the owner.** The daily budget
  (`portal_login_attempt_limit`) is shared with the button; once only two
  are left, the scheduled run stops signing in until the next UTC day
  (reported as `portal_signin_deferred`; the account stays `active`). Three
  scheduled runs in a row that end this way open a failing-sync card (below):
  the portal has not synced for hours, and "Sign in now" brings it back.
- **At most two emailed codes a UTC day, at least six hours apart.** A sign-in
  that needs no code (a password alone, or a device the portal trusts) is not
  limited by this. Inside the six hours after its last code the run does not
  sign in at all -- every look at the trusted device costs an attempt -- and
  the run's `portalErrors` says `portal_signin_deferred`.
- **Past that, the account waits for the owner.** A sign-in that wants a code
  stops before the email, the account goes to `needs_reauth` with
  `portal_signin_needs_owner`, and a reconnect card is opened. One press of
  "Sign in now" (which has its reserved attempts) puts it back.

A portal session also has an absolute lifetime (about twelve hours from
sign-in, inferred from when the failures land), so it can expire between the
visits read and the Message Center read of the same hourly pass. When the
messages read comes back `portal_session_expired`, the pass re-establishes the
session once, under every limit above (the same gate, attempts and code
spacing), and reads the messages once more. An expiry the second read does not
cure is on the run's `portalErrors`, and any failed messages read counts towards
the portal's `messages` streak; the log
line `portal.messages_failed` names the portal request as a fixed label
(`endpoint`, never a URL), and `portal.messages_session_retried` says how the
second read went.

A MyChart portal's Message Center can also come back without a linked
organisation's summary (`external_org_unsummarised`), which is seen on sessions
hours old and not right after a sign-in. The cause is inferred, not measured: a
browser loads the Home page's item feed (`MixedItemFeed`) and this client did
not. So when a folder's first page is missing a linked organisation, the read
loads that feed once (read-only, logging the linked organisations' flags as
counts in `portal.messages.linked_status`) and reads the folder once more;
`portal.messages.linked_retry` says how many folders were retried and how many
`recovered` (`outcome: external_org_recovered` when all were). The read also
asks the portal for its folders' totals (`GetFoldersList`) and logs each beside
what it listed (`portal.messages.folder_total`, `listed` and `total`): whether
that total counts what the read lists has been checked on one small folder only,
so a shortfall is logged, not yet recorded as a gap. A feed load or re-read that
fails never fails the read: the first answer stands, with its gap. Request
count: the folders call is one request per read (not one per folder). When the
linked-organisation retry fires, a read costs at most one feed load plus one
re-read of the first page of each affected folder (five folders, so at most
six extra requests), and the feed is loaded at most once a read.
After a deploy, the share of reads with `external_org_unsummarised` and the
`recovered` counts are what confirm or refute the feed hypothesis. The
ten-minute keepalive is unchanged: the page's own `Home/KeepAlive` is not a
like-for-like replacement for the `Home` load it makes (it answers an
anonymous session too, see `isSessionAlive`), so it was not swapped in.

## Backoff on 429

A rate limit from _any_ health system, or from Google, backs off _every_
health system's sync until the same moment - not just the one that got limited.
The detection covers three shapes: an explicit 429, a rate-limit error
carrying a `Retry-After`-derived delay, and Google's quota-exhaustion
response, which is a **403**, not a 429, but is treated identically. The
backoff window is `max(Retry-After, 2 hours)`, capped at **24 hours**, stored as
`settings.sync_backoff_until` - the two-hour floor exists because an
organisation that starts rate-limiting a patient-facing endpoint is
throttling the whole app, not one request, and retrying in the 60 seconds
a header asked for just burns the next quota window too. The ceiling exists
because the header is the server's to send: a broken or hostile one asking for
weeks would otherwise park every sync for weeks. A day covers any daily quota
window; a header the ceiling cut down is logged as `sync.backoff.capped` with
`retry_after_capped`. **Sync now** clears a backoff either way.

## Message refreshes

The **Refresh messages** button on a health system's portal card, and the MCP
tool `refresh_messages` ([mcp.md](mcp.md#refreshing-messages-refresh_messages)),
re-read that portal's Message Center now and wait for it. They do not appear
on the **Runs** page: there is no run, only the read, and the button's toast
says what it found. In the logs it is `portal.messages_refresh` (outcome, code,
counts, `ms`). It never signs in, holds the portal's sign-in gate while it
reads (so it answers `portal_signin_busy` during a sign-in), and a failed read
is recorded on the Message Center's sync row without counting towards the
sync-failing alert. The MCP tool's token bucket is a row per health system in
`mcp_message_refreshes`; deleting it refills that bucket.

## Syncs an MCP client asks for

An assistant connected over MCP can ask for a sync with the
`sync_health_systems` tool ([mcp.md](mcp.md#asking-for-a-sync-sync_health_systems)).
What that means in operation:

- Its runs appear on the **Runs** page like any other. An `ordinary` or
  `portal` request is one `manual` run over every health system the call
  named; a `full` request is one `full` run per health system, queued on the
  same Durable Object the **Full refresh** button uses.
- It never signs in to a patient portal. A portal whose session has expired
  shows `portal_session_expired` on that run and nothing else changes: no
  sign-in attempt is spent, no code is emailed and no reconnect card opens. The
  hourly sync re-establishes the session under the limits above, or you do.
- It never clears a backoff. While `sync_backoff_until` is in the future every
  request is refused as `backed_off`; **Sync now** in the admin UI is still the
  only override.
- The cooldown and the daily count live in D1, in `mcp_sync_requests`: one row
  per health system and kind, with when a request was last let through, how
  many were that UTC day, and which client asked. Deleting a row lifts that
  pair's cooldown; nothing else reads it.
- Every call is in the MCP audit log (which client, which health systems, how
  many rows), started or not.
- To switch it off, add a `tool` rule for `sync_health_systems` on the MCP
  page. The read tools are unaffected.

One thing to know when reading its refusals: `run_in_flight` means _some_ sync
run is open, not necessarily one for that health system, because a scheduled
run's row does not say which health systems it covers. A run whose invocation
died stays open until the next run sweeps it (30 minutes), and requests are
refused for that long.

The same 30 minutes bounds a queued job that stops moving. The **Full refresh**
button, `full` and `ordinary` requests are each a job stored on a Durable
Object, and while it is stored the button and the tool answer "already
running". Each chunk of a full refresh is counted before it runs; one that
throws is retried after 30 s, doubling, and after five failures in a row the
job is dropped and its run closed as failed with `refresh_gave_up`. A job no
alarm has touched for 30 minutes is treated as abandoned: the next press (or
request) clears it, records a failed run with `refresh_abandoned`, and starts
afresh, and until then it no longer reports as running. Both codes count
towards the run's failing-sync streak (`sync` subject). Settings that cannot be
read (a decrypt or D1 error) fail that chunk like any other failure, so a
chunked refresh retries it as above; under cron, where nothing retries, they are
a failed run with the error's code, not a run that silently never happened.

## The run log

Every sync (scheduled or manual) writes one row to `run_log`: its kind
(`calendar`, `full`, `refresh`, or `manual`), when it started and finished,
whether it succeeded, and a `summary_json` of counts, plus the distinct
warning and error codes seen (`warningCodes`, `errors`) - bare, stable codes
such as an Epic OperationOutcome code, never any clinical content. Each error
is also in `errorSubjects` with what it was about: `health_system:<id>` (the
internal id the logs carry, never a name or URL), `google`, or `sync` for the
run itself, so a failed run says which health system failed without a trip to
the logs. Portal errors (`portalErrors`) stay bare codes. View recent runs in
the admin UI's **Runs** page (the expanded row shows the whole summary), or
`GET /api/runs`.

## Alerts: the reconnect lifecycle

When a connection's token refresh fails with `invalid_grant`, Healthy opens
a Trello card via `openReconnectCard` and records an `alerts` row. There is
at most one open alert per subject (`health_system:<id>`, `portal:<id>` or
`google`) - a
partial unique index enforces that a second failure while one is already
open is a no-op, not a duplicate card.

The card's link is `https://<your-host>/oauth/reconnect/<id>`, where `<id>`
can be the literal `google`, a `connections.id`, or a `health_systems.id` - the
route resolves whichever it is handed and redirects into the right
authorisation flow. Opening it on a phone works end to end: sign in past
Access and the password, land on the health system's or Google's own
sign-in page, and the reconnect is done in one pass.

The card **auto-completes** - marked done and moved to the "done" list -
the next time a sync sees that connection succeed again. There is nothing
to dismiss manually.

A second kind of alert, `hc_parked`, is about a paired phone rather than a
connection. When an upload the Worker had accepted cannot be applied it is set
aside, not deleted (see [When the queue backs up](#when-the-queue-backs-up)), and
the first one set aside opens an alert for that phone, with a Trello card where
Trello is configured. There is
one open alert per phone (the subject is `device:<id>`, under the same unique
index), however many uploads are parked. The card says that uploads from the phone
are waiting, how many and which stable error code at the moment it opened, and links
to the Phone page; it carries the name you gave the phone (as a reconnect card
carries a health system's display name) and no id, record type or value. It
**completes itself** when nothing from the phone is parked any more: after an
upload that was retried is applied, or when the phone is deleted. The Alerts page
lists it as "Phone uploads", with a link to the Phone page.

### A sync that keeps failing

A third kind, `sync_failing`, is for everything that stops a sync while nothing
needs signing in to again: a token endpoint that answers 500, an appointment
search or a full refresh that fails upstream, a portal whose pages stop parsing
or whose message centre cannot be read, a calendar that refuses writes, a run
that stops before it reaches any connection. One failure is a blip and raises
nothing. The same pass failing **three attempts in a row, over at least an hour
and a half**, opens one alert and one card; on the hourly schedule that is the
third failed run, and for the four-hourly refresh the third failed refresh.

The streak is counted per subject and per pass in `sync_failures` (a row exists
only while something is failing): `calendar` and `refresh` for a health system,
`visits` and `messages` for its portal (`portal:<id>`), `calendar` and
`google_health` (the wearable metrics; a read that could not start, or in
which more metrics failed than were read, counts: one metric that fails every
time is on its own row, like one resource type in a refresh) for `google`, and for `sync`, the run itself, `calendar` or
`refresh` plus the scheduled run's own steps: `keepalive`, `alert_sweep` and
`prune`. A rate-limit backoff is
not an attempt. The card says which pass is failing and for whom, the stable
error code, how many runs and since when (UTC), and that nothing needs
reconnecting; a portal's card adds that "Sign in now" may help. It **completes
itself** on the next attempt of that pass that works. The Alerts page lists it
as "sync keeps failing" with the code.

What does not count:

- a resource type the health system does not offer (`unsupported`), or
  documents skipped past a vendor's daily cap;
- a refresh in which some resource types fail and most succeed. Each type's
  failure is on the Health systems page and in the MCP's `coverage`; a refresh
  is only failing when more of the types it attempted failed than worked;
- one visit's details page, or one attachment;
- `needs_reauth`, which has its reconnect card, and `not_connected`.

A subject has one open alert at a time. A failing sync opens nothing while a
reconnect card is open for the same subject, and a reconnect card replaces a
failing-sync card (the old one is completed), because "nothing needs
reconnecting" has stopped being true.

A portal **sign-in** that fails is different: the account is parked
(`needs_reauth`) and the scheduled sync never signs in to a parked account, so
there is no next attempt to wait for. Every failed sign-in opens its card at
once, worded by the fix (re-enter the password, or just press "Sign in now"),
except a first verification code that never arrived, which is carded by the
sweep at the end of that hour's scheduled sync if the account is still parked.

Two failures do not park at all. A sign-in the portal never answered
(`portal_unreachable`) leaves the account `active`, and the next hourly run
signs in again. And a password the portal refused **once, on a scheduled
sign-in** (`portal_login_failed`) is recorded on the account, which stays
`active`: an account is only active because that password signed in, and a
portal having a bad night has refused a password it took an hour before and an
hour after. The hourly runs then report `portal_signin_retry_wait` for a
little under four hours, and the next one tries once more. If that is refused
too the account is parked and the reconnect card opens; a refusal on the
owner's own "Sign in now" parks at once. While it waits, each hourly run in
the Runs table carries `portal_signin_retry_wait` and the MCP reports
`last_sync_failed` for that health system; the portal card itself shows
nothing, because the account is still `active`. "Sign in now" ends the wait
immediately.

**Not every OAuth failure opens a reconnect card.** Only `invalid_grant` on a
_refresh_ attempt means "the owner must reconnect": the refresh token
expired, was revoked in the portal, or was invalidated by a password reset
there. `invalid_client` and `unauthorized_client` are wrong-credential
errors - a misconfigured client id or secret - and are deliberately **not**
treated as needs-reauth, because sending the owner through a reconnect flow
cannot fix a bad client secret; those show up as connection errors instead
(and, after three runs, as a failing-sync card with that code)
and need a secret rotated (see below).

### What the first deploy with these alerts will do

The first hourly run after the deploy that adds them gives a Trello card to
every open alert row that has none (any kind, including old ones opened while
Trello was down or not configured), and the first ten-minute tick opens a
`hc_upload_stale` card for any paired phone already silent past
`hc_upload_stale_hours`. The cron heartbeats start empty, so no `cron_stale`
card can open until each schedule has run once. A Message Center read now
makes one extra request (the folders list) and, on a session missing a linked
organisation, the feed load and re-read above.

### Silences: alerts for something that stopped happening

The alerts above all start from an error. These start from an absence. Each has
a subject of its own (so none of them can hide behind, or be closed by, a
phone's parked-uploads alert), opens once with a Trello card that names no
health system and no id, and **completes itself** when what it watches for
happens again. The sweep gives any of them a card it could not get at first.

| Kind              | Subject                                                     | Opens when                                                                                                                                                                                                                                                | Closes when                                                                               |
| ----------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `cron_stale`      | `cron:hourly`, `cron:full_refresh`, `cron:portal_keepalive` | A schedule has not started for two of its runs plus a margin (`cron_not_firing`: 3 hours for the hourly run, 9 for the four-hourly refresh, 1 for the ten-minute keepalive), or has started three times in a row without finishing (`cron_not_finishing`) | A check finds it started within that, and finishing, again                                |
| `hc_upload_stale` | `upload:<deviceId>`                                         | A paired, unrevoked phone that has uploaded before has not uploaded for longer than the `hc_upload_stale_hours` setting (Settings page; default 48)                                                                                                       | The ten-minute tick after its next upload; or it is revoked or deleted                    |
| `hc_stuck`        | `hc_runner:<deviceId>`                                      | A phone's ingest runner ran twenty slices in a row with work left and nothing done, and stopped re-arming itself (`hc.runner_stuck` in the logs); the uploads are kept                                                                                    | The first slice that gets somewhere (the ten-minute tick wakes it), or the phone is wiped |
| `mail_rejected`   | `mail`                                                      | A portal sign-in waited for its emailed code in vain while the mail handler refused at least one message (`mail_not_allowed`, `mail_parse_failed`, `mail_too_large`)                                                                                      | The next sign-in that works (with a code or without), or a day with no further refusal    |

How each is noticed, and what it cannot notice:

- **Cron heartbeats.** Every invocation of every schedule stamps
  `cron_heartbeats` as it starts and as it finishes, and checks every
  schedule's stamps as it starts, so a schedule that stops is noticed by the
  others (within ten minutes, by the keepalive). One whose invocations are cut
  off every time (a step hanging past the fifteen-minute limit) is noticed on
  its third start with no finish between, counted in starts so that a schedule
  coming back after an outage is not taken for one that never finishes. If **no** schedule fires at all, nothing in
  the Worker runs to notice: the dashboard (`GET /api/overview`) runs the same
  check after answering, at most every ten minutes, so it is caught the next
  time the admin UI is opened, and not before. An outside monitor is the only
  thing that would catch it sooner. A schedule with no row yet (just after the
  first deploy with this table) is unknown, not stale. The MCP tool
  `get_sync_status` shows each schedule's last start as `lastCronAt` on its
  `sync_activity` row.
- **Phone uploads.** Checked on the ten-minute tick against
  `devices.last_upload_at`. A phone that has never uploaded is not measured
  (the Phone page shows it), and a phone whose uploads arrive but cannot be
  applied is `hc_parked`, not this. The default is two days: a phone left off
  (or without signal) for two days, a weekend away for instance, does raise a
  card, and the card closes itself within ten minutes of the next upload. The
  threshold is the `hc_upload_stale_hours` setting on the Settings page: raise it
  for a phone that is often off that long, lower it for one that never is.
- **Mail refused during a sign-in.** The mail handler counts every message it
  refuses, by reason only (`mail_rejections`: three rows at most, no sender, no
  subject). When a sign-in's wait for its code times out (the button's or the
  hourly run's), any refusal since the code was requested opens the alert: the
  code was most likely that message. Usually the fix is the
  `mail_sender_allowlist` setting, then "Sign in now". Mail refused while no
  sign-in is waiting raises nothing. The card closes on the next sign-in that
  works, or by itself after a day with no further refusal.

## What "needs re-auth" means

`connections.status = 'needs_reauth'` (or the single `google_account` row's
equivalent) means the health system's or Google's own refresh grant was
rejected. For Epic connections, the org that issued the refresh token
controls how long it lives before this happens on its own, even with no
error on this app's part - **(verify: Epic does not publish a fixed
refresh-token lifetime; it is organisation-controlled and has been
observed to vary)**. For Google, the 7-day expiry described in
[docs/setup-google.md](setup-google.md) is the most common cause if the
consent screen was ever left in Testing status.

## Event descriptions

A synced event's description is shared with the owner. Healthy owns
everything from a line that is exactly `-------` down: that line, then
"Synced by Healthy \u00b7 do not edit below the line", then the appointment
details. Anything typed **above** the line is the owner's and is kept
verbatim on every update (HTML included: once the owner applies any
formatting, Google's web editor saves the whole description as HTML); anything **below** it is overwritten. If the line
is missing, the Healthy block is appended again after whatever the
description holds. An edit above the line never causes a write; an edit below
it, or a deleted line, is repaired on the next sync. The current description
comes from the same `events.list` call the sync already makes, so none of this
costs an extra Google request, and the owner's text is never logged or stored.

Events written before the line existed (details ending in "Synced by Healthy \u00b7
do not edit") are rewritten once into the new layout, and any note the owner
added after that old footer is kept above the new line. On that first sync
after the change, every event inside the sync window is patched once and every
existing ghost there is re-ghosted once, so the run's patched and ghosted
counts are briefly high without anything having been cancelled. Events older
than the window, and ghosts Healthy can no longer rebuild (the cached
appointment has expired, or a portal visit vanished and its start has since
passed), are not rewritten and keep the old layout.

When the patient portal lists the visit first-hand, the visit-type line links
to that visit's own page in the portal (`Visits/VisitDetails?csn=<the portal's
token for the visit>`, on the connected portal account's own address);
otherwise it links to the portal's visits list, or to the health system's
configured portal url. The portal's directions for the department (its
boilerplate removed, see [docs/mcp.md](mcp.md)) and the visit's instructions,
when there are any, come first under the "Synced by Healthy" line.

## Event titles

The owner may rename any synced event, and that title is never overwritten.
Each row records a keyed digest of the title Healthy last wrote
(`calendar_events.title_digest`); every sync compares it with the title Google
holds now, from the listing it already makes. Different means the owner edited
it: every later write - a changed time, a new address, ghosting - leaves the
title alone, and a cancelled visit then keeps the owner's title without the
`Cancelled: ` prefix (it still turns grey and stops blocking time). Setting the
title back to exactly what Healthy last wrote hands it back: Healthy updates it
again from then on. The run log's `sync.plan` / `portal.plan` lines count the
events whose title is the owner's (`titlesKept`).

Rows from before this existed are seeded on the first sync: a title equal to
the one Healthy computes now is Healthy's; a different one is the owner's when
nothing upstream has changed since Healthy last wrote it; otherwise it is taken
as Healthy's and updated.

## Ghost events

An appointment that is cancelled, or simply no longer appears in the
Encounter search window, is never deleted from the calendar. It becomes a
**ghost**: the event title gets a `Cancelled: ` prefix, its transparency
becomes `transparent` (so it stops blocking availability), its colour
switches to the configured ghost colour (`ghost_color_id`, grey by
default), and its description keeps the original appointment details plus
the moment it was noticed missing. `calendar_events.state` tracks this
persistently; a ghost that reappears in a later sync (the appointment was
rescheduled back, or a search-window quirk made it vanish temporarily) is
**restored** to active rather than left ghosted forever.

Ghosting is suppressed for a health system on any run where Epic reports the
`4119` OperationOutcome warning (partial or filtered results): a real
appointment must never be turned into a ghost because an organisation's own
API had a temporary filtering problem, so inserts and patches still
proceed on such a run, but nothing is ghosted until a run comes back clean.

A future visit a patient portal stops listing is ghosted only once
`portal_visits` has confirmed the absence: two reads in a row without it that
could count it (`absent_reads`, migration 0027). A MyChart portal linked to
another organisation's record lists that organisation's visits (`IsLocal`
false) after a fresh sign-in and not on a session reused from an earlier
pass, so for those visits only a read right after a sign-in counts: the
scheduled pass's own, or the sync the sign-in runner makes right after the
owner's "Sign in now" (the runner tells the sync so explicitly). A
cancellation of the portal's own visit therefore greys out one pass late.
Until then the event is left exactly as it was. `portal_visits.recorded` logs
`pending` (absences counted, not yet confirmed) beside `missing`, and
`get_appointments` marks such a visit `absencePending: true`, with an
`absence_unconfirmed` part on its health system's `PortalVisit` coverage.

Known limit: a visit only a linked organisation's portal shows can stay on
the calendar, live, after it was cancelled, until two reads right after a
sign-in have confirmed it - about one to two days, since a session is signed
in afresh only when the old one has died, or sooner with "Sign in now" twice -
or until its start time passes, whichever comes first. A parked account
(`needs_reauth`) confirms nothing until the owner signs in. The first of the
two reads shows as `absencePending`.

Known limit: which copy of a visit two organisations' portals both list gets
the calendar event (`portal-dedupe.ts`) is still decided by the older
`external` heuristic, whose payload keys are guesses, not by `IsLocal`.
Switching the dedupe to `IsLocal` could move a calendar event from one
portal's copy to the other once; that is an owner decision, not yet made.

A **duplicate** is not a ghost. When a visit already on the calendar turns
out to be a second copy of one a higher-precedence source speaks for (a FHIR
Encounter, or the owning organisation's own portal listing of a visit
another organisation's portal showed second-hand), the visit is not
cancelled - it is on the calendar once, under the other copy - so the
duplicate event is **deleted** and its `calendar_events` row removed, rather
than left as a "Cancelled:" twin. The sync deletes only an event that
carries `extendedProperties.private.healthy = "1"` and the row's own key;
one the owner has taken over is merely forgotten. If the better copy later
goes away (its organisation is disconnected), the remaining copy is
calendared again on the next run.

## The phone and Health Connect

A paired phone uploads on its own (see [setup-android.md](setup-android.md));
the Worker accepts a batch, queues it, and applies it in the background. Day to
day the only thing to look at is the admin UI's **Phone** page.

### Reading the Phone page

Each paired phone has a card:

- **The status pill.** _revoked_: its token has been revoked (this wins over the
  rest). _never uploaded_: paired, but nothing has
  arrived yet. _active_: it uploaded within the last six hours. _stale_: it has not
  (see below).
- **A warning, when uploads or rebuilds are parked.** "N uploads could not be
  applied and are being kept", with their total size and the error codes, and/or "N
  summary rebuilds could not run", and a **Retry** button that puts both back. It
  appears only while something is set aside; see
  [When the queue backs up](#when-the-queue-backs-up).
- **Last upload / Last seen.** When the Worker last accepted a batch from the
  phone, and when it last heard from it (any authenticated request, even one it
  then refused). **Paired** shows when the phone was paired, rotated or revoked; the
  card heading carries the app version it last reported.
- **Records and Types.** Records stored, and how many record types are granted
  or not granted on the phone. Not granting a type is a choice, not a fault, and
  is shown in the same colour as everything else.
- **Backfill.** How many of the granted types have finished their backfill. A
  type that is not granted is in neither number.
- **Waiting to apply.** The queue: batches the Worker has accepted and not yet
  applied. It is empty at rest. Parked batches are not in it.
- **What the phone last reported:** the battery exemption, background read,
  exercise routes (once the phone has reported them), history read, whether the phone says its backfill is done, and the last error code. A
  red _no_ on the battery exemption or background read is the usual reason a
  phone goes stale.

The list refreshes itself every 15 seconds while the page is on screen (and
not while it is hidden); **Refresh** does it at once. An instant shown as "5 min
ago" gives its exact date and time when pressed.

**Show details** adds two tables, which refresh with the list. _Record types_ is
one row per type that has data: its record count, first and last record time,
backlog on the phone (_Phone backlog_: the phone's own count of what it still has to upload,
which is not the Worker's queue), backfill state (for an unfinished one, how far
back it has reached) and status. Types with nothing stored are folded under one
button, the granted ones first ("Granted, no data."), then the ones that are
`not granted` or `not available`, which have no backfill. _Uploads_ starts with
counts of the batches that are queued, being applied, applied (and how many of
those in the last hour) and that could not be applied, when the last one was
applied and the median apply time of the last twenty. Under it is the ingest
log, newest first, fifty rows at a time (**Show more** goes to 200, then 500;
the caption says how many there are in all): when a batch arrived, its
status (`queued`, `applying`, `applied` or `failed`; a `failed` row is a parked
batch), what started the sync run it was uploaded in (_Trigger_: `periodic` for
the 15-minute background job, `alarm` for the watchdog alarm that fires when
nothing has run, `manual` for Sync now or an automation, `app_open`, `backfill`;
a dash for a build of the app that does not say), counts of upserts, deletes and
rejected records, size, how long applying took, and an error code. The MCP tool
`hc_sync_status` groups the same rows into runs (`recentUploads`), with whether
each one finished: see [mcp.md](mcp.md). **Finished**, **Waiting** and **All** choose which
batches are listed; during a backfill the newest are all waiting, so the list
starts on the finished ones. All of it is counts, instants and stable codes; nothing on this
page is a health value. The card's other buttons are **Rename**, **Rotate token**,
**Revoke** and **Delete phone and data**.

### Staleness

A phone is **stale** when no batch has arrived for six hours. The phone syncs
every 15 minutes, so that is many missed cycles: it is off, offline, has lost
its background permission, or was revoked. Staleness changes how the data is
reported, not what is served: the MCP still answers from the stored copy and says
the source is stale, so an assistant does not take an old reading for a current
one. A revoked phone also reads as stale in coverage.

An MCP client is told sooner than that, and more quietly. Every Health Connect
answer carries `freshness` (the phone's last upload and, per record type, where
its newest stored record ends), and once the last upload is more than **one
hour** old the answer also warns `hc_upload_stale:device:<id>:<hours>h`. That is
a note on an answer and nothing else: the phone is not stale on this page until
six hours have passed, no alert is opened and no card is made. The only alert a
phone raises is `hc_parked`, above.

### Rotate, revoke, delete

| Action                    | Effect on the token                     | Effect on stored data                                                         | Reversible                       |
| ------------------------- | --------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------- |
| **Rotate token**          | New token; the old one is dead at once. | None.                                                                         | Yes: rotate again.               |
| **Revoke**                | The token stops working.                | Kept, and still served (as stale). Batches already queued are still applied.  | No: pair the phone again as new. |
| **Delete phone and data** | The device row is deleted.              | Everything deleted, in slices, the queue (parked batches too) and upload log. | No.                              |

Rotate token to hand a phone a fresh one (a lost QR code, a suspected leak): the
phone must then pair again by scanning the new code, and answers 401 until it
does. Revoke a phone you no longer have; its history stays, and so does anything
it had already queued, which the Worker keeps applying. Delete phone and data to
remove a phone and everything it uploaded, queue included: the Phone page asks
you to type the phone's name, deletes a bounded amount per call and repeats until
it is done. A phone's
history is far more rows than one request may delete, so do not try to delete it
by hand with one `DELETE`. Wiping never touches the phone's own Health Connect
data.

### When the queue backs up

Applying a batch is background work: an alarm-driven Durable Object (one per
phone) applies batches strictly in order, a bounded slice at a time, so a month
of backfill can take several minutes to drain after the phone has finished
sending. A short queue is normal during a backfill. If it does not shrink:

1. Look at the card for the parked-uploads warning, then open **Show details** and
   read the **Uploads** table. A `failed` batch with an error code is one
   the Worker **parked**: kept, set aside and no longer in the queue, so it cannot
   block the batches behind it (the queue is strictly ordered). Either it could not
   be read (`batch_unreadable`, `batch_invalid`, `batch_mismatch`,
   `queue_parts_missing`, `crypto`, `payload_too_large`, `payload_malformed`,
   `chunk_malformed`), or applying it kept failing and the Worker gave up on it
   (`apply_gave_up`). Anything else is retried.
2. **A parked batch is never deleted.** The phone was told it was accepted and has
   moved on, so the queued body is the only copy of those records. Fix the cause
   (the Worker's logs name it: `npx wrangler tail`, from `worker/`, shows the
   runner's lines, which carry the device id, counts and an `errorCode`), then
   press **Retry**. That puts every parked batch back in the queue in its original
   order, and every parked rollup or summary mark back in the rebuild list (`POST /api/phone/devices/:id/retry-failed`) and wakes the runner.
   Applying an old batch after newer ones is safe: an upload only replaces a stored
   record with an older `lastModified`, and a record deleted since stays deleted. A
   batch that is parked again after a retry reopens nothing new: the phone's alert
   is already open. The batch's log row stays (only `applied` rows are pruned, after
   30 days).
3. A slice that throws (D1 unavailable, a timeout) is retried after a growing
   delay, from five seconds up to ten minutes. The runner counts an attempt, and
   writes the count down, **before** each slice runs, so a slice that never
   returns (an invocation killed for CPU or memory) is counted too. After eight
   attempts on the same batch without one finishing, about ten minutes of trying,
   it is parked as `apply_gave_up`; its count starts again if it is queued again.
   The ten-minute cron tick wakes the runner regardless. Each slice also logs one
   `hc.slice` line: the device id, which phase it was in (`apply` or `rebuild`),
   the statements and milliseconds it spent, the units of work finished, what ended
   it (`done`, `statements` or `time`) and how many batches are still queued. The
   same line says where the time went, in counts and durations only: `batches`
   applied in the slice, `rebuildMs` of its `ms` spent rebuilding rollups and
   summaries, and of what it asked of D1 the `roundTrips` (each `db.batch`, and
   each statement run alone), the statements `executed` in them, `d1Ms` of wall
   clock waiting on them, `sqlMs` that D1 itself reports for the SQL (no network in
   it), and `rowsRead` and `rowsWritten`. `d1Ms` less `sqlMs` is the network and
   D1's own queue; `ms` less `d1Ms` is the Worker's work (unsealing, compressing,
   sealing). `idleMs`, when present, is how long the runner sat between the last
   slice and this one.

   The chunks of a page are committed together, in one transaction. If D1 will not
   take such a commit (a request has a size), the runner logs `hc.commit_split`
   (the device id, how many chunk writes and statements were in it, and the error)
   and commits each chunk by itself, as it did before they shared one: nothing is
   lost and nothing is parked. A line now and then is harmless; a steady stream of
   them means every page is being sent twice and is worth a look.

4. When a phone already has more than 96 MiB or 400 batches waiting, the Worker
   answers its uploads with 429 `backlogged` and `retry-after`; the app waits and
   retries. Parked batches are not counted. Leave the phone charging and online and
   it catches up.

Applying keeps its promises under a retry: each chunk is written, with its hourly
rollup, heart-rate minutes and index rows, in one transaction; a record whose edit
moved it to another hour is taken out of the old chunk in the same transaction that
puts it in the new one, so it is in exactly one place; and an hour with more records
than one database value can hold is split across several rows, never cut short.
While a backfill is still arriving, each applied batch is followed by a share of a
slice spent rebuilding (a fifth, rising to a half as the list of pending rebuilds
grows), so daily rollups, nights and sessions start to appear before
the last batch has landed, and the rest are rebuilt once the queue is empty. A
rollup row that no longer opens is rebuilt from the stored records (logged as
`hc.rollup_repaired` or `hc.hr_minute_repaired`). A rollup or summary whose source
records cannot be read cannot be rebuilt: its mark is parked (`hc.mark_parked`)
rather than retried for ever with every other mark behind it. That raises no alert;
an assistant sees it as the warning `hc_rollups_parked:<source>:<n>` on an answer,
and **Retry** on the Phone page puts these marks back to be rebuilt along with any
parked uploads.

Nothing here needs a manual fix beyond **Retry**, and **deleting the phone is not a
way to clear a queue**: it deletes the phone's history, not just its backlog.

### After changing the `timezone` setting

Hourly rollups are in UTC and do not care. **Daily rollups are calendar days in
the zone of the sealed `timezone` setting**, resolved when a day is rebuilt, not
when its records arrived, so changing the setting means every daily row was built
for the wrong zone. The Worker notices the change (the ten-minute tick wakes each
phone's runner, which compares a keyed digest of the zone against the one each row
was built for) and rebuilds the daily rollups, one record type at a time, from the
stored hourly rollups (opening the one chunk at a day's edge only where the zone's
offset puts the edge inside a UTC hour). Nothing has to be uploaded again. While it runs, daily answers read only rows of the current zone,
so they may be incomplete for a little while; hourly answers and the raw records
are unaffected. There is no
button for it and no default zone in source: the setting is the only input.

## Rotating secrets

- **`PASSWORD_HASH`** - `npm run set-password` (prompts twice, uploads the
  hash). `npm run set-password -- --print-only` prints the hash instead, if
  you want to upload it by hand.
- **`SESSION_SECRET`** - any new long random string via `wrangler secret
put SESSION_SECRET`. This invalidates every existing session cookie; you
  will need to sign in again afterward.
- **`DATA_KEY`** - `npm run gen-data-key -- --put`. **This is destructive**:
  the AES-GCM envelope carries no key id, so rotating it makes every
  already-sealed column unreadable. In practice, rotating it means
  re-authorising every Epic and Google connection from scratch and letting
  the FHIR cache repopulate - there is no in-place re-encryption path.
- **`EPIC_ORG_SECRET_KEY`** - **do not rotate it.** Epic keeps a hash of
  every client secret derived from it, so a new key disables the app at every
  organisation that was registered with a derived secret until each is
  re-registered in the developer portal. `npm run epic-org-secret -- --gen-key
--put` refuses to overwrite an existing one. Keep a copy outside Cloudflare:
  a Worker secret cannot be read back.
- **A per-organisation Epic client secret** - set or rotate it from the
  health system's page in the admin UI (`POST /api/health-systems/:id/secret`), or, with
  no live browser session against that environment, `npm run
set-health-system-secret -- --health-system <id> --remote`. Write-only: once saved,
  it is never read back or displayed again.
- **`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `EPIC_CLIENT_ID_PROD`/
  `EPIC_CLIENT_ID_NONPROD`, `TRELLO_KEY`/`TRELLO_TOKEN`/list ids** -
  `wrangler secret put <NAME>` as usual.
- **`CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `CF_ACCESS_ALLOWED_EMAIL`** -
  `wrangler secret put <NAME>`. A team-domain change is picked up
  automatically (the JWKS cache is keyed by team domain), no redeploy
  required.

## Wiping data

There is no single "wipe everything" button; wiping is a combination of
disconnecting through the admin UI (which does the safe parts - revoking
what can be revoked upstream, clearing the FHIR cache, soft-deleting the
health system) and, for a full reset, operating on D1 directly:

```sh
npx wrangler d1 execute healthy --remote --command "DELETE FROM fhir_cache"
npx wrangler d1 execute healthy --remote --command "DELETE FROM calendar_events"
npx wrangler d1 execute healthy --remote --command "DELETE FROM connections"
npx wrangler d1 execute healthy --remote --command "DELETE FROM mcp_audit"
```

A few things this does **not** do, worth knowing before you rely on it:

- **The change log (`item_changes`) is never pruned.** It grows by one row
  per detected change. A steady climb of `changes` in the
  `fhir_cache.upserted` log line across refreshes with nothing new upstream
  means an organisation is rewriting content (or a normalizer changed without
  a `CHANGE_DIGEST_REVISION` bump): look before it bloats.
- **It does not reset the change registry** (`item_registry`, `item_changes`,
  `item_tracking`), which outlives the cache on purpose: a refresh after
  clearing `fhir_cache` reports nothing as new. To start change tracking over
  (everything already stored becomes the new baseline, with no first-seen
  time), delete those three tables' rows too; the next successful pass of
  each source then re-registers silently. Deleting a health system removes its
  rows by cascade.
- **It does not touch Health Connect data.** A paired phone's records live in
  the `hc_*` tables, hanging off `devices`. Remove them from the **Phone** page
  (**Delete phone and data**), which deletes in slices; a bare `DELETE` over a phone's history is
  too large for D1 to finish in one statement.
- **`google_account` is a seeded singleton row** (`CHECK (id = 1)`) that
  the code assumes always exists. Reset it with an `UPDATE` back to
  `status = 'disconnected'` rather than deleting the row - deleting it
  leaves the app in a state nothing else writes it back from.
- **Deleting `calendar_events` does not touch Google Calendar itself.**
  The rows are this app's own bookkeeping; the events they describe, ghosts
  included, stay on the calendar. The sync re-pairs with them on the next
  run via `extendedProperties.private.key` on the Google event, so clearing
  the table is closer to "forget what we know" than "undo the sync."
- **MCP grants live in Workers KV (`OAUTH_KV`), not in D1.** Wiping D1 does
  not revoke any connected MCP client; use the **Revoke** button per grant
  in the admin UI, or delete the whole KV namespace if you are
  decommissioning the deployment entirely. **(verify: there is no bulk
  "revoke every grant" endpoint today.)**
- The D1 database name `healthy` is hard-coded in the `migrate:*` npm
  scripts as well as in `worker/wrangler.jsonc`; if you renamed the database, the
  scripts (and the commands above) need the new name too.

To decommission a deployment entirely: disconnect every health system and
Google from the admin UI, revoke every MCP grant, then delete the D1
database and the KV namespace from the Cloudflare dashboard or with
`wrangler d1 delete` / `wrangler kv namespace delete`.

## Log fields and redaction

Logs are structured JSON lines (`worker/src/lib/log.ts`), one object per line.
Redaction is applied to every field on every line and is a safety net, not
the primary control - the actual guarantee is that call sites are written,
and tested, to never pass clinical content, health system names, or credentials
to the logger in the first place:

- Any key that looks credential-shaped (containing `token`, `secret`,
  `password`, `authorization`, `cookie`, `refresh`, `verifier`, `api key`,
  or `private`, case-insensitively) is replaced with `[redacted]`.
- The keys `code`, `state`, `authCode`, `codeVerifier`, and `nonce` are
  redacted on an exact match - this is why a field describing a database
  row's own state is always named something like `eventState`, never
  `state`, elsewhere in the codebase.
- Any string containing a `Bearer <token>` or `Basic <token>` has the
  token portion redacted.
- Any whitespace-delimited token containing `@` is replaced with `[email]`.
- Any opaque-looking string 32 characters or longer, dots included (the shape of a token
  or an id) is collapsed to `[opaque:<length>]`.
- Anything nested more than six levels deep becomes `[deep]`, which both
  caps the cost of an accidentally-logged resource and makes a
  self-referential object safe to pass.
