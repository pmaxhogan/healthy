/**
What the tools are allowed to touch.

The tool layer is written against this interface and never against `Repos`,
`Env` or `fetch`. Two reasons, both about being able to prove things:

 - The surface is the audit. Anything a tool can reach is listed here, so
   "could a tool write to D1?" or "could a tool read a token?" is answered by
   reading one file rather than by trusting twenty.
 - Every tool becomes unit-testable in plain Node. The policy tests, the output
   shape tests and the "the audit row carries no content" test all run against
   an in-memory implementation of this interface, with no workerd and no D1.

`worker/src/mcp/deps-d1.ts` is the one real implementation.

Everything here reads, with two exceptions that are named as such: the audit
row, and {@link SyncControls}, the one way a tool can make this server act
(ask the sync engine for a run, or re-read the portal's messages). No tool
but `sync_health_systems` and `refresh_messages` touches the second.
*/

import type {
  ConnectionStatus,
  GoogleHealthDay,
  GoogleHealthExtent,
  GoogleHealthSyncRow,
  HealthSystemEnvironment,
  McpMessageRefreshEntry,
  McpMessageRefreshLimits,
  McpSyncKind,
  McpSyncRequestEntry,
  McpSyncRequestLimits,
  AlertRow,
  SyncFailureRow,
} from "../db/rows.ts";
import type { SyncWarning } from "../db/schemas.ts";
import type {
  PageGap,
  PortalDocument,
  PortalDocumentHandle,
  PortalDocumentKind,
  PortalMessage,
  PortalOrder,
  PortalReferral,
  PortalThread,
  PortalVisit,
} from "../ehr/mychart/index.ts";
import type { Logger } from "../lib/log.ts";
import type { PolicyRules } from "../policy/rules.ts";
import type { MessageRefreshResult } from "../sync/message-refresh-result.ts";
import type { PdfPageSummary } from "./document-text.ts";
import type { HcReads } from "./hc/reads.ts";
import type { DocumentFileKind } from "./portal-document-judge.ts";

/** Resource type the decoded text of a clinical document is cached under. */
export const BINARY_TEXT_TYPE = "_binary_text";

/** How long a decoded document body stays in the cache. */
export const BINARY_TEXT_TTL_MS = 30 * 24 * 3600 * 1000;

/** A connected (or connectable) health system, as the MCP sees it. */
export interface HealthSystemInfo {
  id: string;
  /** What every item is tagged with. Never an id in the model-facing output. */
  displayName: string;
  environment: HealthSystemEnvironment;
  portalUrl: string | null;
  /** `health_systems.config_json.enabled`: sync on/off without disconnecting. */
  enabled: boolean;
  status: ConnectionStatus | "not_connected";
  /** Unix seconds, or null when it has never happened. */
  lastSyncAt: number | null;
  lastFullRefreshAt: number | null;
  lastErrorCode: string | null;
  needsReauthSince: number | null;
  /**
  The patient-portal account, when the health system has one. Its health is its
  own: a portal-only health system has no FHIR connection at all (`status` is
  `not_connected`) while its portal syncs fine, and a FHIR connection that needs
  re-authorising says nothing about the portal session.
  */
  portal: PortalAccountInfo | null;
}

/** A health system's patient-portal account, as the coverage and status tools read it. */
export interface PortalAccountInfo {
  /** `portal_accounts.session_state`. */
  state: "none" | "active" | "needs_reauth";
  /**
  Whether a login is stored for it. A fact about the row and nothing more:
  the login itself is sealed and no tool can reach it.
  */
  hasCredentials: boolean;
  /** Unix seconds the portal last answered a signed-in read (or a sign-in completed). */
  lastOkAt: number | null;
  lastErrorCode: string | null;
  needsReauthSince: number | null;
}

