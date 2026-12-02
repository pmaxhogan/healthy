// Scaffolding for the MCP tool tests.
//
// The tools are written against `ToolDeps`, so the whole surface can be faked in
// memory: no workerd, no D1, no Durable Object, no network. What is under test is
// still the real thing -- the real `McpServer`, the real zod schemas, the real
// normalizers, the real policy filter -- reached over the SDK's in-memory
// transport exactly as a client would reach it over HTTP.
//
// Every resource below is synthetic. Nothing in this file (or any fixture) may
// come from a real record, and no real organisation is named.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { bucketLevel } from "../../../src/mcp/message-refresh.ts";
import { registerTools } from "../../../src/mcp/tools/index.ts";
import { EMPTY_RULES } from "../../../src/policy/rules.ts";

import { emptyHc, fakeHcReads } from "./hc-fake.ts";

import type {
  GoogleHealthDay,
  McpMessageRefreshEntry,
  McpSyncRequestEntry,
} from "../../../src/db/rows.ts";
import type {
  PortalDocument,
  PortalDocumentHandle,
  PortalOrder,
  PortalReferral,
} from "../../../src/ehr/mychart/index.ts";
import type { Logger } from "../../../src/lib/log.ts";
import type {
  AuditRecord,
  CacheCount,
  CachedRow,
  ChangeLogEntry,
  ChangeTrackingEntry,
  DocumentTextRequest,
  DocumentTextResult,
  GoogleHealthState,
  HealthSystemInfo,
  ItemStamps,
  PortalDocumentFetchRequest,
  PortalDocumentFetchResult,
  PortalMessageRecord,
  PortalMessageSyncEntry,
  PortalPageRecord,
  PortalPageSyncEntry,
  PortalVisitRecord,
  SyncActivity,
  SyncControls,
  SyncHealth,
  SyncStatusEntry,
  ToolDeps,
} from "../../../src/mcp/deps.ts";
import type { PolicyRules } from "../../../src/policy/rules.ts";
import type { MessageRefreshResult } from "../../../src/sync/message-refresh-result.ts";
import type { FakeHc } from "./hc-fake.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** 2026-06-01T00:00:00Z, in unix seconds. An arbitrary fixed "now". */
export const NOW = 1_780_272_000;

export const HEALTH_SYSTEM_A = "prov_a";
export const HEALTH_SYSTEM_B = "prov_b";
export const NAME_A = "Example Health";
export const NAME_B = "Other Clinic";

function healthSystem(id: string, displayName: string): HealthSystemInfo {
  return {
    id,
    displayName,
    environment: "sandbox",
    portalUrl: "https://portal.example.test",
    enabled: true,
    status: "connected",
    lastSyncAt: NOW - 3600,
    lastFullRefreshAt: NOW - 86_400,
    lastErrorCode: null,
    needsReauthSince: null,
    portal: {
      state: "active",
      hasCredentials: true,
      lastOkAt: NOW - 3600,
      lastErrorCode: null,
      needsReauthSince: null,
    },
  };
}

/**
The sync engine as `sync_health_systems` sees it, faked: what is in flight,
what has been asked for before, and a record of everything a call started.
*/
interface FakeSync {
  backoffUntil: number | null;
  runInFlight: boolean;
  fullRefreshInFlight: Set<string>;
  portalSignInInFlight: Set<string>;
  /** `mcp_sync_requests`, as rows. `claim` writes here under the real rule. */
  history: McpSyncRequestEntry[];
  /** What a start answers: false stands for "one was already queued". */
  startAnswers: boolean;
  /** Make every start throw, as a Durable Object that cannot be reached does. */
  startThrows: boolean;
  /** Every calendar sync queued, in order. */
  calendarStarts: { healthSystemIds: string[]; portalOnly: boolean }[];
  /** Every full refresh queued, by health system id, in order. */
  fullStarts: string[];
  /** `mcp_message_refreshes`, by health system id. `take` follows the repo's rule. */
  buckets: Map<string, McpMessageRefreshEntry>;
  /** What a message refresh answers. */
  refreshAnswer: MessageRefreshResult;
  /** Every message refresh run, by health system id, in order. */
  refreshes: string[];
  /** Make `activity` itself throw, as a sync engine that cannot be reached does. */
  activityThrows: boolean;
  /** What `activity` answers, before a queued refresh for a health system the caller sees is added. */
  activity: SyncActivity;
}

