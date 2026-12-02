/**
One interface per table, matching the migrations under `worker/migrations/` column
for column.

These are the *raw* row shapes: snake_case, unix seconds as numbers, NULLable
columns as `| null`, and `_enc` columns still sealed. Repos are what turn them
into something the rest of the Worker should see -- nothing outside
`worker/src/db/**` should ever hold a `*_enc` string.

Kept free of Worker runtime types on purpose, so the unit tests can import it.
*/

// The one type imported rather than restated: a portal session's state is the
// same value in the column and in the DTO the admin UI reads, and two copies of
// it could drift into disagreeing about what the CHECK constraint allows.
import type { PortalSessionState } from "@shared/types.ts";

/** 'connected' | 'needs_reauth' | 'error' | 'disconnected' (CHECK-constrained). */
export type ConnectionStatus = "connected" | "needs_reauth" | "error" | "disconnected";
/** 'active' | 'ghost' (CHECK-constrained). */
export type CalendarEventState = "active" | "ghost";
/** Which cron or button produced a run. */
export type RunKind = "calendar" | "full" | "refresh" | "manual";
/** What an exposure rule denies. */
export type PolicyRuleType = "tool" | "resource" | "field" | "health_system";
/** Which Epic environment a health system points at. */
export type HealthSystemEnvironment = "prod" | "sandbox";
/** Which authorization flow an in-flight state belongs to. */
export type OAuthStateKind = "epic" | "google";
/** 'otp' | 'forward_verify' | 'other' (CHECK-constrained). */
export type MailKind = "otp" | "forward_verify" | "other";
/**
Where a calendar row came from.

Not CHECK-constrained: SQLite cannot add one to an existing table, so the
repos and the sync are what keep the domain honest.
*/
export type CalendarEventSource = "fhir" | "portal";

export interface SettingRow {
  key: string;
  value_json: string;
  updated_at: number;
}