/**
When an item was first seen and last changed, from the change registry
(`worker/src/db/repos/item-changes.ts`), in unix seconds. `firstSeenAt` null
means the item was already there when tracking began for its (health system,
type) -- coverage's `trackingSince` says when that was -- never "unknown".
*/
export interface ItemStamps {
  firstSeenAt: number | null;
  lastChangedAt: number | null;
}

/** What every stored item carries for the change registry. Never returned as such. */
interface Registered {
  /**
  The item's stored key (a keyed blind): what `item_changes.item_key` names.
  Only `get_changes` reads it, to find the item a change is about.
  */
  key?: string | undefined;
  /** Absent only from readers that predate the registry (test fakes). */
  stamps?: ItemStamps | undefined;
}

/** One row out of the FHIR read cache, with just the metadata a tool uses. */
export interface CachedRow extends Registered {
  resource: unknown;
  /** The organisation's own `meta.lastUpdated`, in unix seconds, if it gave one. */
  lastUpdated: number | null;
  fetchedAt: number;
}

/**
One visit the patient portal reported, as the portal pass last stored it.

`missing` is the calendar's ghost rule: a visit that stopped being returned
while it was still ahead. Treated as cancelled.
*/
export interface PortalVisitRecord extends Registered {
  visit: PortalVisit;
  missing: boolean;
  /**
  Still listed as far as the store knows, but the last read that could tell
  did not list it: one more such read marks it no longer listed (0027).
  Absent means false.
  */
  absencePending?: boolean;
  /** Unix seconds the portal pass last saw it. A stale copy loses cross-health system ties. */
  fetchedAt: number;
}

/**
One secure message the portal pass stored (`portal_messages`), opened.

`threadId` and `messageId` are keyed blinds of the thread's and the message's
content, the same for one message whichever portal it was read from;
`fingerprint` is the content digest two portals' copies are matched on (see
`worker/src/sync/message-dedupe.ts`). Never returned as such.
*/
export interface PortalMessageRecord extends Registered {
  threadId: string;
  messageId: string;
  fingerprint: string;
  thread: Omit<PortalThread, "messages">;
  message: PortalMessage;
  /**
  What is stored of each attachment's file, index-aligned with
  `message.attachments`. Absent means none of them has been looked up.
  */
  files?: MessageAttachmentFile[] | undefined;
  /** The portal's own organisation stopped listing it. */
  missing: boolean;
}

/**
Where one attachment's file stands (`portal_message_attachments`):

 - `stored`: fetched and sealed; `get_message_attachment` can read it.
 - `failed`: the portal would not serve it; `errorCode` says how. Tried again
   a day later.
 - `waiting_until_read`: on a message the portal still marks unread; fetched
   on the first portal pass after it has been read (fetching could mark it read).
 - `not_fetched`: not tried yet, or not a file the portal serves (a clinical
   reference, a link into another organisation's portal).
*/
type MessageAttachmentStatus = "stored" | "failed" | "waiting_until_read" | "not_fetched";

export interface MessageAttachmentFile {
  /** What `get_message_attachment` takes: a keyed blind, the same from either portal. */
  id: string;
  status: MessageAttachmentStatus;
  errorCode?: string | undefined;
  contentType?: string | undefined;
  /** Bytes. */
  size?: number | undefined;
}

/** How one health system's last Message Center read went. */
export interface PortalMessageSyncEntry {
  healthSystemId: string;
  lastAttemptAt: number;
  /** Unix seconds of the last successful read, or null when none has succeeded. */
  lastOkAt: number | null;
  /** Null when the last attempt succeeded. */
  lastErrorCode: string | null;
  /** False when that read could not prove it saw everything. */
  complete: boolean;
  /** Why it could not, by folder and reason code; empty when it could or none was recorded. */
  gaps: { folder: string; reason: string; count: number }[];
  /** True when the stored reasons could not be read: the read was partial and nothing more is known. */
  gapsUnreadable?: boolean;
  /** When change tracking began for these messages; null in baseline. Absent: not known. */
  trackingSince?: number | null | undefined;
}