function emptySync(): FakeSync {
  return {
    backoffUntil: null,
    runInFlight: false,
    fullRefreshInFlight: new Set(),
    portalSignInInFlight: new Set(),
    history: [],
    startAnswers: true,
    startThrows: false,
    calendarStarts: [],
    fullStarts: [],
    buckets: new Map(),
    refreshAnswer: { outcome: "refreshed", threads: 3, messages: 7, written: 1, complete: true },
    refreshes: [],
    activityThrows: false,
    activity: {
      refreshRunning: false,
      calendarRunning: false,
      runningSince: null,
      lastRunFinishedAt: NOW - 600,
      // 2026-06-01T00:07:00Z and 2026-06-01T02:23:00Z, the first fires after NOW.
      nextHourlyAt: NOW + 7 * 60,
      nextFullRefreshAt: NOW + 2 * 3600 + 23 * 60,
      lastCronAt: { hourly: NOW - 53 * 60, fullRefresh: NOW - 97 * 60, portalKeepalive: NOW - 600 },
    },
  };
}

/** `SyncControls` over a {@link FakeSync}. The claim follows the repo's SQL rule. */
function fakeSyncControls(sync: FakeSync, now: () => number): SyncControls {
  const start = (): Promise<{ started: boolean }> =>
    sync.startThrows
      ? Promise.reject(new Error("unreachable"))
      : Promise.resolve({ started: sync.startAnswers });
  return {
    activity: (healthSystemIds) =>
      sync.activityThrows
        ? Promise.reject(new Error("unreachable"))
        : Promise.resolve({
            ...sync.activity,
            refreshRunning:
              sync.activity.refreshRunning === true ||
              healthSystemIds.some((id) => sync.fullRefreshInFlight.has(id)),
          }),
    backoffUntil: () => Promise.resolve(sync.backoffUntil),
    runInFlight: () => Promise.resolve(sync.runInFlight),
    fullRefreshInFlight: (id) => Promise.resolve(sync.fullRefreshInFlight.has(id)),
    portalSignInInFlight: (id) => Promise.resolve(sync.portalSignInInFlight.has(id)),
    // Copies, as rows read from D1 are: a later claim must not rewrite what an
    // earlier read returned.
    history: (kind) =>
      Promise.resolve(
        sync.history.filter((entry) => entry.kind === kind).map((entry) => ({ ...entry })),
      ),
    claim: (healthSystemId, kind, limits) => {
      const at = now();
      const day = Math.floor(at / 86_400);
      const entry = sync.history.find(
        (row) => row.healthSystemId === healthSystemId && row.kind === kind,
      );
      if (entry === undefined) {
        sync.history.push({ healthSystemId, kind, requestedAt: at, day, dayCount: 1 });
        return Promise.resolve(true);
      }
      const cooled = entry.requestedAt + limits.cooldownSeconds <= at;
      const underCap = entry.day !== day || entry.dayCount < limits.dailyLimit;
      if (!cooled || !underCap) return Promise.resolve(false);
      entry.dayCount = entry.day === day ? entry.dayCount + 1 : 1;
      entry.day = day;
      entry.requestedAt = at;
      return Promise.resolve(true);
    },
    startCalendarSync: (healthSystemIds, options) => {
      sync.calendarStarts.push({
        healthSystemIds: [...healthSystemIds],
        portalOnly: options.portalOnly,
      });
      return start();
    },
    startFullRefresh: (healthSystemId) => {
      sync.fullStarts.push(healthSystemId);
      return start();
    },
    messageRefreshBucket: (healthSystemId) => {
      const entry = sync.buckets.get(healthSystemId);
      return Promise.resolve(entry === undefined ? null : { ...entry });
    },
    takeMessageRefresh: (healthSystemId, limits) => {
      const at = now();
      const level = bucketLevel(sync.buckets.get(healthSystemId) ?? null, at, limits);
      if (level < 1) return Promise.resolve(false);
      sync.buckets.set(healthSystemId, { tokens: level - 1, updatedAt: at });
      return Promise.resolve(true);
    },
    refundMessageRefresh: (healthSystemId, limits) => {
      const entry = sync.buckets.get(healthSystemId);
      if (entry !== undefined) entry.tokens = Math.min(limits.capacity, entry.tokens + 1);
      return Promise.resolve();
    },
    refreshMessages: (healthSystemId) => {
      sync.refreshes.push(healthSystemId);
      return Promise.resolve(sync.refreshAnswer);
    },
  };
}

