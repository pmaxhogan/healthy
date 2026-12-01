/**
What `get_changes` says about the window it answered for: which (health
system, type) pairs began tracking after it, which could not be checked
recently, when tracking began, and how coverage is summed up.

The answer to "nothing changed" is only worth something when the caller can
tell it from "nothing could be looked at", and that has to cost almost nothing
on a healthy record: a stateless daily assistant pays for every byte. So the
default answer carries only what needs attention, and `detail: "all"` gives
the exhaustive lists.

### The two window warnings

- `changes_window_before_tracking:<healthSystemId>:<type>`: the window begins
  before that pair's tracking began (`since`, or the window start a cursor
  carries), or the pair is still in baseline (no tracking row yet). Changes
  before tracking are never reported, so an empty answer proves nothing about
  that part of the window.
- `changes_window_gap:<healthSystemId>:<type>`: the pair could not be checked
  recently. Its last pass failed, or it has no successful pass, or its last
  successful pass is older than the source's own stale threshold (the one
  coverage turns `stale` at: `STALE_AFTER_SECONDS` for FHIR, six hours for
  portal messages, visits and the list pages) measured from now. The window start is not part
  of the rule: a change is logged when the sync DETECTS it, so what matters is
  whether the log is as current as a healthy sync keeps it, and a window
  shorter than the sync cadence (30 minutes against a four-hourly refresh)
  must not by itself say otherwise. For a window longer than the threshold
  this is the same as "older than the window start or stale".

A pair that was never read (no sync state, no portal) and a type the
organisation does not offer are in neither: coverage already says so.

### Collapse

When two or more pairs of one health system carry the same code, and every
pair of that health system the call covers carries it, one
`<code>:<healthSystemId>:*` stands for all of them. The `*` means every type
this call covers for that health system, not every type there is.

Pure: no bindings.
*/

import {
  PORTAL_DOCUMENT_TYPE,
  PORTAL_MESSAGE_TYPE,
  PORTAL_ORDER_TYPE,
  PORTAL_REFERRAL_TYPE,
  PORTAL_VISIT_TYPE,
} from "../db/item-vocabulary.ts";
import { UNSUPPORTED_ERROR_CODE } from "../sync/sync-state-codes.ts";

import { resourceTypeOfItem } from "./changes.ts";
import { STALE_AFTER_SECONDS } from "./coverage.ts";
import { MESSAGES_STALE_AFTER_SECONDS } from "./message-items.ts";
import { PAGES_STALE_AFTER_SECONDS } from "./portal-page-items.ts";
import { PORTAL_STALE_AFTER_SECONDS } from "./tools/appointments.ts";

import type { PolicyRules } from "../policy/rules.ts";
import type { CoverageEntry, CoverageStatus } from "./coverage.ts";
import type {
  ChangeTrackingEntry,
  HealthSystemInfo,
  PortalMessageSyncEntry,
  PortalPageName,
  PortalPageSyncEntry,
  SyncStatusEntry,
} from "./deps.ts";

const BEFORE_TRACKING_WARNING = "changes_window_before_tracking";
const GAP_WARNING = "changes_window_gap";

/** The coverage statuses that need no attention: nothing to fix, nothing missing. */
const QUIET_STATUSES: ReadonlySet<CoverageStatus> = new Set([
  "ok",
  "unsupported",
  "not_applicable",
]);

/** Coverage's own statuses, in the order a summary lists them. */
const STATUS_ORDER: readonly CoverageStatus[] = [
  "ok",
  "partial",
  "stale",
  "failed",
  "never",
  "unsupported",
  "not_applicable",
];

/** The entries that need attention: everything but ok, unsupported and not_applicable. */
export function problemCoverage(coverage: readonly CoverageEntry[]): CoverageEntry[] {
  return coverage.filter((entry) => !QUIET_STATUSES.has(entry.status));
}

/** How many coverage entries are in each status; a status nothing is in is left out. */
export function coverageSummary(coverage: readonly CoverageEntry[]): Record<string, number> {
  const counts = new Map<CoverageStatus, number>();
  for (const entry of coverage) counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1);
  return Object.fromEntries(
    STATUS_ORDER.filter((status) => counts.has(status)).map((status) => [
      status,
      counts.get(status) ?? 0,
    ]),
  );
}