/**
One item the portal pass stored from a list page (`portal_referrals`,
`portal_orders`, `portal_documents`), opened. `id` is the row's key: a keyed
blind of the health system and the item's identity, stable across runs.
*/
export interface PortalPageRecord<P> {
  id: string;
  item: P;
  /** A complete read of its list stopped returning it. */
  missing: boolean;
  /** False for a copy another organisation linked to the chart showed. */
  firstParty: boolean;
  /** Unix seconds the stored copy last changed. */
  changedAt: number;
  /** From the change registry, by `id` (the stored key). Absent from readers that predate it. */
  stamps?: ItemStamps | undefined;
}

/** What `portalDocumentContent` is asked for (`worker/src/mcp/portal-document-fetch.ts`). */
export interface PortalDocumentFetchRequest {
  healthSystemId: string;
  /** The document's stored key: what `get_portal_documents` hands out as `id`. */
  documentKey: string;
  kind: PortalDocumentKind;
  /** The handles the list read stored: never re-read from the portal. */
  handle: PortalDocumentHandle;
  /**
  Set when the portal must not be asked (the portal is not signed in, or the
  owner's rules withhold what a fetch would be for): a stored file is still
  served, anything else answers `not_fetched` with this code and no request.
  */
  refuseFetch?: string | undefined;
}

export type PortalDocumentFetchResult =
  | {
      status: "stored";
      bytes: Uint8Array;
      kind: DocumentFileKind;
      /** Unix seconds the file was fetched. */
      fetchedAt: number;
      servedFrom: "store" | "portal";
    }
  | { status: "not_fetched"; code: string }
  | {
      status: "failed";
      code: string;
      /** Unix seconds the portal is asked again at the earliest. */
      retryAfter: number;
      /** True when this answer came from memory, with no request now. */
      remembered: boolean;
    };

/** Which list page a `PortalPageSyncEntry` describes. */
export type PortalPageName = "referrals" | "orders" | "documents";

/** How one health system's last read of one list page went. */
export interface PortalPageSyncEntry {
  healthSystemId: string;
  page: PortalPageName;
  lastAttemptAt: number;
  lastOkAt: number | null;
  /** Null when it succeeded; `portal_page_unsupported` when the portal has no such page. */
  lastErrorCode: string | null;
  /** False when the list could not be proven whole: nothing was marked missing from it. */
  complete: boolean;
  count: number;
  /** What is known to be absent, by part and reason code. */
  gaps: PageGap[];
}

/** Live row counts, for `get_health_summary` and the admin overview. */
export interface CacheCount {
  healthSystemId: string;
  resourceType: string;
  count: number;
}

/** Per-health system, per-resource-type freshness, for `get_sync_status`. */
export interface SyncStatusEntry {
  healthSystemId: string;
  resourceType: string;
  lastFullAt: number | null;
  lastOk: boolean;
  lastErrorCode: string | null;
  warnings: SyncWarning[];
  /**
  Unix seconds change tracking began for this pair, null while it is in
  baseline. Absent: the reader does not know (coverage then leaves it out).
  */
  trackingSince?: number | null | undefined;
}

/** Which part of the change log to read: after a seq (exclusive), or since a time (inclusive). */
export interface ChangeLogQuery {
  afterSeq?: number | undefined;
  /** Unix seconds. */
  sinceAt?: number | undefined;
}

/** One detected change. No content: keys, a fixed-vocabulary kind and status, times. */
export interface ChangeLogEntry {
  seq: number;
  /** Unix seconds the sync detected it. */
  at: number;
  healthSystemId: string;
  /** A FHIR resource type, `portal_message` or `portal_visit`. */
  itemType: string;
  /** The item's stored key: matches the `key` its reader reports. */
  itemKey: string;
  kind: string;
  status: string | null;
  previousStatus: string | null;
}