/** A resource pool for one health system, keyed `resourceType`. */
type Pool = Record<string, unknown[]>;

function poolA(): Pool {
  return {
    Patient: [
      {
        resourceType: "Patient",
        id: "pat-a",
        meta: { lastUpdated: "2026-05-01T00:00:00Z" },
        name: [{ family: "Person", given: ["Test"] }],
        birthDate: "1970-07-07",
        gender: "female",
        telecom: [{ system: "phone", value: "555-0100" }],
        address: [
          { city: "Testville", state: "TS", line: ["1 Nowhere Lane"], postalCode: "00000" },
        ],
      },
    ],
    Practitioner: [
      {
        resourceType: "Practitioner",
        id: "prac-1",
        name: [{ family: "Rivers", given: ["Ada"], prefix: ["Dr"] }],
      },
    ],
    Encounter: [
      {
        resourceType: "Encounter",
        id: "enc-future",
        meta: { lastUpdated: "2026-05-20T00:00:00Z" },
        status: "planned",
        class: { code: "AMB", display: "ambulatory" },
        type: [{ text: "Follow-up" }],
        period: { start: "2026-07-01T09:00:00Z", end: "2026-07-01T09:30:00Z" },
        participant: [{ individual: { reference: "Practitioner/prac-1" } }],
      },
      {
        resourceType: "Encounter",
        id: "enc-past",
        meta: { lastUpdated: "2026-03-03T00:00:00Z" },
        status: "finished",
        class: { code: "AMB", display: "ambulatory" },
        type: [{ text: "Annual physical" }],
        period: { start: "2026-03-02T10:00:00Z", end: "2026-03-02T10:45:00Z" },
      },
    ],
    Condition: [
      {
        resourceType: "Condition",
        id: "cond-1",
        meta: { lastUpdated: "2026-04-04T00:00:00Z" },
        category: [{ coding: [{ code: "problem-list-item" }] }],
        clinicalStatus: { coding: [{ code: "active" }] },
        code: { text: "Seasonal allergic rhinitis" },
        recordedDate: "2026-04-04T00:00:00Z",
      },
      {
        resourceType: "Condition",
        id: "cond-2",
        clinicalStatus: { coding: [{ code: "resolved" }] },
        code: { text: "Sprained ankle" },
        recordedDate: "2025-11-11T00:00:00Z",
      },
    ],
    MedicationRequest: [
      {
        resourceType: "MedicationRequest",
        id: "med-1",
        status: "active",
        intent: "order",
        authoredOn: "2026-05-05T00:00:00Z",
        medicationCodeableConcept: { text: "Cetirizine 10 mg" },
      },
      {
        resourceType: "MedicationRequest",
        id: "med-2",
        status: "completed",
        intent: "order",
        authoredOn: "2025-09-09T00:00:00Z",
        medicationCodeableConcept: { text: "Amoxicillin 500 mg" },
      },
    ],
    Observation: [
      {
        resourceType: "Observation",
        id: "obs-lab",
        status: "final",
        category: [{ coding: [{ code: "laboratory", display: "Laboratory" }] }],
        code: { text: "Hemoglobin A1c", coding: [{ code: "4548-4", system: "https://loinc.org" }] },
        valueQuantity: { value: 5.4, unit: "%" },
        effectiveDateTime: "2026-05-10T00:00:00Z",
      },
      {
        resourceType: "Observation",
        id: "obs-vital",
        status: "final",
        category: [{ coding: [{ code: "vital-signs", display: "Vital Signs" }] }],
        code: { text: "Blood pressure" },
        effectiveDateTime: "2026-05-11T00:00:00Z",
        component: [
          { code: { text: "Systolic" }, valueQuantity: { value: 118, unit: "mm[Hg]" } },
          { code: { text: "Diastolic" }, valueQuantity: { value: 74, unit: "mm[Hg]" } },
        ],
      },
      {
        resourceType: "Observation",
        id: "obs-social",
        status: "final",
        category: [{ coding: [{ code: "social-history" }] }],
        code: { text: "Tobacco smoking status" },
        valueCodeableConcept: { text: "Never smoker" },
        effectiveDateTime: "2026-01-20T00:00:00Z",
      },
    ],
    Coverage: [
      {
        resourceType: "Coverage",
        id: "cov-1",
        status: "active",
        payor: [{ display: "Example Insurer" }],
        type: { text: "PPO" },
        subscriberId: "SUB-12345",
      },
    ],
    DocumentReference: [
      {
        resourceType: "DocumentReference",
        id: "doc-1",
        status: "current",
        date: "2026-03-02T11:00:00Z",
        type: { text: "Progress note" },
        content: [{ attachment: { contentType: "text/html", url: "Binary/bin-1" } }],
      },
    ],
  };
}

