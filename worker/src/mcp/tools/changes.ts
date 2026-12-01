/**
`get_changes`: what is new or changed in the record since a time, or since a
cursor from a previous answer.

A stateless assistant that reads the record once a day asks this first. Each
item names a change the sync DETECTED (`at`) -- never filtered by a clinical
date -- with the id the item's own tool takes, so the assistant can read the
item in full there. `worker/src/mcp/changes.ts` explains the join and the
policy; this file is the arguments, the window, the cut and the warnings.

### The cursor

`cursor` means "every change up to here has been considered": the last change
returned when `limit` cut the answer, otherwise the newest change in the log
when it was read (whether or not it matched this call's filters). A walk that
always passes the previous answer's cursor sees every change exactly once.
The log's highest seq is read in the same snapshot as the rows, and `limit` is
applied here, before `jq`, so the cursor always names a change the caller was
handed. A `jq` filter narrows what comes back; it does not move the cursor.

### Could not look is not nothing changed

`changes_window_gap:<healthSystemId>:<type>` is warned for every (health
system, type) whose last successful pass is older than the window's start,
whose last pass failed, or whose tracking began after it: for those, an empty
answer proves nothing. `since: "last_call"` is not offered: the audit row is
written when a call ends, in whole seconds, and records nothing of the
previous call's filters or `limit`, so it cannot say what that call actually
saw. A scheduled caller passes its own last run time (minus some overlap) as
`since` (twice its cadence: 48 hours for a daily run), or the cursor it kept,
and drops `changeId`s it has already seen; a `changeId` is stable across calls.
*/

import { z } from "zod";

import {
  CHANGE_KINDS,
  ITEM_TYPES,
  PORTAL_MESSAGE_TYPE,
  PORTAL_VISIT_TYPE,
  TRACKED_FHIR_TYPES,
} from "../../db/item-vocabulary.ts";
import { applyPolicy } from "../../policy/filter.ts";
import { UNSUPPORTED_ERROR_CODE } from "../../sync/sync-state-codes.ts";
import { jqArg, toolArgs } from "../args.ts";
import {
  CHANGES_TOOL,
  decodeCursor,
  encodeCursor,
  resolveChanges,
  resourceTypeOfItem,
} from "../changes.ts";
import { deniedHealthSystems, effectiveLimit, selectHealthSystems } from "../collect.ts";
import { buildCoverage, mergeCoverage } from "../coverage.ts";
import { messageCoverage } from "../message-items.ts";
import { respond, toolError } from "../respond.ts";
import { isIsoDateOrInstant, windowBound } from "../window.ts";

import { portalCoverage } from "./appointments.ts";
import { readTool } from "./register.ts";

import type { PolicyRules } from "../../policy/rules.ts";
import type { ChangeCursor, ChangeRow } from "../changes.ts";
import type {
  ChangeTrackingEntry,
  HealthSystemInfo,
  PortalMessageSyncEntry,
  SyncStatusEntry,
  ToolDeps,
} from "../deps.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Told to a caller who asked for `raw`: a change is not a resource. */
const NO_RAW_WARNING = "changes_have_no_raw";

// eslint-disable-next-line unicorn/prefer-iterator-to-array -- Iterator#toArray() needs a lib newer than the ES2022 one this Worker compiles against (see `mergeCoverage` in `worker/src/mcp/coverage.ts`).
const ITEM_TYPE_NAMES = [...ITEM_TYPES.keys()] as [string, ...string[]];

const CHANGE_ARGS = toolArgs({
  since: z
    .string()
    .refine(isIsoDateOrInstant, {
      error: "must be an ISO-8601 instant (2026-01-31T09:00:00Z) or date",
    })
    .optional()
    .describe(
      "Changes the sync DETECTED at or after this instant -- not the items' clinical " +
        "dates. An instant without an offset is UTC; a date starts at that UTC day's " +
        "first instant. Pass this or `cursor`, not both.",
    ),
  cursor: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "The `cursor` from a previous get_changes answer: every change after the ones it " +
        "had considered, each exactly once. Pass this or `since`, not both.",
    ),
  types: z
    .array(z.enum(ITEM_TYPE_NAMES))
    .min(1)
    .optional()
    .describe(
      "Only these item types: a FHIR resource type (Condition, Observation, ...), " +
        "`portal_message` or `portal_visit`.",
    ),
  kinds: z.array(z.enum(CHANGE_KINDS)).min(1).optional().describe("Only these kinds of change."),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Maximum changes to return. No default and no maximum. Unlike the other tools it " +
        "counts changes BEFORE `jq` runs, so `cursor` names the last change handed over " +
        "and the next call, passing it, goes on from there.",
    ),
  ...jqArg(CHANGES_TOOL, "changes"),
});

/** The item types a call covers. */
function typesOf(requested: readonly string[] | undefined): string[] {
  return requested === undefined ? ITEM_TYPE_NAMES : [...new Set(requested)];
}