/** Per (health system, type) the call covers and the policy does not hide: when tracking began. */
export function trackingList(
  healthSystems: readonly HealthSystemInfo[],
  types: readonly string[],
  rules: PolicyRules,
  tracking: readonly ChangeTrackingEntry[],
): Record<string, unknown>[] {
  const wanted = new Set(healthSystems.map((healthSystem) => healthSystem.id));
  const covered = new Set(types.filter((type) => !rules.resources.has(resourceTypeOfItem(type))));
  return tracking
    .filter((entry) => wanted.has(entry.healthSystemId) && covered.has(entry.itemType))
    .map((entry) => ({
      healthSystemId: entry.healthSystemId,
      type: entry.itemType,
      trackingSince: new Date(entry.trackingSince * 1000).toISOString(),
    }));
}

/** One pair as the window warnings and the tracking summary read it. */
interface Pair {
  healthSystemId: string;
  type: string;
  /** Unix seconds tracking began; null while the pair is in baseline. */
  trackingSince: number | null;
  /** Whether the pair has ever been read: only those can warn. */
  read: boolean;
  failed: boolean;
  lastOkAt: number | null;
  staleAfter: number;
}

export interface WindowInput {
  healthSystems: readonly HealthSystemInfo[];
  types: readonly string[];
  rules: PolicyRules;
  /** Unix seconds the window starts: `since`, or the cursor's window start. */
  windowStart: number;
  /** Unix seconds. */
  now: number;
  syncStatus: readonly SyncStatusEntry[];
  messageSync: readonly PortalMessageSyncEntry[];
  pageSync: readonly PortalPageSyncEntry[];
  tracking: readonly ChangeTrackingEntry[];
}

/** The portal list page each of their item types is read from. */
const PAGE_OF_TYPE: ReadonlyMap<string, PortalPageName> = new Map([
  [PORTAL_REFERRAL_TYPE, "referrals"],
  [PORTAL_ORDER_TYPE, "orders"],
  [PORTAL_DOCUMENT_TYPE, "documents"],
]);

/**
What a page's sync row says when the vendor's portal has no such page: never
read, not failed. (`portal_page_unavailable`, a page the portal keeps
answering with a web page, is a failure like any other: a gap.)
*/
const PAGE_ABSENT_CODES: ReadonlySet<string> = new Set(["portal_page_unsupported"]);

/** The state of one pair's source: what a pass found, and how old is too old. */
type Source = Pick<Pair, "read" | "failed" | "lastOkAt" | "staleAfter">;

const UNREAD: Source = { read: false, failed: false, lastOkAt: null, staleAfter: 0 };

function sourceOf(
  lookups: {
    states: ReadonlyMap<string, SyncStatusEntry>;
    messages: ReadonlyMap<string, PortalMessageSyncEntry>;
    pages: ReadonlyMap<string, PortalPageSyncEntry>;
  },
  healthSystem: HealthSystemInfo,
  type: string,
): Source {
  const page = PAGE_OF_TYPE.get(type);
  if (page !== undefined) {
    const sync = lookups.pages.get(`${healthSystem.id}\u{0}${page}`);
    return sync === undefined || PAGE_ABSENT_CODES.has(sync.lastErrorCode ?? "")
      ? UNREAD
      : {
          read: true,
          failed: sync.lastErrorCode !== null,
          lastOkAt: sync.lastOkAt,
          staleAfter: PAGES_STALE_AFTER_SECONDS,
        };
  }
  if (type === PORTAL_MESSAGE_TYPE) {
    const sync = lookups.messages.get(healthSystem.id);
    return sync === undefined
      ? UNREAD
      : {
          read: true,
          failed: sync.lastErrorCode !== null,
          lastOkAt: sync.lastOkAt,
          staleAfter: MESSAGES_STALE_AFTER_SECONDS,
        };
  }
  if (type === PORTAL_VISIT_TYPE) {
    const { portal } = healthSystem;
    return portal === null
      ? UNREAD
      : {
          read: true,
          failed: portal.state === "needs_reauth",
          lastOkAt: portal.lastOkAt,
          staleAfter: PORTAL_STALE_AFTER_SECONDS,
        };
  }
  const state = lookups.states.get(`${healthSystem.id}\u{0}${type}`);
  if (state === undefined || state.lastErrorCode === UNSUPPORTED_ERROR_CODE) return UNREAD;
  return {
    read: true,
    failed: !state.lastOk,
    lastOkAt: state.lastOk ? state.lastFullAt : null,
    staleAfter: STALE_AFTER_SECONDS,
  };
}