function poolB(): Pool {
  return {
    Patient: [
      {
        resourceType: "Patient",
        id: "pat-b",
        name: [{ family: "Person", given: ["Test"] }],
        birthDate: "1970-07-07",
      },
    ],
    Condition: [
      {
        resourceType: "Condition",
        id: "cond-b",
        clinicalStatus: { coding: [{ code: "active" }] },
        code: { text: "Migraine without aura" },
        recordedDate: "2026-02-02T00:00:00Z",
      },
    ],
    Encounter: [
      {
        resourceType: "Encounter",
        id: "enc-b",
        status: "planned",
        class: { code: "AMB", display: "ambulatory" },
        type: [{ text: "Neurology consult" }],
        period: { start: "2026-08-15T14:00:00Z" },
      },
    ],
  };
}

export interface FakeState {
  enabled: boolean;
  rules: PolicyRules;
  healthSystems: HealthSystemInfo[];
  pools: Map<string, Pool>;
  /** What the portal pass stored, by health system id. Empty unless a test adds some. */
  portalVisits: Map<string, PortalVisitRecord[]>;
  /** What the portal pass stored of each health system's Message Center. */
  portalMessages: Map<string, PortalMessageRecord[]>;
  /** Stored attachment files by `<healthSystemId>:<attachmentId>`. */
  attachmentContent: Map<string, Uint8Array>;
  /** How each health system's last Message Center read went. */
  messageSync: PortalMessageSyncEntry[];
  /** What the portal pass stored of each health system's list pages. */
  portalReferrals: Map<string, PortalPageRecord<PortalReferral>[]>;
  portalOrders: Map<string, PortalPageRecord<PortalOrder>[]>;
  portalDocuments: Map<string, PortalPageRecord<PortalDocument>[]>;
  /** Each health system's stored document fetch handles, by document id. */
  documentHandles: Map<string, Map<string, PortalDocumentHandle>>;
  /** What `portalDocumentContent` answers. A test sets it; the default fails `internal`. */
  documentFetch: (request: PortalDocumentFetchRequest) => PortalDocumentFetchResult;
  /** Every `portalDocumentContent` request the tools made, in order. */
  documentFetches: PortalDocumentFetchRequest[];
  /** How each health system's last read of each list page went. */
  pageSync: PortalPageSyncEntry[];
  counts: CacheCount[];
  syncStatus: SyncStatusEntry[];
  /** The change log, oldest first. Empty unless a test adds some. */
  changes: ChangeLogEntry[];
  /** When change tracking began per (health system, item type). */
  tracking: ChangeTrackingEntry[];
  /** Change-registry stamps by a cached row's key (`<Type>/<id>`). Rows not here carry none. */
  stamps: Map<string, ItemStamps>;
  document: DocumentTextResult;
  /** Every `documentText` request the tools made, in order. */
  documentRequests: DocumentTextRequest[];
  /** The Health Connect store. No phone is paired unless a test adds one. */
  hc: FakeHc;
  /** What is not healthy right now: open alerts and failing streaks. Nothing unless a test adds some. */
  syncHealth: Omit<SyncHealth, "failedSearches"> & Partial<Pick<SyncHealth, "failedSearches">>;
  /** The Google Health store. Disconnected and empty unless a test fills it. */
  googleHealth: FakeGoogleHealth;
  /** The sync engine, as `sync_health_systems` sees it. Idle unless a test says. */
  sync: FakeSync;
  /** The clock every tool reads. A test moves it to let a cooldown pass. */
  now: number;
  /** Every audit row the tools wrote, in order. */
  audits: AuditRecord[];
  prunes: number;
  beginCalls: number;
}