/** Unix seconds of a pass, or null. */
type Seconds = number | null;

/** True when a pair cannot vouch for the window: see the module comment. */
function gapIn(windowStart: number, lastOkAt: Seconds, failed: boolean, since: Seconds): boolean {
  return (
    failed || lastOkAt === null || lastOkAt < windowStart || since === null || since > windowStart
  );
}

interface GapInput {
  healthSystems: readonly HealthSystemInfo[];
  types: readonly string[];
  rules: PolicyRules;
  windowStart: number;
  syncStatus: readonly SyncStatusEntry[];
  messageSync: readonly PortalMessageSyncEntry[];
  tracking: readonly ChangeTrackingEntry[];
}

/**
`changes_window_gap:<healthSystemId>:<type>` for every pair that has ever
been read and cannot vouch for the window. A pair never attempted is already
`never_synced` in coverage; an organisation that does not offer a type is not
a gap.
*/
function gapWarnings(input: GapInput): string[] {
  const lookups: GapLookups = {
    tracked: new Map(
      input.tracking.map((entry) => [
        `${entry.healthSystemId}\u{0}${entry.itemType}`,
        entry.trackingSince,
      ]),
    ),
    states: new Map(
      input.syncStatus.map((state) => [`${state.healthSystemId}\u{0}${state.resourceType}`, state]),
    ),
    messages: new Map(input.messageSync.map((entry) => [entry.healthSystemId, entry])),
  };
  const out: string[] = [];
  for (const healthSystem of input.healthSystems) {
    for (const type of input.types) {
      if (input.rules.resources.has(resourceTypeOfItem(type))) continue;
      if (pairGap(input.windowStart, lookups, healthSystem, type)) {
        out.push(`changes_window_gap:${healthSystem.id}:${type}`);
      }
    }
  }
  return out;
}

interface GapLookups {
  tracked: ReadonlyMap<string, number>;
  states: ReadonlyMap<string, SyncStatusEntry>;
  messages: ReadonlyMap<string, PortalMessageSyncEntry>;
}

/** Whether one pair cannot vouch for the window; false for a pair that was never read. */
function pairGap(
  windowStart: number,
  lookups: GapLookups,
  healthSystem: HealthSystemInfo,
  type: string,
): boolean {
  const pair = `${healthSystem.id}\u{0}${type}`;
  const since = lookups.tracked.get(pair) ?? null;
  if (type === PORTAL_MESSAGE_TYPE) {
    const sync = lookups.messages.get(healthSystem.id);
    return (
      sync !== undefined && gapIn(windowStart, sync.lastOkAt, sync.lastErrorCode !== null, since)
    );
  }
  if (type === PORTAL_VISIT_TYPE) {
    const { portal } = healthSystem;
    return (
      portal !== null && gapIn(windowStart, portal.lastOkAt, portal.state === "needs_reauth", since)
    );
  }
  const state = lookups.states.get(pair);
  if (state === undefined || state.lastErrorCode === UNSUPPORTED_ERROR_CODE) return false;
  return gapIn(windowStart, state.lastOk ? state.lastFullAt : null, !state.lastOk, since);
}

