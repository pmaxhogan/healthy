/**
Telling "no data" apart from "we could not get it".

Every collection tool reads whatever the daily full refresh cached and never
touches a health system itself, so an empty `items` array is ambiguous on its
own: it means "this record has none of these", "the last refresh failed",
"this organisation was never asked" and "this organisation does not offer the
type" all the same way. `fhir_sync_state` already knows which of those is
true for every (health system, resource type) pair `worker/src/sync/full-refresh.ts`
attempts; this module turns that into the `coverage` array every tool answer
carries, so a caller can tell an absence from a gap without a second tool call.

Ordering of the checks in {@link statusOf} matters and mirrors how the data was
produced:

  1. `unsupported` -- the organisation's own CapabilityStatement does not
     offer this type. Not a failure of anything; see `UNSUPPORTED_ERROR_CODE`.
  2. `failed` -- the last attempt threw.
  3. `partial` -- the attempt succeeded overall, but one of several parameter
     sets (a `byCategory` search) was rejected; see `CATEGORY_REJECTED_PREFIX`.
  4. `stale` -- it succeeded, but longer ago than the refresh's own cadence
     allows for.
  5. `ok` -- everything else.
  6. `never` -- no row at all: the refresh has not reached this pair yet.

Apart from that chain, `not_applicable` is a source this health system does not
have at all (a health system with no patient portal has no portal messages).
It is decided by whoever builds the entry, never read from a sync row, carries a
`reason`, and counts like `unsupported`: not a gap, and never a warning.

Two invariants a test asserts on directly:

 - A resource type the exposure policy denies never produces a coverage
   entry, for any health system, at any status -- coverage must not reveal
   the shape of what a `resource` deny rule hides any more than the items
   themselves may.
 - A health system the exposure policy denies never produces one either. In
   practice `healthSystems` is always already the deny-filtered, argument-
   narrowed set a tool is answering for (`selectHealthSystems`), so this is a
   second, redundant check -- deliberately, so a future caller that forgets
   to filter first cannot leak one through coverage instead.
*/

import { toIso } from "../lib/time.ts";
import { isHealthSystemDenied } from "../policy/rules.ts";
import {
  CATEGORY_REJECTED_PREFIX,
  UNSUPPORTED_ERROR_CODE,
  explainSyncCode,
  explainSyncWarnings,
} from "../sync/sync-state-codes.ts";

import type { PolicyRules } from "../policy/rules.ts";
import type { ExplainedSyncWarning } from "../sync/sync-state-codes.ts";
import type { HealthSystemInfo, SyncStatusEntry } from "./deps.ts";
import type { CoveragePart } from "./message-gaps.ts";

export type CoverageStatus =
  "ok" | "partial" | "stale" | "failed" | "never" | "unsupported" | "not_applicable";

export interface CoverageEntry {
  healthSystemId: string;
  /** Display name, exactly like every item's own `healthSystem` tag. */
  healthSystem: string;
  resourceType: string;
  status: CoverageStatus;
  /** Present for `failed`. Never present for `unsupported` (see `UNSUPPORTED_ERROR_CODE`). */
  errorCode?: string;
  /** What `errorCode` means, in plain words (`worker/src/sync/sync-state-codes.ts`). */
  errorMeaning?: string;
  /**
  The last refresh's warnings that are more than informational -- severity
  `warning`, `error` or `unknown` -- each with its meaning. Absent when every
  warning was `info` (4101, 4119, 59204, ...): those say the search worked,
  and repeating them on every answer would bury the ones that matter.
  `get_sync_status` lists all of them.
  */
  notices?: ExplainedSyncWarning[];
  /** ISO instant of the last successful full refresh. Present for ok/stale/partial. */
  lastOkAt?: string;
  /** Hours since the last successful full refresh. Present for `stale`. */
  ageHours?: number;
  /** Present for `not_applicable`: why. Today only `no_portal`, a health system with no patient portal. */
  reason?: "no_portal";
  /**
  Present for a `partial` read whose reasons were recorded (portal messages): why
  it was partial, by folder, each with a plain meaning and whether it is a known
  standing limitation (`expected`) or not. Absent when none was recorded. Also
  on a `PortalVisit` row of any status, for `absence_unconfirmed` (visits whose
  absence is counted but not confirmed), which is expected and lowers nothing.
  */
  parts?: CoveragePart[];
  /**
  When change tracking began for this pair: every item's `firstSeenAt` is
  null when it was already there by then, and `get_changes` reports nothing
  before it. Null while the pair has not had its first successful pass since
  tracking was added (nothing it holds is reported as new until then).
  */
  trackingSince?: string | null;
  /**
  How many records are stored for this pair. Only the Health Connect device
  rows (`healthSystemId` of the form `device:<id>`) set it: a `granted` row
  with `recordCount: 0` is "permitted, no data", which the status `ok` alone
  cannot say. FHIR rows leave it absent.
  */
  recordCount?: number;
}