export interface FakeOverrides {
  enabled?: boolean;
  rules?: PolicyRules;
  healthSystems?: HealthSystemInfo[];
  pools?: Map<string, Pool>;
  portalVisits?: Map<string, PortalVisitRecord[]>;
  portalMessages?: Map<string, PortalMessageRecord[]>;
  messageSync?: PortalMessageSyncEntry[];
  portalReferrals?: Map<string, PortalPageRecord<PortalReferral>[]>;
  portalOrders?: Map<string, PortalPageRecord<PortalOrder>[]>;
  portalDocuments?: Map<string, PortalPageRecord<PortalDocument>[]>;
  documentHandles?: Map<string, Map<string, PortalDocumentHandle>>;
  documentFetch?: (request: PortalDocumentFetchRequest) => PortalDocumentFetchResult;
  pageSync?: PortalPageSyncEntry[];
  document?: DocumentTextResult;
  hc?: FakeHc;
  googleHealth?: FakeGoogleHealth;
  syncHealth?: FakeState["syncHealth"];
}

/** The Google Health store as the tool reads it. */
interface FakeGoogleHealth {
  days: GoogleHealthDay[];
  state: GoogleHealthState;
}

/** The two-health system world every tool test starts from. */
export function fakeState(overrides: FakeOverrides = {}): FakeState {
  const pools =
    overrides.pools ??
    new Map([
      [HEALTH_SYSTEM_A, poolA()],
      [HEALTH_SYSTEM_B, poolB()],
    ]);
  const counts: CacheCount[] = [];
  for (const [healthSystemId, pool] of pools) {
    for (const [resourceType, resources] of Object.entries(pool)) {
      counts.push({ healthSystemId, resourceType, count: resources.length });
    }
  }
  return {
    enabled: overrides.enabled ?? true,
    rules: overrides.rules ?? EMPTY_RULES,
    healthSystems: overrides.healthSystems ?? [
      healthSystem(HEALTH_SYSTEM_A, NAME_A),
      healthSystem(HEALTH_SYSTEM_B, NAME_B),
    ],
    pools,
    portalVisits: overrides.portalVisits ?? new Map(),
    googleHealth: overrides.googleHealth ?? {
      days: [],
      state: { googleStatus: "disconnected", scope: null, sync: [], extents: [] },
    },
    portalMessages: overrides.portalMessages ?? new Map(),
    attachmentContent: new Map(),
    messageSync: overrides.messageSync ?? [],
    portalReferrals: overrides.portalReferrals ?? new Map(),
    portalOrders: overrides.portalOrders ?? new Map(),
    portalDocuments: overrides.portalDocuments ?? new Map(),
    documentHandles: overrides.documentHandles ?? new Map(),
    documentFetch:
      overrides.documentFetch ??
      ((): PortalDocumentFetchResult => ({
        status: "failed",
        code: "internal",
        retryAfter: 0,
        remembered: false,
      })),
    documentFetches: [],
    pageSync: overrides.pageSync ?? [],
    counts,
    syncStatus: [
      {
        healthSystemId: HEALTH_SYSTEM_A,
        resourceType: "Condition",
        // Three hours ago: inside one refresh cycle, so `ok` however the stale line moves.
        lastFullAt: NOW - 3 * 3600,
        lastOk: true,
        lastErrorCode: null,
        warnings: [{ code: "4119", count: 1 }],
      },
    ],
    changes: [],
    tracking: [],
    stamps: new Map(),
    document: overrides.document ?? {
      ok: true,
      documentId: "doc-1",
      contentType: "text/html",
      text: "Patient reports seasonal symptoms.",
      cached: false,
    },
    documentRequests: [],
    hc: overrides.hc ?? emptyHc(),
    syncHealth: overrides.syncHealth ?? { alerts: [], streaks: [], failedSearches: [] },
    sync: emptySync(),
    now: NOW,
    audits: [],
    prunes: 0,
    beginCalls: 0,
  };
}