/**
A health system's row as the repo hands it out: the identity columns opened.
The stored row is `HealthSystemDbRow`, where each of them is an `_enc` column.
*/
export interface HealthSystemRow {
  id: string;
  vendor: string;
  display_name: string;
  brand_key: string | null;
  fhir_base_url: string;
  portal_url: string | null;
  environment: HealthSystemEnvironment;
  client_secret_enc: string | null;
  config_json: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

/** The raw `health_systems` row (0009): the identity columns sealed in place. */
export interface HealthSystemDbRow extends Omit<
  HealthSystemRow,
  "display_name" | "fhir_base_url" | "brand_key" | "portal_url" | "config_json"
> {
  display_name_enc: string;
  fhir_base_url_enc: string;
  brand_key_enc: string | null;
  portal_url_enc: string | null;
  config_enc: string;
}

export interface ConnectionRow {
  id: string;
  health_system_id: string;
  patient_fhir_id_enc: string | null;
  access_token_enc: string | null;
  access_expires_at: number | null;
  refresh_token_enc: string | null;
  scope: string | null;
  status: ConnectionStatus;
  last_refresh_at: number | null;
  last_sync_at: number | null;
  last_full_refresh_at: number | null;
  last_error_code: string | null;
  needs_reauth_since: number | null;
  refresh_failures: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface GoogleAccountRow {
  id: number;
  email_enc: string | null;
  access_token_enc: string | null;
  access_expires_at: number | null;
  refresh_token_enc: string | null;
  scope: string | null;
  status: ConnectionStatus;
  last_refresh_at: number | null;
  needs_reauth_since: number | null;
  lease_owner: string | null;
  lease_expires_at: number | null;
  connected_at: number | null;
  updated_at: number;
}

export interface OAuthStateRow {
  state: string;
  kind: OAuthStateKind;
  health_system_id: string | null;
  code_verifier_enc: string;
  redirect_after: string | null;
  created_at: number;
  expires_at: number;
}

export interface FhirCacheRow {
  health_system_id: string;
  resource_type: string;
  resource_id: string;
  payload_enc: string;
  content_hash: string;
  last_updated: number | null;
  fetched_at: number;
  expires_at: number;
}

export interface FhirSyncStateRow {
  health_system_id: string;
  resource_type: string;
  last_full_at: number | null;
  /** 0 or 1: SQLite has no boolean. */
  last_ok: number;
  last_error_code: string | null;
  warnings_json: string;
}

/**
A `calendar_events` row as the repo hands it out: the stored row with
`detail_enc` opened.

The one row type in this file that is *not* the raw shape, because the sync
reads a row's start and calendar on every run and the raw columns no longer
hold them (0007). `start_at` and `calendar_id` here are the opened values;
`event_key`, `encounter_id` and `portal_csn` are the stored, blinded ones --
the sync only ever compares those, and blinds its own side to match. See
`worker/src/db/repos/calendar-events.ts`.
*/
export interface CalendarEventRow {
  /** `<healthSystemId>:<blind>` or `<healthSystemId>:csn:<blind>`. See `blindEventKey`. */
  event_key: string;
  health_system_id: string;
  /**
  The blinded upstream id: `blindResourceId(health_system, "Encounter", id)` for a
  FHIR row -- the same value `fhir_cache.resource_id` keys the Encounter by --
  or `blindCsn(health_system, csn)` for a portal row.
  */
  encounter_id: string;
  /** The real calendar id, opened from `detail_enc`. */
  calendar_id: string;
  google_event_id: string;
  fingerprint: string;
  state: CalendarEventState;
  /** The real start, opened from `detail_enc`. */
  start_at: number | null;
  first_seen_at: number;
  last_seen_at: number;
  ghosted_at: number | null;
  updated_at: number;
  /** Added by 0002_portal.sql; every pre-existing row reads 'fhir'. */
  source: CalendarEventSource;
  /** `blindCsn(health_system, csn)`, set only when `source` is 'portal'. */
  portal_csn: string | null;
  /**
  Keyed digest of the title Healthy last wrote to the event (0015), or null on
  a row no run has seeded yet. See `worker/src/sync/titles.ts`.
  */
  title_digest: string | null;
}

/**
The raw `calendar_events` row.

`calendar_id` is `blindCalendarId(...)`, and the real calendar id and start
live in `detail_enc`, sealed against `calendar_events.detail_enc.<google_event_id>`
(0007). There is no plaintext start column (0009).
*/
export interface CalendarEventDbRow extends Omit<CalendarEventRow, "calendar_id" | "start_at"> {
  calendar_id: string;
  /**
  Nullable in the schema: 0007 added it with `ADD COLUMN ... TEXT` and a
  backfill. A row the backfill missed, or one written by hand, has NULL here,
  and the repo skips it rather than failing every list that reaches it.
  */
  detail_enc: string | null;
}

export interface AlertRow {
  id: string;
  /**
  `reconnect`: a grant or session to renew. `hc_parked`: a phone's uploads set
  aside. `sync_failing`: a sync that keeps failing though nothing needs renewing.
  `cron_stale`: a schedule that stopped starting or finishing. `hc_upload_stale`:
  a phone that stopped uploading. `mail_rejected`: a verification code that
  probably bounced off the mail intake. `hc_stuck`: a phone's ingest runner that
  stopped making progress.
  */
  kind:
    | "reconnect"
    | "hc_parked"
    | "sync_failing"
    | "cron_stale"
    | "hc_upload_stale"
    | "mail_rejected"
    | "hc_stuck";
  /**
  'health_system:<id>', 'portal:<id>', 'google', 'sync', 'device:<id>',
  'cron:<schedule>', 'upload:<deviceId>', 'mail' or 'hc_runner:<deviceId>'.
  */
  subject: string;
  trello_card_id: string | null;
  opened_at: number;
  resolved_at: number | null;
  /** The stable error code the alert was opened with. Null on rows older than 0019. */
  reason_code: string | null;
}

/** One failing streak. See `worker/src/db/repos/sync-failures.ts`. */
export interface SyncFailureRow {
  /** An `alerts.subject`: 'health_system:<id>', 'portal:<id>', 'google' or 'sync'. */
  subject: string;
  /** Which pass of the subject is failing; they run on different schedules. */
  check_name:
    | "calendar"
    | "refresh"
    | "visits"
    | "messages"
    | "keepalive"
    | "google_health"
    | "alert_sweep"
    | "prune";
  /** Consecutive failed attempts. */
  failures: number;
  first_failed_at: number;
  last_failed_at: number;
  last_error_code: string;
}

export interface McpAuditRow {
  id: string;
  ts: number;
  client_id: string | null;
  grant_id: string | null;
  tool: string;
  health_systems_json: string;
  result_count: number;
  ok: number;
  error_code: string | null;
  duration_ms: number | null;
  /** 0011: the `jq` program's fingerprint and counts; all null without one. */
  jq_sha256: string | null;
  jq_length: number | null;
  jq_input_count: number | null;
  jq_output_count: number | null;
}

export interface McpPolicyRow {
  id: string;
  rule_type: PolicyRuleType;
  /**
  The tool name, resource type or health system id. For a `field` rule, a
  canonical signature of the columns below (so the same rule is not stored
  twice), or the legacy `ResourceType.path` string on a pre-0012 row.
  */
  target: string;
  note: string | null;
  created_at: number;
  /** 0012: 0 switches the rule off without deleting it. */
  enabled: number;
  /** 0012, `field` only: `hide`, or `allow` to put back a sensitive field. */
  effect: "hide" | "allow";
  /** 0012, `field` only: the tool the rule is limited to, or null for every tool. */
  scope_tool: string | null;
  /** 0012, `field` only: the resource type, or null for every type. */
  scope_resource: string | null;
  /** 0012, `field` only: the health system id, or null for every health system. */
  scope_health_system: string | null;
  /** 0012, `field` only: JSON array of path strings. Null on a legacy row. */
  paths_json: string | null;
}

export interface RunLogRow {
  id: string;
  kind: RunKind;
  started_at: number;
  finished_at: number | null;
  ok: number | null;
  summary_json: string;
}

/** Which sync an MCP client asked for (CHECK-constrained): see migration 0018. */
export type McpSyncKind = "ordinary" | "full" | "portal";

/** One (health system, kind of sync) pair's request history. Nothing personal. */
export interface McpSyncRequestRow {
  health_system_id: string;
  kind: McpSyncKind;
  requested_at: number;
  /** Whole UTC days since the epoch `day_count` belongs to. */
  day: number;
  day_count: number;
  client_id: string | null;
}

/**
What one (health system, kind) pair is held to. Here, beside the row, rather
than in the repo: the MCP tool layer reads these shapes and must not import
a module that touches D1.
*/
export interface McpSyncRequestLimits {
  /** Least seconds between two requests that are let through. */
  cooldownSeconds: number;
  /** Most requests let through in one UTC day. */
  dailyLimit: number;
}

/** A pair's stored history, as the tool reads it. */
export interface McpSyncRequestEntry {
  healthSystemId: string;
  kind: McpSyncKind;
  /** Unix seconds of the last request that was let through. */
  requestedAt: number;
  /** Whole UTC days since the epoch `dayCount` belongs to. */
  day: number;
  dayCount: number;
}

/** One health system's message-refresh token bucket (migration 0021). Nothing personal. */
export interface McpMessageRefreshRow {
  health_system_id: string;
  /** Tokens left as of `updated_at`; fractional, the refill is continuous. */
  tokens: number;
  updated_at: number;
  client_id: string | null;
}

/** What a message-refresh bucket is held to. Beside the row for the reason above. */
export interface McpMessageRefreshLimits {
  /** Most tokens the bucket holds: how many refreshes may be asked for at once. */
  capacity: number;
  /** Seconds to earn one token back. */
  refillSeconds: number;
}

/** A bucket as it was last stored. */
export interface McpMessageRefreshEntry {
  tokens: number;
  /** Unix seconds `tokens` was worked out at. */
  updatedAt: number;
}

export interface LoginAttemptRow {
  ip_hash: string;
  count: number;
  window_start: number;
}

export interface MailInboxRow {
  id: string;
  received_at: number;
  /**
  The sender address, sealed against `mail_inbox.from_addr_enc.<id>` (0005).

  For a forwarded portal message this is the health system's own sending
  address -- an organisation identity, and a value the sender chose. NULL on
  a row written before 0005 (none is left: 0007 purged their plaintext and
  0009 dropped the plaintext columns).
  */
  from_addr_enc: string | null;
  /** The subject, sealed against `mail_inbox.subject_enc.<id>` (0005). */
  subject_enc: string | null;
  kind: MailKind;
  code_enc: string | null;
  consumed_at: number | null;
  expires_at: number | null;
  raw_size: number;
}

/**
One portal account per health system (0002_portal.sql).

Four sealed columns, all bound to `portal_accounts.<column>.<healthSystemId>`.
`cookie_jar_enc` is a whole serialised cookie jar rather than one value: the
trust-this-device cookie inside it is what lets a later run skip the emailed
code, so it is exactly as sensitive as the password.
*/
export interface PortalAccountRow {
  health_system_id: string;
  /** Opened from `base_url_enc`. */
  base_url: string | null;
  mount_path: string | null;
  /**
  The whole discovery result, as the portal adapter's own JSON (0003).

  Opaque outside `worker/src/ehr/mychart/**`: it carries `baseUrl` and
  `mountPath`, which the db layer validates, plus whatever else the adapter
  needs to drive that deployment's login -- which varies, and is why this is
  one JSON column rather than a column per field. NULL on a row written before
  0003 or by the CLI script; the sign-in then falls back to the two columns
  above.
  */
  endpoint_json: string | null;
  username_enc: string | null;
  password_enc: string | null;
  /**
  Where the portal should email a verification code, when its own login
  response does not say (0004). NULL for every account that never needed it.
  */
  mfa_contact_enc: string | null;
  /**
  The domain this account's emailed verification codes come from (0005).

  What binds a `mail_inbox` claim to the health system that asked for the code:
  with it set, no other sender's row is eligible as this account's OTP. Set
  by the owner, or learned the first time a code is accepted by the portal.
  Sealed because a sending domain names the health system. NULL until either
  happens.
  */
  otp_sender_enc: string | null;
  cookie_jar_enc: string | null;
  session_state: PortalSessionState;
  last_login_at: number | null;
  last_ok_at: number | null;
  last_error_code: string | null;
  login_attempts_today: number;
  /** Whole UTC days since the epoch the counter above belongs to. */
  login_attempts_day: number | null;
  needs_reauth_since: number | null;
  updated_at: number;
  /**
  Emailed codes an unattended (scheduled) sign-in asked for today (0008).
  Resets by day comparison, exactly like `login_attempts_today`.
  */
  unattended_codes_today: number;
  /** Whole UTC days since the epoch the counter above belongs to. */
  unattended_codes_day: number | null;
  /** When the last of those codes was asked for. Unix seconds. */
  last_unattended_code_at: number | null;
}

/** The raw `portal_accounts` row (0009): the location columns sealed in place. */
export interface PortalAccountDbRow extends Omit<
  PortalAccountRow,
  "base_url" | "mount_path" | "endpoint_json"
> {
  base_url_enc: string | null;
  mount_path_enc: string | null;
  endpoint_enc: string | null;
}

/** A `portal_visits` row's lifecycle: see `worker/migrations/0006_portal_visits.sql`. */
export type PortalVisitState = "active" | "missing";

export interface PortalVisitRow {
  health_system_id: string;
  /** The portal's contact-serial number. Plaintext, like `calendar_events.portal_csn`. */
  csn: string;
  /** The parsed visit as JSON, sealed against `portal_visits.payload_enc.<healthSystemId>:<csn>`. */
  payload_enc: string;
  content_hash: string;
  /** The portal's own status word, from the fixed `PortalVisitStatus` vocabulary. */
  status: string;
  state: PortalVisitState;
  /** When a future visit first stopped being returned. Null while `active`. */
  missing_since: number | null;
  fetched_at: number;
  expires_at: number;
  /**
  Consecutive reads that could confirm an absence and did not list the visit
  (0027): 1 pending, 2 `missing` under that rule. A `missing` row at 0 was
  marked by the rule before it.
  */
  absent_reads: number;
}

/** A `portal_messages` row's lifecycle: see `worker/migrations/0013_portal_messages.sql`. */
type PortalMessageState = "active" | "missing";

export interface PortalMessageRow {
  health_system_id: string;
  /** Keyed blind of the health system and the message's content digest. */
  message_key: string;
  /** Keyed blind of the health system and the thread's content digest. */
  thread_key: string;
  /** The message and its thread, sealed against `portal_messages.payload_enc.<healthSystemId>:<message_key>`. */
  payload_enc: string;
  content_hash: string;
  state: PortalMessageState;
  /** When the portal's own organisation stopped listing it. Null while `active`. */
  missing_since: number | null;
  fetched_at: number;
}

export interface PortalMessageSyncRow {
  health_system_id: string;
  last_attempt_at: number;
  last_ok_at: number | null;
  last_error_code: string | null;
  complete: 0 | 1;
  threads: number;
  messages: number;
  /** JSON array of `{folder, reason, count}` (migration 0024); `[]` when complete. */
  gaps_json: string;
}

/** The patient-portal list pages kept by migration 0025. */
export type PortalPage = "referrals" | "orders" | "documents";

/** `portal_page_sync` (migration 0025). */
export interface PortalPageSyncRow {
  health_system_id: string;
  page: PortalPage;
  last_attempt_at: number;
  last_ok_at: number | null;
  last_error_code: string | null;
  complete: 0 | 1;
  count: number;
  gaps_json: string;
  documents_count: number | null;
  short_count: number | null;
  short_digest: string | null;
  short_since: number | null;
  short_passes: number;
  unparsed_since: number | null;
  unavailable_streak: number;
  unavailable_since: number | null;
}

/** `google_health_sync`: one metric's bookkeeping (migration 0022). */
export interface GoogleHealthSyncRow {
  data_type: string;
  last_attempt_at: number | null;
  last_ok_at: number | null;
  last_error_code: string | null;
  backfilled_at: number | null;
  /**
  A backfill walking back in windows has stored everything on or after this
  date (migration 0026); null when no walk is in progress.
  */
  backfill_before: string | null;
  updated_at: number;
}

/** One stored `google_health_daily` day, opened. */
export interface GoogleHealthDay {
  dataType: string;
  date: string;
  /** Unix second of the run that last wrote it. */
  fetchedAt: number;
  values: Readonly<Record<string, unknown>>;
}

/** What is stored of one Google Health metric: no value, only how much and over which dates. */
export interface GoogleHealthExtent {
  dataType: string;
  days: number;
  firstDate: string;
  lastDate: string;
}

/** `item_registry`: one item of the record ever seen (migration 0023). No content. */
export interface ItemRegistryRow {
  health_system_id: string;
  item_type: string;
  /** The source table's own stored key: a keyed blind. */
  item_key: string;
  /** The thread a message belongs to (its `thread_key`); null for anything ungrouped. */
  group_key: string | null;
  /** A short code from a fixed vocabulary, or null. */
  status: string | null;
  /** `<revision>:<keyed digest>`, or null until a pass has taken it. */
  change_digest: string | null;
  /** Null: already there when tracking began for its (health system, type). */
  first_seen_at: number | null;
  last_changed_at: number | null;
}

/** `item_changes`: one detected change, append-only (migration 0023). */
export interface ItemChangeRow {
  seq: number;
  /** When the sync detected it. Never a clinical date. */
  at: number;
  health_system_id: string;
  item_type: string;
  item_key: string;
  kind: string;
  status: string | null;
  previous_status: string | null;
}

/** `item_tracking`: when change tracking began for one (health system, type). */
export interface ItemTrackingRow {
  health_system_id: string;
  item_type: string;
  tracking_since: number;
}