/** Per (health system, type) the call covers and the policy does not hide: when tracking began. */
function trackingRows(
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

/**
The warnings the per-item policy runs raise when they drop a whole item. They
are never passed on: raised only when a hidden change exists, they would say
that one did. (Field-level warnings concern items that are shown, and stay.)
*/
function isDenialWarning(warning: string): boolean {
  return (
    warning.startsWith("policy_resource_denied:") ||
    warning.startsWith("policy_tool_denied:") ||
    warning === "policy_health_system_denied"
  );
}

/** The changes `get_changes`' own policy keeps whole: what the cut and the cursor count. */
function visibleRows(rules: PolicyRules, rows: readonly ChangeRow[]): ChangeRow[] {
  return rows.filter((row) => {
    const filtered = applyPolicy({ tool: CHANGES_TOOL, items: [row.item], rules });
    return !filtered.denied && filtered.items.length === 1;
  });
}

export function registerChangesTool(server: McpServer, deps: ToolDeps): void {
  readTool(
    server,
    deps,
    {
      name: CHANGES_TOOL,
      description:
        "What is new or changed in the record since a time: one item per change the " +
        "sync detected, oldest first, across every source (FHIR resources, " +
        "patient-portal messages and visits). Pass `since` (an instant) or the " +
        "`cursor` a previous answer returned. Filtering is on `at`, when the sync " +
        "DETECTED the change -- never the item's clinical date -- so a result dated " +
        "weeks ago that first appeared this morning is a change of this morning, and " +
        "a sync that was down for days still reports everything it found once it " +
        "came back. Each item: `changeId`, `kind` (new, new_thread, new_message, " +
        "status_changed, updated, now_unread, no_longer_listed, reappeared), `type`, " +
        "`id` (and `threadId` for a message) exactly as `tool` takes them, `label`, " +
        "`status`/`previousStatus`, `at`, `firstSeenAt`, `lastChangedAt`, " +
        "`healthSystem`. Read the full item with `tool`. The answer's `cursor` " +
        "continues after this answer; `trackingSince` says, per health system and " +
        "type, when tracking began (nothing before it is reported). A warning " +
        "`changes_window_gap:<healthSystemId>:<type>` means that pair has not had a " +
        "successful sync since the window began (or its last one failed): there, " +
        "no change is not evidence of none. A change that was undone between two " +
        "syncs is never seen. A daily caller that records what it raised passes " +
        "`since` = now minus 48 hours (which survives one missed run) and drops the " +
        "`changeId`s it already raised: a `changeId` is stable across calls. One that " +
        "records nothing passes 25 hours, and a missed run loses that day.",
      schema: CHANGE_ARGS,
    },
    async (args, run) => {
      if ((args.since === undefined) === (args.cursor === undefined)) {
        return toolError("invalid_changes_window");
      }
      let cursor: ChangeCursor | null = null;
      if (args.cursor !== undefined) {
        cursor = decodeCursor(args.cursor);
        if (cursor === null) return toolError("invalid_cursor");
      }
      const sinceMs = windowBound(args.since, false);
      const windowStart = cursor?.from ?? Math.floor((sinceMs ?? 0) / 1000);

      const all = await deps.healthSystems();
      const selected = selectHealthSystems(all, run.rules, args.healthSystems);
      const wanted = new Set(selected.map((healthSystem) => healthSystem.id));
      const types = typesOf(args.types);
      const typeSet = new Set(types);
      const kinds = args.kinds === undefined ? null : new Set<string>(args.kinds);

      const log = await deps.changeLog(
        cursor === null ? { sinceAt: windowStart } : { afterSeq: cursor.seq },
      );
      // A denied health system or resource type is dropped before anything is
      // resolved or counted, so no warning or count can say it had changes.
      const entries = log.entries.filter(
        (entry) =>
          wanted.has(entry.healthSystemId) &&
          typeSet.has(entry.itemType) &&
          !run.rules.resources.has(resourceTypeOfItem(entry.itemType)) &&
          (kinds === null || kinds.has(entry.kind)),
      );
      const resolved = await resolveChanges(
        deps,
        { all, selected, denied: deniedHealthSystems(all, run.rules), rules: run.rules },
        entries,
      );

      // The cut is made here, on what this tool's own policy keeps, so the
      // cursor names the last change actually handed over.
      const visible = visibleRows(run.rules, resolved.rows);
      const limit = effectiveLimit(args.limit);
      const page = limit === undefined ? visible : visible.slice(0, limit);
      const cut = page.length < visible.length;
      const next = encodeCursor(
        cut
          ? { seq: page.at(-1)?.seq ?? cursor?.seq ?? 0, from: windowStart }
          : { seq: Math.max(log.maxSeq, cursor?.seq ?? 0), from: run.now },
      );

      const [syncStatus, messageSync, tracking] = await Promise.all([
        deps.syncStatus(),
        deps.portalMessageSync(),
        deps.changeTracking(),
      ]);
      const fhirTypes = types.filter((type) =>
        (TRACKED_FHIR_TYPES as readonly string[]).includes(type),
      );
      const coverage = mergeCoverage(
        buildCoverage({
          healthSystems: selected,
          resourceTypes: fhirTypes,
          syncStatus,
          rules: run.rules,
          now: run.now,
        }),
        typeSet.has(PORTAL_MESSAGE_TYPE)
          ? await messageCoverage(deps, selected, run.rules, run.now)
          : [],
        typeSet.has(PORTAL_VISIT_TYPE) && !run.rules.resources.has("Encounter")
          ? portalCoverage(selected, tracking, run.now)
          : [],
      );

      return respond({
        tool: CHANGES_TOOL,
        rules: run.rules,
        items: page.map((row) => row.item),
        jq: args.jq,
        healthSystemIds: selected.map((healthSystem) => healthSystem.id),
        warnings: [
          ...resolved.warnings.filter((warning) => !isDenialWarning(warning)),
          ...(args.raw === true ? [NO_RAW_WARNING] : []),
          ...Array.from(
            resolved.untooled,
            ([type, count]) => `changes_without_tool:${type}:${String(count)}`,
          ),
          ...gapWarnings({
            healthSystems: selected,
            types,
            rules: run.rules,
            windowStart,
            syncStatus,
            messageSync,
            tracking,
          }),
        ],
        coverage,
        selfLimited: { total: visible.length, truncated: cut },
        extra: {
          cursor: next,
          trackingSince: trackingRows(selected, types, run.rules, tracking),
        },
        now: run.now,
      });
    },
  );
}