function discard(): void {
  // Intentionally empty: the test logger's whole job is to drop the line.
}

/** A logger that drops every line. The tools' own logging is not under test. */
function silentLog(): Logger {
  const log: Logger = {
    debug: discard,
    info: discard,
    warn: discard,
    error: discard,
    time: async (_event, fn) => fn(),
    child: () => log,
  };
  return log;
}

/** One resource type out of a pool, read as an own property. */
function fromPool(pool: Pool | undefined, resourceType: string): unknown[] {
  if (pool === undefined || !Object.hasOwn(pool, resourceType)) return [];
  const found: unknown = Reflect.get(pool, resourceType);
  return Array.isArray(found) ? (found as unknown[]) : [];
}

/** The key a fake cached row is registered under. */
function keyOf(resourceType: string, resource: unknown): string {
  return `${resourceType}/${String((resource as { id?: unknown }).id)}`;
}

/** A `ToolDeps` over `state`. Mutate `state` between calls to change the world. */
export function fakeDeps(state: FakeState): ToolDeps {
  const rows = (healthSystemId: string, resourceType: string): CachedRow[] =>
    fromPool(state.pools.get(healthSystemId), resourceType).map((resource) => ({
      resource,
      lastUpdated: null,
      fetchedAt: NOW,
      // What the change registry would call it: `get_changes` joins on it.
      key: keyOf(resourceType, resource),
      stamps: state.stamps.get(keyOf(resourceType, resource)),
    }));

  return {
    log: silentLog(),
    caller: { clientId: "client-under-test", grantId: "grant-under-test" },
    beginCall: () => {
      state.beginCalls += 1;
    },
    now: () => state.now,
    sync: fakeSyncControls(state.sync, () => state.now),
    mcpEnabled: () => Promise.resolve(state.enabled),
    rules: () => Promise.resolve(state.rules),
    healthSystems: () => Promise.resolve(state.healthSystems),
    resources: (healthSystemId, resourceType) =>
      Promise.resolve(rows(healthSystemId, resourceType)),
    resourcesByKey: (healthSystemId, resourceType, keys) =>
      Promise.resolve(
        rows(healthSystemId, resourceType).filter(
          (row) => row.key !== undefined && keys.includes(row.key),
        ),
      ),
    referencePool: (healthSystemId) => {
      const pool = state.pools.get(healthSystemId);
      return Promise.resolve([
        ...fromPool(pool, "Practitioner"),
        ...fromPool(pool, "Location"),
        ...fromPool(pool, "Organization"),
      ]);
    },
    portalVisits: (healthSystemId) => Promise.resolve(state.portalVisits.get(healthSystemId) ?? []),
    portalMessages: (healthSystemId) =>
      Promise.resolve(state.portalMessages.get(healthSystemId) ?? []),
    portalMessageSync: () => Promise.resolve(state.messageSync),
    // A test that sets only alerts and streaks has no failed searches.
    syncHealth: () => Promise.resolve({ failedSearches: [], ...state.syncHealth }),
    portalReferrals: (healthSystemId) =>
      Promise.resolve(state.portalReferrals.get(healthSystemId) ?? []),
    portalOrders: (healthSystemId) => Promise.resolve(state.portalOrders.get(healthSystemId) ?? []),
    portalDocuments: (healthSystemId) =>
      Promise.resolve(state.portalDocuments.get(healthSystemId) ?? []),
    portalPageSync: () => Promise.resolve(state.pageSync),
    portalDocumentHandles: (healthSystemId) =>
      Promise.resolve(new Map(state.documentHandles.get(healthSystemId))),
    portalDocumentContent: (request) => {
      state.documentFetches.push(request);
      return Promise.resolve(state.documentFetch(request));
    },
    portalAttachmentContent: (healthSystemId, attachmentId) =>
      Promise.resolve(state.attachmentContent.get(`${healthSystemId}:${attachmentId}`) ?? null),
    counts: () => Promise.resolve(state.counts),
    syncStatus: () => Promise.resolve(state.syncStatus),
    changeLog: (query) => {
      const entries = state.changes.filter((entry) =>
        query.afterSeq === undefined
          ? entry.at >= (query.sinceAt ?? 0)
          : entry.seq > query.afterSeq,
      );
      const maxSeq = Math.max(0, ...state.changes.map((entry) => entry.seq));
      return Promise.resolve({ entries, maxSeq });
    },
    changeTracking: () => Promise.resolve(state.tracking),
    timezone: () => Promise.resolve(state.hc.timezone),
    hc: fakeHcReads(state.hc),
    googleHealth: {
      days: (types, from, to) =>
        Promise.resolve(
          state.googleHealth.days.filter(
            (day) => types.includes(day.dataType) && day.date >= from && day.date <= to,
          ),
        ),
      state: () => Promise.resolve(state.googleHealth.state),
    },
    documentText: (request) => {
      state.documentRequests.push(request);
      return Promise.resolve(state.document);
    },
    recordAudit: (entry) => {
      state.audits.push(entry);
      return Promise.resolve();
    },
    pruneAudit: () => {
      state.prunes += 1;
      return Promise.resolve();
    },
  };
}