export interface ChangeLog {
  entries: ChangeLogEntry[];
  /** The log's highest seq when it was read (0 when empty). */
  maxSeq: number;
}

export interface ChangeTrackingEntry {
  healthSystemId: string;
  itemType: string;
  /** Unix seconds. */
  trackingSince: number;
}

export interface DocumentTextRequest {
  healthSystemId: string;
  /**
  What `get_documents` reported as the document's `id`, or a Binary reference
  copied from one of its `attachments[].url` -- `Binary/<id>`, a bare Binary
  id, or an absolute URL ending in one. Either form resolves to the same
  document; see `parseDocumentTextId` in `mcp/document-text.ts`.
  */
  documentId: string;
  /**
  Also resolve a Binary that a cached DiagnosticReport's `presentedForm` names,
  not only one a DocumentReference names. Absent or false: DocumentReferences only.
  */
  reports?: boolean;
}

/**
Why a document could not be turned into text.

A discriminated result rather than a thrown error on purpose: the failures here
are ordinary answers ("that org's daily cap is spent", "that is a PDF"), and
routing them through exceptions would mean the tool layer had to re-derive a
stable code from an upstream message.
*/
export type DocumentTextFailure =
  | "cap_reached"
  | "not_found"
  | "unsupported"
  | "upstream"
  /** A PDF the reader could not open: damaged. Nothing was cached. */
  | "corrupt"
  /** A PDF page past what can safely be read. Nothing was cached. */
  | "too_large"
  /** The PDF reader failed in a way that is not the file's fault. Nothing was cached. */
  | "render_failed";

export type DocumentTextResult =
  | {
      ok: true;
      documentId: string;
      /**
      `DiagnosticReport` when `documentId` is a report's, whose `presentedForm`
      named the Binary. Absent for a DocumentReference, which is the usual case.
      */
      source?: "DiagnosticReport";
      contentType: string | null;
      text: string;
      /** A PDF's page count, when it could be opened; absent for every other format. */
      pageCount?: number;
      /** A PDF's pages, each with its length and whether it has any text; the words are in `text`. */
      pages?: PdfPageSummary[];
      /** A PDF that could not be read (`encrypted`) or has no text anywhere (`no_text_layer`). */
      code?: "encrypted" | "no_text_layer";
      /** True when the text came from the cache rather than from the organisation. */
      cached: boolean;
    }
  | {
      ok: false;
      reason: DocumentTextFailure;
      /**
      Set on a `not_found` that a caller can act on: whether the id looked like
      a Binary reference or a DocumentReference id, and a pointer back at
      `get_documents`. Never set for the other failure reasons, which already
      say everything there is to say.
      */
      detail?: string;
    };

/** One `mcp_audit` row. Metadata only -- there is nowhere to put content. */
export interface AuditRecord {
  tool: string;
  clientId: string | null;
  grantId: string | null;
  healthSystemIds: string[];
  resultCount: number;
  ok: boolean;
  errorCode: string | null;
  durationMs: number;
  /** Set when the caller passed a `jq` program. See {@link AuditJq}. */
  jq: AuditJq | null;
}

/**
What the audit row records about a `jq` program: a fingerprint, never the text.

A program can carry clinical content as a literal -- `select(.code | test("..."))`
names what the model was looking for -- and this table's invariant is that it
has nowhere to put content. The SHA-256 (of the UTF-8 program) still lets the
owner see that two calls ran the same filter, and match a program they are
shown elsewhere against the row.
*/
export interface AuditJq {
  sha256: string;
  /** In characters. */
  length: number;
  /** Items handed to the program. Null when it never ran (e.g. the tool failed first). */
  inputCount: number | null;
  /** Its output count (`matched`). Null when it failed or never ran. */
  outputCount: number | null;
}

/** Who is calling, taken from the OAuth grant. Null when the grant said nothing. */
export interface CallerIdentity {
  clientId: string | null;
  grantId: string | null;
}

