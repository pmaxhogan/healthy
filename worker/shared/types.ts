/**
DTOs shared by the Worker's admin API (worker/src/api/**) and the Vue SPA (worker/ui/**).

Rules: nothing here carries ciphertext, tokens or clinical content. Rows are projected
into these shapes on the Worker side; the SPA never sees a raw D1 row.
*/

export type Vendor = "epic" | "modmed";
export type HealthSystemEnvironment = "prod" | "sandbox";
export type ConnectionStatus = "connected" | "needs_reauth" | "error" | "disconnected";
export type RunKind = "calendar" | "full" | "refresh" | "manual";
export type PolicyRuleType = "tool" | "resource" | "field" | "health_system";
export type MailKind = "otp" | "forward_verify" | "other";

/** Per-health system configuration, editable in the UI. */
export interface HealthSystemConfig {
  /** Title template with {visitType} {practitioner} {specialty} {orgShort} {org} {department} {apptTime}. */
  titleTemplate?: string;
  /** Google event colorId from the live palette. */
  colorId?: string;
  /** Minutes before the reported time the owner is expected to arrive. */
  arrivalOffsetMin?: number;
  /** Overrides keyed by visit type text (case-insensitive). */
  arrivalOffsetsByVisitType?: Record<string, number>;
  /** Short org label used by {orgShort}. */
  orgShort?: string;
  /** The organisation's id in Epic's developer portal; lets the client secret be derived. */
  epicOrgId?: string;
  /** Sync on/off without removing the connection. */
  enabled?: boolean;
}

/** Where a health system's client secret comes from: pasted in, derived from its organisation id, or nowhere yet. */
export type ClientSecretSource = "stored" | "derived" | "none";