/** A client connected to a real McpServer carrying the real tool registrations. */
export async function connectTools(deps: ToolDeps): Promise<Client> {
  const server = new McpServer({ name: "Healthy", version: "test" });
  registerTools(server, deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "test" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

export interface ToolAnswer {
  /** The serialised text block, exactly as a client receives it. */
  text: string;
  isError: boolean;
  items: Record<string, unknown>[];
  warnings: string[];
  truncated: boolean;
  /** How many items matched before `limit` (if any) was applied. */
  total: number;
  raw?: { resource: Record<string, unknown> }[];
  /** Present on an error answer. */
  error?: string;
  /** Present on any tool that named the resource types it covers. */
  coverage?: Record<string, unknown>[];
}

/** The one text block a tool answers with, or an empty string. */
function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

/**
The envelope, when there is one.

A schema rejection comes back as a protocol error rendered into the text block
rather than as this server's JSON envelope, so parsing has to be optional.
*/
function parseEnvelope(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Call a tool and parse the one text block it answers with. */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolAnswer> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = textOf(result);
  const parsed = parseEnvelope(text);
  return {
    text,
    isError: result.isError === true,
    items: (parsed.items ?? []) as Record<string, unknown>[],
    warnings: (parsed.warnings ?? []) as string[],
    truncated: parsed.truncated === true,
    total: typeof parsed.total === "number" ? parsed.total : 0,
    ...(parsed.raw !== undefined && { raw: parsed.raw as { resource: Record<string, unknown> }[] }),
    ...(typeof parsed.error === "string" && { error: parsed.error }),
    ...(parsed.coverage !== undefined && {
      coverage: parsed.coverage as Record<string, unknown>[],
    }),
  };
}