/**
How long a resource type may go since its last successful full refresh
before coverage calls it `stale` instead of `ok`.

The full refresh runs every four hours (`worker/src/sync/scheduled.ts`,
`CRON_FULL_REFRESH`); 13 is three missed runs and an hour for the fourth to be
under way. One or two missed or late cycles are ordinary (a rate limit backoff, a
chunked refresh that took its time) and are not reported; three in a row is a gap
worth saying so. This was 36 hours, set when the comment above it said the
refresh ran once a day, and it let a refresh that had been dead for a day and a
half read as `ok`.
*/
export const STALE_AFTER_SECONDS = 13 * 60 * 60;

/** The warning added when `items` came back empty and coverage says why it might not be everything. */
export const INCOMPLETE_WARNING = "incomplete_no_data_is_not_absence";

function key(healthSystemId: string, resourceType: string): string {
  return `${healthSystemId}\u{0}${resourceType}`;
}

/** The fields of a coverage entry that depend on the pair's sync state alone. */
type StateFields = Pick<
  CoverageEntry,
  "status" | "errorCode" | "errorMeaning" | "lastOkAt" | "ageHours" | "notices" | "trackingSince"
>;

/**
One pair's status from its sync state, in coverage's vocabulary. Exported
for `get_sync_status`, whose rows carry the same `status`, so a caller can
filter them exactly the way coverage reads them.
*/
export function syncStatusOf(state: SyncStatusEntry | undefined, now: number): CoverageStatus {
  return statusOf(state, now).status;
}

function statusOf(state: SyncStatusEntry | undefined, now: number): StateFields {
  if (state === undefined) return { status: "never" };
  const notices = explainSyncWarnings(state.warnings).filter(
    (warning) => warning.severity !== "info",
  );
  return {
    ...baseStatusOf(state, now),
    ...(notices.length > 0 && { notices }),
    ...trackingOf(state.trackingSince),
  };
}

/** `trackingSince` as coverage carries it: present only when the reader knew it. */
export function trackingOf(since: number | null | undefined): Pick<CoverageEntry, "trackingSince"> {
  if (since === undefined) return {};
  return { trackingSince: since === null ? null : toIso(since) };
}

function baseStatusOf(state: SyncStatusEntry, now: number): StateFields {
  if (!state.lastOk) {
    return state.lastErrorCode === UNSUPPORTED_ERROR_CODE
      ? { status: "unsupported" }
      : {
          status: "failed",
          ...(state.lastErrorCode !== null && {
            errorCode: state.lastErrorCode,
            errorMeaning: explainSyncCode(state.lastErrorCode).meaning,
          }),
        };
  }
  const lastOkAt = state.lastFullAt === null ? undefined : toIso(state.lastFullAt);
  const partial = state.warnings.some((warning) =>
    warning.code.startsWith(CATEGORY_REJECTED_PREFIX),
  );
  if (partial) return { status: "partial", ...(lastOkAt !== undefined && { lastOkAt }) };
  if (state.lastFullAt !== null) {
    const ageSeconds = now - state.lastFullAt;
    if (ageSeconds > STALE_AFTER_SECONDS) {
      return {
        status: "stale",
        ageHours: Math.floor(ageSeconds / 3600),
        ...(lastOkAt !== undefined && { lastOkAt }),
      };
    }
  }
  return { status: "ok", ...(lastOkAt !== undefined && { lastOkAt }) };
}

export interface BuildCoverageInput {
  /** The health systems this call actually reads from: already deny-filtered and argument-narrowed. */
  healthSystems: readonly HealthSystemInfo[];
  /** The FHIR resource types this tool (or this section of it) covers. */
  resourceTypes: readonly string[];
  /** `deps.syncStatus()`, unfiltered -- every health system and resource type there has ever been. */
  syncStatus: readonly SyncStatusEntry[];
  rules: PolicyRules;
  /** Unix seconds. */
  now: number;
}