/**
The door from a tool to the sync engine: what `sync_health_systems` needs to
decide whether a sync may be asked for, and to ask for it.

Deliberately narrow. It can start the three kinds of run the admin UI's own
buttons start, and the message refresh its "Refresh messages" button runs,
and nothing else: it cannot sign in to a patient portal, clear
a rate-limit backoff, refresh a token or change a setting, and it is handed
no credential, URL or portal identifier. Health system ids in, booleans and
instants out.
*/
export interface SyncControls {
  /**
  What the sync engine is doing now and when it next runs, for `get_sync_status`.
  `healthSystemIds` bounds whose queued refreshes count as running: the ones the
  caller may see.
  */
  activity(healthSystemIds: readonly string[]): Promise<SyncActivity>;
  /** Unix seconds a rate-limit backoff runs to, or null when none is set. */
  backoffUntil(): Promise<number | null>;
  /**
  True while any sync run is open -- the scheduled ones and the admin
  buttons' included -- or a calendar sync asked for here is still queued.
  */
  runInFlight(): Promise<boolean>;
  /** True while a full refresh is queued or running for this health system. */
  fullRefreshInFlight(healthSystemId: string): Promise<boolean>;
  /** True while a patient-portal sign-in is in progress for this health system. */
  portalSignInInFlight(healthSystemId: string): Promise<boolean>;
  /** Every health system's request history for one kind of sync. */
  history(kind: McpSyncKind): Promise<McpSyncRequestEntry[]>;
  /**
  Take the cooldown slot for one request, atomically. False means another
  request holds it; nothing was written and nothing may be started.
  */
  claim(healthSystemId: string, kind: McpSyncKind, limits: McpSyncRequestLimits): Promise<boolean>;
  /**
  Queue one calendar sync over these health systems. It never signs in to a
  portal. `started: false` means one was already queued.
  */
  startCalendarSync(
    healthSystemIds: readonly string[],
    options: { portalOnly: boolean },
  ): Promise<{ started: boolean }>;
  /** Queue a full refresh of one health system. `started: false`: already queued. */
  startFullRefresh(healthSystemId: string): Promise<{ started: boolean }>;
  /** One health system's message-refresh bucket as last stored; null when never used. */
  messageRefreshBucket(healthSystemId: string): Promise<McpMessageRefreshEntry | null>;
  /** Spend one message-refresh token, atomically. False: the bucket is empty. */
  takeMessageRefresh(healthSystemId: string, limits: McpMessageRefreshLimits): Promise<boolean>;
  /** Give back a token whose refresh never reached the portal. */
  refundMessageRefresh(healthSystemId: string, limits: McpMessageRefreshLimits): Promise<void>;
  /**
  Re-read one health system's patient-portal messages now, and wait for it.
  Never signs in; never throws. See `worker/src/sync/portal-messages-refresh.ts`.
  */
  refreshMessages(healthSystemId: string): Promise<MessageRefreshResult>;
}

/**
What the sync engine is doing, and when it next fires (both schedules are UTC).
Nothing from a record: booleans and instants.
*/
export interface SyncActivity {
  /**
  A full refresh is open (a `run_log` row) or queued for a health system the caller
  sees. Null when that could not be found out (a runner that did not answer) and no
  open run says yes: unknown, not "no".
  */
  refreshRunning: boolean | null;
  /** The same for a calendar sync (the hourly one, a manual one or a portal read). */
  calendarRunning: boolean | null;
  /** Unix seconds the oldest open run began, or null when none is open. */
  runningSince: number | null;
  /** Unix seconds the most recent run of any kind finished, or null when none has. */
  lastRunFinishedAt: number | null;
  /** Unix seconds the next hourly sync is due. */
  nextHourlyAt: number;
  /** Unix seconds the next full refresh is due. */
  nextFullRefreshAt: number;
  /**
  Unix seconds each cron schedule last started (`cron_heartbeats`), or null for
  one not seen since that table existed.
  */
  lastCronAt: {
    hourly: number | null;
    fullRefresh: number | null;
    portalKeepalive: number | null;
  };
}