export interface HealthSystemDto {
  id: string;
  vendor: Vendor;
  displayName: string;
  brandKey: string | null;
  fhirBaseUrl: string;
  portalUrl: string | null;
  environment: HealthSystemEnvironment;
  hasClientSecret: boolean;
  clientSecretSource: ClientSecretSource;
  config: HealthSystemConfig;
  connection: ConnectionDto | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectionDto {
  id: string;
  healthSystemId: string;
  status: ConnectionStatus;
  /** ISO; when the current access token expires. */
  accessExpiresAt: string | null;
  hasRefreshToken: boolean;
  scope: string | null;
  lastRefreshAt: string | null;
  lastSyncAt: string | null;
  lastFullRefreshAt: string | null;
  lastErrorCode: string | null;
  needsReauthSince: string | null;
  refreshFailures: number;
  /** Path (not absolute URL) the UI turns into the reconnect link. */
  reconnectPath: string;
}

export interface GoogleAccountDto {
  status: ConnectionStatus | "not_connected";
  /** Primary calendar id doubles as the account label; masked for display (e.g. "p...n@example.test"). */
  accountLabel: string | null;
  accessExpiresAt: string | null;
  lastRefreshAt: string | null;
  needsReauthSince: string | null;
  connectedAt: string | null;
  calendarId: string;
}

/** One Google Health metric as the admin UI shows it: bookkeeping, never a value. */
interface GoogleHealthTypeDto {
  /** This app's name for the metric (`DailyOxygenSaturation`, ...). */
  type: string;
  /** Whether the Google grant covers the scope this metric needs. */
  scopeGranted: boolean;
  /** Days stored. */
  days: number;
  firstDate: string | null;
  lastDate: string | null;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  /** Stable code of the last failed read, or null. */
  lastErrorCode: string | null;
  /** Whether its whole history has been read at least once. */
  historyRead: boolean;
}

/** The Google Health side of the Google grant. */
export interface GoogleHealthDto {
  /** The Google account's own status: Google Health rides on its grant. */
  googleStatus: GoogleAccountDto["status"];
  /** Whether the grant covers any Google Health scope. */
  granted: boolean;
  /** Where the owner goes to grant (or re-grant) the Google Health scopes. */
  connectPath: string;
  types: GoogleHealthTypeDto[];
}

export interface CalendarOptionDto {
  id: string;
  summary: string;
  primary: boolean;
  timeZone: string | null;
  backgroundColor: string | null;
}

export interface ColorOptionDto {
  id: string;
  background: string;
  foreground: string;
}

export interface SettingsDto {
  timezone: string | null;
  calendarId: string;
  defaultTitleTemplate: string;
  defaultColorId: string | null;
  ghostColorId: string;
  defaultArrivalOffsetMin: number;
  windowPastDays: number;
  syncBackoffUntil: string | null;
  mcpEnabled: boolean;
  /**
  Sign-in attempts one patient-portal account may make per UTC day.

  Editable so that live QA against a real portal can raise it for an afternoon;
  the default of three is chosen against the portal's own lockout, not against
  our convenience.
  */
  portalLoginAttemptLimit: number;
  /**
  Hours a paired phone may go without uploading before the `hc_upload_stale`
  alert opens (it closes itself on the next upload). Whole hours, 1 to 720.
  */
  hcUploadStaleHours: number;
  /**
  The patient-portal login shell's API path prefix, when the deployment needs
  one and discovery could not learn it on its own.

  Null for almost every deployment: the value normally comes out of discovery
  and is stored on the account's own endpoint instead. This is the fallback of
  last resort, and there is no admin UI for it today -- it is set directly in
  D1 for the rare account that needs it.
  */
  portalApiBasePath: string | null;
}

export type SettingsPatch = Partial<SettingsDto>;

/**
The sync engine's own working shape for a run in progress -- see
`worker/src/sync/run.ts` for why `errors` still names a health system here. None of that
survives being written to `run_log`, so it is `RunSummaryDto`, not this, that
`RunDto` actually carries.
*/
export interface RunSummary {
  healthSystems: number;
  encountersSeen: number;
  eventsInserted: number;
  eventsPatched: number;
  eventsGhosted: number;
  eventsRestored: number;
  resourcesCached: number;
  warnings: number;
  filteredView: boolean;
  backedOff: boolean;
  errors: { healthSystemId: string; code: string }[];
  /** Upcoming visits the patient-portal pass read, across every portal account. */
  portalVisits: number;
  /** Portal visits not calendared because a FHIR event already covers them. */
  portalSkipped: number;
  /** Secure messages the patient-portal pass read, across every portal account. */
  portalMessages: number;
  /**
  Stable codes from portal accounts that failed, and only codes.

  Deliberately *not* folded into `errors`: a portal session that needs the
  owner's attention is an expected state that can persist for days, and putting
  it in `errors` would mark every hourly run `ok = 0` and drown the failures
  that really are failures. The portal's own state machine
  (`portal_accounts.session_state`, plus the Trello card) is what escalates it.
  */
  portalErrors: string[];
}

/**
What `RunDto.summary` actually contains: the same counts as `RunSummary`, but
`errors` and `warningCodes` are the bare, stable codes `run_log.summary_json`
stores -- never a health system id, which is one join away from naming a health
system. `warnings` stays a count; `warningCodes` is the distinct codes behind
it, e.g. an Epic OperationOutcome code -- which, not how many.
*/
export interface RunSummaryDto extends Omit<RunSummary, "errors"> {
  errors: string[];
  /**
  `errors` again, each with what it was about: `health_system:<id>`, `google`
  or `sync` (the run itself). Empty on a run recorded before it existed.
  */
  errorSubjects: { subject: string; code: string }[];
  warningCodes: string[];
}

export interface RunDto {
  id: string;
  kind: RunKind;
  startedAt: string;
  finishedAt: string | null;
  ok: boolean | null;
  summary: RunSummaryDto | null;
}

export interface AlertDto {
  id: string;
  /**
  `reconnect`: something to sign in to again. `hc_parked`: a phone's uploads
  set aside. `sync_failing`: a sync that keeps failing though nothing needs
  signing in to. `cron_stale`: a schedule that stopped running or finishing.
  `hc_upload_stale`: a phone that stopped uploading. `mail_rejected`: a
  verification code the mail intake probably refused. `hc_stuck`: a phone's
  uploads that stopped being applied.
  */
  kind:
    | "reconnect"
    | "hc_parked"
    | "sync_failing"
    | "cron_stale"
    | "hc_upload_stale"
    | "mail_rejected"
    | "hc_stuck";
  subject: string;
  healthSystemId: string | null;
  trelloCardId: string | null;
  openedAt: string;
  resolvedAt: string | null;
  /** The stable error code the alert was opened with, when it recorded one. */
  reasonCode: string | null;
}

// ---------------------------------------------------------------------------
// The exposure policy
// ---------------------------------------------------------------------------

/**
What a `field` rule applies to, and what it does. Every scope column is
optional: all three absent is "every item of every tool".
*/
export interface FieldRuleSpec {
  /** `hide` removes the paths; `allow` puts back a field withheld by default. */
  effect: "hide" | "allow";
  /** Only this tool's answers, or null for every tool. */
  tool: string | null;
  /** Only items of this resource type, or null for every type. */
  resourceType: string | null;
  /** Only items from this health system (by id), or null for every health system. */
  healthSystemId: string | null;
  /** One or more paths in `worker/shared/policy-path.ts` syntax, e.g. `participants[].name`. */
  paths: string[];
}

export interface PolicyRuleDto {
  id: string;
  ruleType: PolicyRuleType;
  /**
  The tool name, resource type or health system id. For a `field` rule, a
  signature of `field` below (or a pre-0012 `ResourceType.path` string).
  */
  target: string;
  /** The structured `field` rule; null for the other kinds. */
  field: FieldRuleSpec | null;
  /** False when the owner switched the rule off; it then enforces nothing. */
  enabled: boolean;
  note: string | null;
  createdAt: string;
  /**
  True when the policy engine could make nothing of this rule.

  A stored rule that parses to nothing is the worst kind of wrong: the owner
  believes an exposure is denied and it is not. Only a malformed `field` rule
  (or a blank target) can land here -- a `tool`, `resource` or `health_system`
  target is taken literally. The admin UI shows a warning next to the row.
  */
  unparsed: boolean;
}

/**
The payload of `POST /api/mcp/policy`: a rule without its server-assigned parts.

Mirrors `policyRuleSchema` on the Worker side, which is strict -- an extra key is
a 400, and `note` must be absent rather than empty. A `field` rule carries
`field`; the other kinds carry `target`. (A `field` rule may still be sent as a
legacy `ResourceType.path` `target`, which is converted.)
*/
export interface CreatePolicyRuleRequest {
  ruleType: PolicyRuleType;
  target?: string | undefined;
  field?: FieldRuleSpec | undefined;
  /**
  `| undefined` explicitly, under `exactOptionalPropertyTypes`: this is the type
  the Worker's own parser produces for an absent optional field, and the route
  is typed against this interface so the two cannot drift.
  */
  note?: string | undefined;
  enabled?: boolean | undefined;
}

/** `PATCH /api/mcp/policy/:id`: any subset. `field` only on a `field` rule. */
export interface UpdatePolicyRuleRequest {
  enabled?: boolean | undefined;
  /** Null clears it. */
  note?: string | null | undefined;
  target?: string | undefined;
  field?: FieldRuleSpec | undefined;
}

/** One node of the policy field tree. Children come from `children` or `type`. */
export interface PolicyFieldNode {
  /** The key, or `stem[x]` for a FHIR choice type. */
  name: string;
  description?: string;
  /** The value is an array; the node's children describe each element. */
  array?: true;
  /** A datatype in {@link PolicySchemaDto.datatypes} to take children from. */
  type?: string;
  children?: PolicyFieldNode[];
  /** Structure below is not modelled: any deeper path is accepted. */
  open?: true;
  /** Withheld by default (`sensitive`); an `allow` rule puts it back. */
  sensitive?: true;
  /** For a `stem[x]` node: the concrete keys it covers. */
  choice?: string[];
}

export interface PolicyDatatypeDto {
  name: string;
  fields: PolicyFieldNode[];
}

/** One kind of object a tool answers with: a normalized item, a raw resource, a summary row. */
export interface PolicyShapeDto {
  id: string;
  label: string;
  /** The resource type it belongs to, or null for a tool-specific row. */
  resourceType: string | null;
  /**
  Every resource type a rule can be scoped to and still meet a row of this
  shape. A FHIR shape: its own type. A Health Connect shape: the `hc:<Type>`
  tags its rows can carry, plus the types whose joined or derived values
  appear in it (heart rate, on a night's row). Empty for a row no type reaches.
  The server always sends it; optional so an older cached schema still types.
  */
  resourceTypes?: string[];
  vocabulary: "normalized" | "raw";
  fields: PolicyFieldNode[];
}

export interface PolicyToolShapesDto {
  name: string;
  /** Ids of every {@link PolicyShapeDto} this tool can put in its answer. */
  shapes: string[];
}

/** `GET /api/mcp/policy/schema`: everything the rule builder's field picker draws from. */
export interface PolicySchemaDto {
  datatypes: PolicyDatatypeDto[];
  shapes: PolicyShapeDto[];
  resourceTypes: string[];
  tools: PolicyToolShapesDto[];
}

/** Which sample a structure or preview request reads: one tool's real answer. */
export interface PolicySampleRequest {
  tool: string;
  /** Keep only items of this resource type. */
  resourceType?: string | undefined;
}

/** One key seen in the owner's cached data. Names only -- never a value. */
export interface PolicyKeyNode {
  name: string;
  array?: true;
  children?: PolicyKeyNode[];
}

/** `POST /api/mcp/policy/structure`: the key structure of one tool's real answer. */
export interface PolicyStructureDto {
  tool: string;
  /** How many items the structure was read from. */
  items: number;
  /** Keys of the answer's items. */
  item: PolicyKeyNode[];
  /** Keys of the raw FHIR resources behind them, when the tool offers `raw`. */
  raw: PolicyKeyNode[];
}

/**
`POST /api/mcp/policy/preview`: a draft rule, run over every tool its scope
can reach (or only `tool`, when given) in one request.
*/
export interface PolicyPreviewRequest {
  field: FieldRuleSpec;
  /** Only this tool. Omitted: every tool the draft's scope can reach. */
  tool?: string | undefined;
  /** Keep only items of this resource type. */
  resourceType?: string | undefined;
}

/** One item before and after the draft rule, and its raw resource when there is one. */
interface PolicyPreviewSample {
  before: unknown;
  after: unknown;
  rawBefore?: unknown;
  rawAfter?: unknown;
}

/** The preview for every candidate tool, in `TOOL_NAMES` order. */
export interface PolicyPreviewDto {
  tools: PolicyToolPreviewDto[];
}

/** One tool's answer, before and after a draft rule. */
export interface PolicyToolPreviewDto {
  tool: string;
  /** Items in the sample answer. */
  total: number;
  /** How many of them the draft rule changes. */
  affected: number;
  /** The first item it changes -- or the first item, when it changes none. */
  sample: PolicyPreviewSample | null;
  /** The warnings the rule would add to the answer. */
  warnings: string[];
  /**
  True when the sample is a made-up example rather than the owner's data:
  `get_document_text` cannot be sampled without spending a metered request.
  */
  synthetic: boolean;
}

export interface McpGrantDto {
  id: string;
  clientId: string;
  clientName: string | null;
  scope: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

export interface McpAuditDto {
  id: string;
  ts: string;
  clientId: string;
  tool: string;
  healthSystemIds: string[];
  resultCount: number;
  ok: boolean;
  errorCode: string | null;
  durationMs: number;
  /**
  The call's `jq` program, when it had one: a SHA-256 and a length, never the
  text, and how many items went into and came out of it (null when it failed).
  */
  jq: McpAuditJqDto | null;
}

export interface McpAuditJqDto {
  sha256: string;
  length: number;
  inputCount: number | null;
  outputCount: number | null;
}

export interface McpToolInfoDto {
  name: string;
  description: string;
  resourceTypes: string[];
}

/**
One tool's real, live input schema -- draft-07 JSON Schema, generated from the
same zod schema the MCP server validates arguments against. Backs the admin
console's "Try a tool" panel: the tool picker's descriptions and the argument
editor's skeleton and live validation all come from this, not from the
hand-maintained {@link McpToolInfoDto} list (which has no schema to give).
*/
export interface McpToolSchemaDto {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
`POST /api/mcp/tools/:name/call`.

The whole point is transparency: the exact arguments sent and the exact answer
the tool gave, so the owner can see what an MCP client would see. `result.data`
is the tool's JSON envelope (`{ items, warnings, truncated, ... }` on success, or
`{ error, message }` on a tool-level failure such as `policy_denied`) -- both
shapes are valid outcomes of a call that reached the tool, which is why they
share one 200 response rather than one being an HTTP error. A request that never
reached the tool at all (an unknown name, arguments that fail the input schema)
is a 4xx `ApiError` instead; see `worker/src/api/routes/mcp.ts`.
*/
export interface McpToolCallResponse {
  request: {
    name: string;
    arguments: Record<string, unknown>;
  };
  result: {
    isError: boolean;
    data: unknown;
  };
  durationMs: number;
}

export interface OverviewDto {
  healthSystems: HealthSystemDto[];
  google: GoogleAccountDto;
  openAlerts: AlertDto[];
  lastRuns: RunDto[];
  /** Counts of cached FHIR resources per type per health system; numbers only. */
  cacheCounts: { healthSystemId: string; resourceType: string; count: number }[];
  calendarEvents: { active: number; ghost: number };
  mcp: { enabled: boolean; grants: number; auditLast24h: number; policyRules: number };
  settings: SettingsDto;
}

export interface BrandDto {
  id: string;
  name: string;
  aliases: string[];
  fhirBaseUrl: string;
  portalUrl: string | null;
  locations: string[];
}

export interface CreateHealthSystemRequest {
  /** Absent means Epic. */
  vendor?: Vendor;
  displayName: string;
  /** Either a brand id from /api/brands (Epic only) or a manual fhirBaseUrl (discovery is run either way). */
  brandId?: string;
  fhirBaseUrl?: string;
  portalUrl?: string;
  environment: HealthSystemEnvironment;
  /** The client secret the vendor issued for this organisation; write-only. */
  clientSecret?: string;
  config?: HealthSystemConfig;
}

export interface UpdateHealthSystemRequest {
  /**
  Where the health system points. Accepted only while it has no live
  connection: a connected one's cache and tokens belong to the old endpoint.
  */
  vendor?: Vendor;
  fhirBaseUrl?: string;
  displayName?: string;
  portalUrl?: string | null;
  config?: HealthSystemConfig;
}

export interface SetHealthSystemSecretRequest {
  clientSecret: string;
}

/**
The 201 body of `POST /api/alerts/test`.

A Trello card id, not an alert id: the endpoint deliberately writes no `alerts`
row, because a test is not an alert and one there would make the dashboard's
open-alert count lie.
*/
export interface AlertTestResponse {
  cardId: string;
}

/**
`GET /health`, the one route an unauthenticated stranger can read.

Deliberately says nothing else: no version, no build, no connection count. Every
extra field would be information disclosure on a public endpoint.
*/
export interface HealthResponse {
  ok: true;
}

/**
One `mail_inbox` row, as the Mail admin page shows it.

`fromDomain` only -- never the full sender address, matching the page's own
design ("table of recent entries ... sender domain"). `pendingCode` and
`pendingUrl` are only ever non-null for `kind === "forward_verify"`: the
Worker never returns an 'otp' row's code over this API, even though the
value exists sealed in D1 -- see `worker/src/db/repos/mail-inbox.ts`.
*/
export interface MailInboxEntryDto {
  id: string;
  receivedAt: string;
  fromDomain: string;
  subject: string | null;
  kind: MailKind;
  consumedAt: string | null;
  expiresAt: string | null;
  rawSize: number;
  pendingCode: string | null;
  pendingUrl: string | null;
}

/** `GET /api/mail/settings` and the body of its `PUT`. */
export interface MailSettingsDto {
  /** Sender domains the inbound email handler accepts mail from. */
  allowlist: string[];
}

/** Health of a health system's portal session. Mirrors `portal_accounts.session_state`. */
export type PortalSessionState = "none" | "active" | "needs_reauth";

/**
How far a sign-in attempt got.

Two values, because the portal's own flow has two outcomes: the password was
enough, or it now wants a code that will arrive by email. The admin UI polls
for this and shows "waiting for the emailed code" on the second one.
*/
export type PortalSignInStatus = "signed_in" | "awaiting_code";

/**
One health system's portal account.

Write-only credentials: `hasCredentials` is the whole of what the UI learns
about the username and password, and nothing here reflects the cookie jar's
contents either -- a session cookie is as good as the password.
*/
export interface PortalAccountDto {
  healthSystemId: string;
  /** Origin only, as discovery settled on it. Null until it has been probed. */
  baseUrl: string | null;
  /** The prefix the portal is mounted under, with both slashes. */
  mountPath: string | null;
  /** True when both a username and a password are stored. */
  hasCredentials: boolean;
  /** True when a cookie jar is stored, whether or not it still works. */
  hasSession: boolean;
  /** True when an address to email a verification code to is stored. */
  hasMfaContact: boolean;
  /**
  True when the domain this account's verification codes come from is known.

  The domain itself is never reported -- it names the health system. What the
  card shows is that the binding exists: until it does, a code from any
  allowlisted sender is eligible for this account's sign-in.
  */
  hasOtpSender: boolean;
  state: PortalSessionState;
  lastLoginAt: string | null;
  lastOkAt: string | null;
  lastErrorCode: string | null;
  needsReauthSince: string | null;
  /** Sign-in attempts used today, against the daily cap. */
  loginAttemptsToday: number;
  updatedAt: string | null;
}

/**
What the repo's `setCredentials` takes, and what the CLI script writes.

`baseUrl` and `mountPath` are optional: the owner can save credentials against
an already-discovered endpoint, or supply the URL at the same time. The admin
API's own body is `PutPortalAccountRequest` below, which carries a mount
*hint* rather than a mount path -- the path is whatever discovery settles on.
*/
export interface SetPortalCredentialsRequest {
  username: string;
  password: string;
  baseUrl?: string | undefined;
  mountPath?: string | undefined;
  /**
  Where the portal should email a verification code, when its own login
  response does not say. Omitted leaves whatever is already stored alone;
  there is no way to clear it once set except storing a new value.
  */
  mfaContact?: string | undefined;
  /**
  The domain the portal's verification-code emails come from.

  Narrows which `mail_inbox` row may be claimed as this account's code.
  Omitted leaves whatever is already stored (or learned) alone.
  */
  otpSenderDomain?: string | undefined;
}

/**
The body of `PUT /api/health-systems/:id/portal`.

`baseUrl` is any URL on the portal's host; the handler keeps only its origin
and runs discovery from there. `mountHint` is a prefix the owner already knows
(`/MyChart/`), probed first. Both are optional once an endpoint is stored:
saving a new password against a known portal is the common case.
*/
export interface PutPortalAccountRequest {
  username: string;
  password: string;
  baseUrl?: string | undefined;
  mountHint?: string | undefined;
  /**
  Where the portal should email a verification code, when its own login
  response does not say. Optional, and left alone when omitted -- most
  deployments never need it.
  */
  mfaContact?: string | undefined;
  /**
  The domain the portal's verification-code emails come from, e.g. the part
  after the `@` of the sender.

  Optional: left alone when omitted, and learned from the first code the
  portal accepts when it has never been set. Setting it is what stops any
  other allowlisted sender's code from being claimed for this account.
  */
  otpSenderDomain?: string | undefined;
  /**
  The origin `POST .../portal/discover` reported, echoed back by the owner.

  Required. A discovery chain can follow a vanity alias to a different origin,
  and that origin is where the portal password is POSTed on every later
  sign-in -- so it is not something one unattended call may decide. The Worker
  refuses with `portal_origin_unconfirmed` when the origin it lands on is not
  this one.
  */
  confirmedOrigin: string;
  /**
  The `signInOrigin` discovery reported, echoed back by the owner, for a
  portal that signs in on a separate identity provider. When omitted, the
  provider already stored for this account is what the fresh probe has to
  match; a mismatch is `portal_origin_unconfirmed`, and the owner confirms the
  new one through discovery.
  */
  confirmedSignInOrigin?: string | undefined;
}

/**
The body of `POST /api/health-systems/:id/portal/discover`.

Deliberately carries no credential: this probes for a login page and stores
nothing at all, so the owner can be shown where the portal actually is before
anything is sealed against it.
*/
export interface PortalDiscoverRequest {
  /** Any URL on the portal's host. Only its origin is probed. */
  baseUrl: string;
  /** A mount prefix the owner already knows (`/MyChart/`), probed first. */
  mountHint?: string | undefined;
}

/**
What discovery found, and nothing more.

`origin` is the value the owner has to echo back as `confirmedOrigin` before
credentials are stored. `flavor` is which login application drives the
deployment, shown so "the portal moved" and "the portal changed how it signs
you in" do not look like the same thing.
*/
export interface PortalDiscoveryDto {
  origin: string;
  mountPath: string;
  flavor: string;
  /**
  Where the password is actually POSTed, when that is not `origin` itself:
  a ModMed practice signs in on a separate identity provider. Shown to the
  owner beside `origin` and echoed back as `confirmedSignInOrigin`.
  */
  signInOrigin?: string | undefined;
}

/**
How far the current (or last) sign-in attempt got.

Reported by `GET /api/health-systems/:id/portal` for the admin UI to poll while a
sign-in is in flight. It lives in the sign-in runner's own Durable Object
storage, not in D1: it is progress, and the durable answer is
`PortalAccountDto.state` plus `lastErrorCode`.

The phases are the portal's own flow. `awaiting_code` is the one that lasts --
the Worker has asked the portal to email a code and is waiting for it to
arrive in the inbox, which takes seconds to a couple of minutes.
*/
export type PortalSignInPhase =
  "idle" | "logging_in" | "awaiting_code" | "validating" | "signed_in" | "failed";

/**
What `POST /api/health-systems/:id/portal/messages` answers: one Message
Center read, done by the time this arrives. Counts and stable codes only.

`outcome` as `worker/src/sync/portal-messages-refresh.ts` reports it:
`refreshed`, `skipped` (nothing to read; `code` says why), `busy` (a sign-in
or another refresh holds the portal) or `failed` (`code` says why). The
counts are null unless it was `refreshed`.
*/
export interface PortalMessageRefreshDto {
  outcome: "refreshed" | "skipped" | "busy" | "failed";
  code: string | null;
  /** Messages the read found new or changed. */
  changed: number | null;
  threads: number | null;
  messages: number | null;
}

export interface PortalSignInState {
  phase: PortalSignInPhase;
  /**
  The stable failure code when `phase` is "failed", e.g. `portal_login_failed`.

  **Never the emailed verification code.** A one-time code is read from the
  inbox, handed straight to the portal and never leaves the Worker -- it is not
  in any DTO, any log line or any error body.
  */
  code: string | null;
  /** Unix seconds -- not an ISO instant, unlike the rest of this DTO. */
  startedAt: number | null;
  /** Unix seconds. Moves on every phase change, so a poller can show progress. */
  updatedAt: number | null;
}

/**
`GET /api/health-systems/:id/portal`: the stored account plus live sign-in progress.

Always answered, even for a health system that has never had a portal account: the
admin UI's portal card renders from this, so a missing row is a synthesized
default (`state: "none"`, everything else null) rather than a 404.
*/
export interface PortalAccountStatusDto extends PortalAccountDto {
  signIn: PortalSignInState;
  /**
  Upcoming visits currently tracked from this portal, as of the last time it
  answered. Null when it never has.
  */
  lastVisitCount: number | null;
}

/**
A paired phone, as `/api/phone/devices` shows it.

`active` (uploaded within the last 6 hours), `stale` (not for longer than
that), `revoked` (its token no longer works) or `never` (paired, nothing
uploaded yet). Instants are ISO; a device id is this app's own row id.
*/
export type DeviceStatus = "active" | "stale" | "revoked" | "never";

/** The phone's own sync report, as it last sent it. Every field is the phone's claim. */
export interface DeviceReportDto {
  batteryExempt: boolean | null;
  backgroundRead: boolean | null;
  historyRead: boolean | null;
  backfillComplete: boolean | null;
  /** Permission to read exercise routes (GPS), as the phone reports it. */
  exerciseRoutes: "granted" | "denied" | "unavailable" | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
}

export interface DeviceDto {
  id: string;
  name: string;
  status: DeviceStatus;
  createdAt: string;
  rotatedAt: string | null;
  revokedAt: string | null;
  lastSeenAt: string | null;
  lastUploadAt: string | null;
  appVersion: string | null;
  /** Batches accepted and not yet applied. */
  queue: { batches: number; bytes: number };
  /**
  Uploads that could not be applied and are being kept (the phone has moved
  past them, so the stored body is the only copy), with the distinct failing
  error codes from the ingest log.
  */
  parked: { batches: number; bytes: number; errorCodes: string[] };
  /** Rollup and summary rebuilds set aside because their source would not open. */
  parkedMarks: number;
  /** Null until the phone has sent a sync report. */
  report: DeviceReportDto | null;
  /**
  `typesDenied` are types the owner has not granted, which is a choice and not
  a fault. `typesBackfilled` counts granted types whose backfill has finished,
  so it is out of `typesGranted`.
  */
  totals: {
    recordCount: number;
    typesGranted: number;
    typesDenied: number;
    typesBackfilled: number;
  };
}

/**
The answer to minting or rotating a device's token.

`token` and `pairing` appear in this response and nowhere else, ever: only the
token's digest is stored. `pairing` is exactly the text the QR code encodes,
a JSON object `{"v":1,"url":"https://...","deviceId":"...","token":"..."}`.
*/
export interface PairedDeviceDto {
  device: DeviceDto;
  pairing: string;
}

export interface CreateDeviceRequest {
  name: string;
}

/** `POST /api/phone/devices/:id/wipe`: `confirm` must be the device's id. */
export interface WipeDeviceRequest {
  confirm: string;
}

/** `POST /api/phone/devices/:id/retry-failed`: how many parked uploads were put back in the queue. */
export interface RetryFailedResponse {
  requeued: number;
  /** Parked rebuild marks put back. */
  remarked: number;
}

/** `done: false` means more remains to delete: call again. */
export interface WipeDeviceResponse {
  done: boolean;
}

export type DeviceCoverageStatus = "ok" | "partial" | "stale" | "failed" | "never" | "unsupported";

/** One record type of one phone: what it may read, what is stored, how fresh. */
export interface DeviceCoverageRowDto {
  recordType: string;
  permission: "granted" | "denied" | "unavailable" | "unknown";
  recordCount: number;
  firstAt: string | null;
  lastAt: string | null;
  lastUploadAt: string | null;
  tokenAgeS: number | null;
  backlog: number | null;
  backfillComplete: boolean;
  /** The oldest instant the backfill has reached, when it reports one. */
  backfillOldestAt: string | null;
  status: DeviceCoverageStatus;
  /** Plain words for `unsupported`: "not permitted" or "not available on this phone". */
  notice: string | null;
  ageHours: number | null;
}

/** One uploaded batch. Counts and a stable code only. */
export interface DeviceIngestLogDto {
  receivedAt: string;
  appliedAt: string | null;
  status: "queued" | "applying" | "applied" | "failed";
  errorCode: string | null;
  upserts: number;
  deletes: number;
  rejected: number;
  applied: number;
  superseded: number;
  removed: number;
  bodyBytes: number;
  rawBytes: number;
  applyMs: number | null;
  /**
  What started the sync run the batch was uploaded in: a stable code
  (`periodic`, `alarm`, `manual`, `app_open`, `backfill`, ...). Null from a
  build of the app that does not say.
  */
  runTrigger: string | null;
  /** When that run began, by the phone's clock: the same for every batch of one run. */
  runStartedAt: string | null;
}

/** Which batches `GET /api/phone/devices/:id/ingest-log?state=` lists. */
export type DeviceIngestLogState = "finished" | "waiting";

/**
What became of one phone's uploads, as counts: `GET
/api/phone/devices/:id/ingest-summary`. `total` is every batch in the log,
which is what a listing of the newest few is "of".
*/
export interface DeviceIngestSummaryDto {
  total: number;
  queued: number;
  applying: number;
  applied: number;
  failed: number;
  /** Batches that could not be applied and are being kept. */
  parked: number;
  appliedLastHour: number;
  lastAppliedAt: string | null;
  /** Median apply time, in ms, of the newest `applySample` applied batches. */
  applyMsMedian: number | null;
  applySample: number;
}

export interface ApiError {
  error: string;
  message?: string;
  details?: Record<string, unknown>;
}

/** Header every state-changing /api request must carry (value "1"). */
export const CSRF_HEADER = "x-healthy-csrf";
/** Header the Worker sets on 401/403 responses that require re-authentication. */
export const AUTH_REQUIRED_HEADER = "x-healthy-auth";