/** Coverage for every (health system, resource type) pair one call's tool answers for. */
export function buildCoverage(input: BuildCoverageInput): CoverageEntry[] {
  const types = input.resourceTypes.filter(
    (resourceType) => !input.rules.resources.has(resourceType),
  );
  if (types.length === 0) return [];
  const byKey = new Map(
    input.syncStatus.map((state) => [key(state.healthSystemId, state.resourceType), state]),
  );

  const out: CoverageEntry[] = [];
  for (const healthSystem of input.healthSystems) {
    if (isHealthSystemDenied(input.rules, healthSystem.id)) continue;
    for (const resourceType of types) {
      const state = byKey.get(key(healthSystem.id, resourceType));
      out.push({
        healthSystemId: healthSystem.id,
        healthSystem: healthSystem.displayName,
        resourceType,
        ...statusOf(state, input.now),
      });
    }
  }
  return out;
}

/** Merge several tools' (or one tool's several sections') coverage into one deduplicated array. */
export function mergeCoverage(...groups: readonly (readonly CoverageEntry[])[]): CoverageEntry[] {
  const byKey = new Map<string, CoverageEntry>();
  for (const group of groups) {
    for (const entry of group) byKey.set(key(entry.healthSystemId, entry.resourceType), entry);
  }
  // eslint-disable-next-line unicorn/prefer-iterator-to-array -- Iterator#toArray() needs a lib newer than the ES2022 one this Worker compiles against (see `sortedWarnings` in `worker/src/policy/filter.ts`).
  return [...byKey.values()];
}

/**
Whether a covered pair is concerning enough that an empty `items` should not
be read as "nothing exists".

`unsupported` is excluded on purpose: an organisation that does not offer a
type is not a gap, it is the answer, and treating it as one would put the
`incomplete` warning on nearly every call to an organisation smaller than
Epic's full USCDI surface. `not_applicable` is the same answer for a source the
health system does not have at all (no patient portal, so no portal messages).
*/
function isConcerning(entry: CoverageEntry): boolean {
  return (
    entry.status !== "ok" && entry.status !== "unsupported" && entry.status !== "not_applicable"
  );
}

/** True when `coverage` says an empty answer might not be the whole story. */
export function coverageIncomplete(coverage: readonly CoverageEntry[]): boolean {
  return coverage.some((entry) => isConcerning(entry));
}

/** One flat warning for a single non-`ok`, non-`unsupported` coverage entry. */
function warningFor(entry: CoverageEntry): string | null {
  switch (entry.status) {
    case "failed": {
      return `sync_failed:${entry.resourceType}:${entry.healthSystemId}:${entry.errorCode ?? "unknown"}`;
    }
    case "never": {
      return `never_synced:${entry.resourceType}:${entry.healthSystemId}`;
    }
    case "stale": {
      return `stale:${entry.resourceType}:${entry.healthSystemId}:${String(entry.ageHours ?? 0)}h`;
    }
    case "partial": {
      return `partial:${entry.resourceType}:${entry.healthSystemId}`;
    }
    case "ok":
    case "unsupported":
    case "not_applicable": {
      return null;
    }
  }
}

/**
One warning per non-`ok`, non-`unsupported` covered pair, whether or not
`items` is empty -- unlike {@link INCOMPLETE_WARNING}, which only fires when
it is. A gap in one health system's sync must be visible even when another
health system's data fills `items`: `get_conditions` reads two health systems,
one of theirs has data and the other's Condition sync is failing, and the
answer must say so rather than let the first health system's items make the
whole call look healthy.

Never a health system *name* -- only the id, which every item and every
`coverage` entry already carries -- and never anything from the record
itself: resource type, health system id and a stable error code or age, the
same vocabulary `coverage` itself uses.
*/
export function coverageWarnings(coverage: readonly CoverageEntry[]): string[] {
  const out: string[] = [];
  for (const entry of coverage) {
    const warning = warningFor(entry);
    if (warning !== null) out.push(warning);
    out.push(...partWarnings(entry));
  }
  return out;
}

/**
`partial:<type>:<healthSystemId>:<reason>`, once per distinct reason a partial
entry recorded, so a script can match on a reason without opening `coverage`.
It sits beside `partial:<type>:<healthSystemId>`, which is unchanged.
*/
function partWarnings(entry: CoverageEntry): string[] {
  if (entry.status !== "partial") return [];
  const reasons = new Set((entry.parts ?? []).map((part) => part.reason));
  return [...reasons].map(
    (reason) => `partial:${entry.resourceType}:${entry.healthSystemId}:${reason}`,
  );
}