/** Every pair the call covers that has tracking, or has been read and is still in baseline. */
function pairsOf(input: WindowInput): Pair[] {
  const tracked = new Map(
    input.tracking.map((entry) => [
      `${entry.healthSystemId}\u{0}${entry.itemType}`,
      entry.trackingSince,
    ]),
  );
  const lookups = {
    states: new Map(
      input.syncStatus.map((state) => [`${state.healthSystemId}\u{0}${state.resourceType}`, state]),
    ),
    messages: new Map(input.messageSync.map((entry) => [entry.healthSystemId, entry])),
    pages: new Map(
      input.pageSync.map((entry) => [`${entry.healthSystemId}\u{0}${entry.page}`, entry]),
    ),
  };
  const out: Pair[] = [];
  for (const healthSystem of input.healthSystems) {
    for (const type of input.types) {
      if (input.rules.resources.has(resourceTypeOfItem(type))) continue;
      const source = sourceOf(lookups, healthSystem, type);
      const trackingSince = tracked.get(`${healthSystem.id}\u{0}${type}`) ?? null;
      if (trackingSince === null && !source.read) continue;
      out.push({ healthSystemId: healthSystem.id, type, trackingSince, ...source });
    }
  }
  return out;
}

/** Whether the window begins before tracking did, or tracking has not begun. */
function beforeTracking(pair: Pair, windowStart: number): boolean {
  return pair.trackingSince === null || pair.trackingSince > windowStart;
}

/** Whether the pair could not be checked recently: see the module comment. */
function gapped(pair: Pair, now: number): boolean {
  return pair.failed || pair.lastOkAt === null || now - pair.lastOkAt > pair.staleAfter;
}

function groupByHealthSystem(pairs: readonly Pair[]): Map<string, Pair[]> {
  const out = new Map<string, Pair[]>();
  // eslint-disable-next-line unicorn/prefer-group-by -- `Map.groupBy` is not in the ES2022 lib this Worker compiles against (see `mergeCoverage` in `worker/src/mcp/coverage.ts`).
  for (const pair of pairs) {
    const list = out.get(pair.healthSystemId) ?? [];
    list.push(pair);
    out.set(pair.healthSystemId, list);
  }
  return out;
}

/**
`<code>:<healthSystemId>:<type>` for each flagged pair, or one
`<code>:<healthSystemId>:*` for a health system whose every pair here is
flagged (and that has more than one).
*/
function collapsed(code: string, pairs: readonly Pair[], flagged: readonly Pair[]): string[] {
  const covered = groupByHealthSystem(pairs);
  const out: string[] = [];
  for (const [healthSystemId, mine] of groupByHealthSystem(flagged)) {
    const all = covered.get(healthSystemId)?.length ?? 0;
    if (mine.length > 1 && mine.length === all) out.push(`${code}:${healthSystemId}:*`);
    else out.push(...mine.map((pair) => `${code}:${healthSystemId}:${pair.type}`));
  }
  return out;
}

/** The window warnings for a call, collapsed. */
export function windowWarnings(input: WindowInput): string[] {
  const pairs = pairsOf(input).filter((pair) => pair.read);
  return [
    ...collapsed(
      BEFORE_TRACKING_WARNING,
      pairs,
      pairs.filter((pair) => beforeTracking(pair, input.windowStart)),
    ),
    ...collapsed(
      GAP_WARNING,
      pairs,
      pairs.filter((pair) => gapped(pair, input.now)),
    ),
  ];
}

/** Unix seconds as the ISO instant `trackingSince` is written in. */
function iso(instant: number): string {
  return new Date(instant * 1000).toISOString();
}

/** `trackingSince` of the default answer: the instant most pairs share, and the pairs that differ. */
export interface TrackingSummary {
  default: string | null;
  exceptions: { healthSystemId: string; type: string; trackingSince: string | null }[];
}

/**
The instant most pairs began tracking at (the earliest on a tie; null when no
pair has begun), and every pair that began at another instant or is still in
baseline (`trackingSince: null`: its changes are not being reported yet).
*/
export function trackingSummary(input: WindowInput): TrackingSummary {
  const pairs = pairsOf(input);
  const counts = new Map<number, number>();
  for (const pair of pairs) {
    if (pair.trackingSince === null) continue;
    counts.set(pair.trackingSince, (counts.get(pair.trackingSince) ?? 0) + 1);
  }
  let common: number | null = null;
  let best = 0;
  for (const [instant, count] of counts) {
    const better = common === null || count > best || (count === best && instant < common);
    if (!better) continue;
    common = instant;
    best = count;
  }
  return {
    default: common === null ? null : iso(common),
    exceptions: pairs
      .filter((pair) => pair.trackingSince === null || pair.trackingSince !== common)
      .map((pair) => ({
        healthSystemId: pair.healthSystemId,
        type: pair.type,
        trackingSince: pair.trackingSince === null ? null : iso(pair.trackingSince),
      })),
  };
}