/** One open alert: what is wrong and since when. `subject` is the alert's own key. */
export interface OpenAlertEntry {
  kind: AlertRow["kind"];
  /** `health_system:<id>`, `portal:<id>`, `google`, `sync` or `device:<id>`. */
  subject: string;
  /** The stable code it was opened with; null on a row older than that column. */
  reasonCode: string | null;
  /** Unix seconds. */
  openedAt: number;
}

/** One failing streak: a pass that has failed since it last worked. */
export interface FailingStreakEntry {
  /** As {@link OpenAlertEntry.subject}, minus `device`. */
  subject: string;
  check: SyncFailureRow["check_name"];
  failures: number;
  /** Unix seconds. */
  firstFailedAt: number;
  lastFailedAt: number;
  lastErrorCode: string;
}

/** What is not healthy right now, as the sync's own bookkeeping records it. */
export interface SyncHealth {
  alerts: OpenAlertEntry[];
  streaks: FailingStreakEntry[];
  /**
  The clinical search types whose last refresh pass failed, per health system:
  what coverage reports as `failed` (an `unsupported` type is not here).
  */
  failedSearches: { healthSystemId: string; resourceType: string }[];
}

export interface ToolDeps {
  readonly log: Logger;
  /** The OAuth client behind this session, for the audit row. */
  readonly caller: CallerIdentity;
  /**
  Called once at the start of every tool call, before anything is read.

  The real implementation drops its per-call caches here. It matters because a
  Durable Object session outlives a single call by design: without this, an
  exposure rule the owner added, or `mcp_enabled` being switched off, would not
  take effect until the client reconnected -- which is the opposite of what a
  kill switch is for.
  */
  beginCall(): void;
  /** Unix seconds. Injected so tests need no clock of their own. */
  now(): number;
  /** `settings.mcp_enabled`. False means every tool answers `mcp_disabled`. */
  mcpEnabled(): Promise<boolean>;
  /** The exposure deny-list, parsed. Resolved at most once per tool call. */
  rules(): Promise<PolicyRules>;
  /** Every health system that has not been soft-deleted, deny-list not yet applied. */
  healthSystems(): Promise<HealthSystemInfo[]>;
  /** Cached resources of one type for one health system, most recently updated first. */
  resources(healthSystemId: string, resourceType: string): Promise<CachedRow[]>;
  /**
  Only the cached resources of one type with these stored keys (`CachedRow.key`):
  what `get_changes` reads, so it opens the items that changed and nothing else.
  */
  resourcesByKey(
    healthSystemId: string,
    resourceType: string,
    keys: readonly string[],
  ): Promise<CachedRow[]>;
  /**
  The Practitioner / Location / Organization / PractitionerRole / Medication
  rows one health system's references resolve against, for `mapResolver`.
  */
  referencePool(healthSystemId: string): Promise<unknown[]>;
  /**
  The upcoming visits the patient-portal pass last stored for one health system
  (`portal_visits`), earliest first. Epic's FHIR view never returns a visit
  before it happens, so this is where `get_appointments` finds them.
  */
  portalVisits(healthSystemId: string): Promise<PortalVisitRecord[]>;
  /**
  Every secure message the portal pass stored for one health system
  (`portal_messages`), in no particular order. What `get_messages` answers from.
  */
  portalMessages(healthSystemId: string): Promise<PortalMessageRecord[]>;
  /** Every health system's last Message Center read, for `get_messages`' coverage. */
  portalMessageSync(): Promise<PortalMessageSyncEntry[]>;
  /** Open alerts and failing streaks, for `get_sync_status` and `list_health_systems`. */
  syncHealth(): Promise<SyncHealth>;
  /** The referrals the portal pass stored for one health system (`get_referrals`). */
  portalReferrals(healthSystemId: string): Promise<PortalPageRecord<PortalReferral>[]>;
  /** The upcoming orders it stored (`get_portal_orders`). */
  portalOrders(healthSystemId: string): Promise<PortalPageRecord<PortalOrder>[]>;
  /** The letters, documents and result scans it stored (`get_portal_documents`). */
  portalDocuments(healthSystemId: string): Promise<PortalPageRecord<PortalDocument>[]>;
  /** Every health system's last read of every list page, for those tools' coverage. */
  portalPageSync(): Promise<PortalPageSyncEntry[]>;
  /**
  Every stored document's fetch handles for one health system, by the document's
  `id`: what decides `fetchable` (`documentFetchRefusal`). Opened, never returned.
  */
  portalDocumentHandles(healthSystemId: string): Promise<Map<string, PortalDocumentHandle>>;
  /**
  One portal document's file: from `portal_document_files` with no request, or
  fetched now through the stored portal session (never a sign-in) and stored.
  With `get_document_text`, the only tool paths that reach an organisation at
  request time. See `worker/src/mcp/portal-document-fetch.ts`.
  */
  portalDocumentContent(request: PortalDocumentFetchRequest): Promise<PortalDocumentFetchResult>;
  /**
  One stored attachment's file, by the `id` a message item reported, from
  `portal_message_attachment_chunks`. Null when that health system holds no
  stored file under that id. Never talks to a portal.
  */
  portalAttachmentContent(healthSystemId: string, attachmentId: string): Promise<Uint8Array | null>;
  counts(): Promise<CacheCount[]>;
  syncStatus(): Promise<SyncStatusEntry[]>;
  /**
  The change log (`item_changes`) after a cursor or since a detection time,
  oldest first, with the log's highest seq read in the same snapshot. Only
  `get_changes` reads it.
  */
  changeLog(query: ChangeLogQuery): Promise<ChangeLog>;
  /** When change tracking began, per (health system, item type). */
  changeTracking(): Promise<ChangeTrackingEntry[]>;
  /**
  The zone the owner's days are counted in: the sealed `timezone` setting,
  or UTC when none is stored. What a Health Connect tool buckets by unless
  the caller passes `tz`.
  */
  timezone(): Promise<string>;
  /**
  The Health Connect store: paired phones, their sync bookkeeping, raw
  records and the rollups beside them. Read-only; see `./hc/reads.ts`.
  */
  readonly hc: HcReads;
  /** The Google Health store. Read-only; see `./tools/google-health.ts`. */
  readonly googleHealth: GoogleHealthReads;
  /**
  Decode one clinical document to text, fetching and caching the Binary if
  needed. With `portalDocumentContent`, the only tool paths that talk to an
  organisation at request time.
  */
  documentText(input: DocumentTextRequest): Promise<DocumentTextResult>;
  /**
  Asking the sync engine for a run. Only the two acting tools use it:
  `sync_health_systems` and `refresh_messages`.
  */
  readonly sync: SyncControls;
  /** Write the audit row. Never throws into the tool's own result. */
  recordAudit(entry: AuditRecord): Promise<void>;
  /** Drop audit rows past the one-year retention window. Sampled, not per call. */
  pruneAudit(): Promise<void>;
}

/** Where Google Health's state stands, for the tool's coverage. No value. */
export interface GoogleHealthState {
  /** The Google account's status: Google Health rides on its grant. */
  googleStatus: ConnectionStatus;
  /** The scopes the grant covers, as Google listed them. */
  scope: string | null;
  sync: GoogleHealthSyncRow[];
  extents: GoogleHealthExtent[];
}

interface GoogleHealthReads {
  /** The stored days of these metrics from `from` to `to`, both inclusive. */
  days(types: readonly string[], from: string, to: string): Promise<GoogleHealthDay[]>;
  state(): Promise<GoogleHealthState>;
}
