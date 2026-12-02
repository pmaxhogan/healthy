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

Two warnings, defined (with the collapse of one health system's pairs into
`<code>:<healthSystemId>:*`) in `worker/src/mcp/changes-window.ts`:
`changes_window_before_tracking:<healthSystemId>:<type>` (the window begins
before that pair's tracking did, or the pair is still in baseline) and
`changes_window_gap:<healthSystemId>:<type>` (the pair could not be checked
recently: its last pass failed, or is older than the source's stale
threshold). For those, an empty answer proves nothing.

### A small answer by default

A caller that reads once a day pays for every byte, and a record of five
health systems has about a hundred (health system, type) pairs. So `coverage`
lists only the pairs that need attention (with `coverageSummary` counting all
of them by status), and `trackingSince` is the instant most pairs share plus
the exceptions. `detail: "all"` returns the full lists.

`since: "last_call"` is not offered: the audit row is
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
  PORTAL_DOCUMENT_TYPE,
  PORTAL_MESSAGE_TYPE,
  PORTAL_ORDER_TYPE,
  PORTAL_REFERRAL_TYPE,
  PORTAL_VISIT_TYPE,
  TRACKED_FHIR_TYPES,
} from "../../db/item-vocabulary.ts";
import { applyPolicy } from "../../policy/filter.ts";
import { jqArg, toolArgs } from "../args.ts";
import {
  coverageSummary,
  problemCoverage,
  trackingList,
  trackingSummary,
  windowWarnings,
} from "../changes-window.ts";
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
import { pageCoverage } from "../portal-page-items.ts";
import { respond, toolError } from "../respond.ts";
import { isIsoDateOrInstant, windowBound } from "../window.ts";

import { portalCoverage } from "./appointments.ts";
import { readTool } from "./register.ts";

import type { PolicyRules } from "../../policy/rules.ts";
import type { WindowInput } from "../changes-window.ts";
import type { ChangeCursor, ChangeRow } from "../changes.ts";
import type { CoverageEntry } from "../coverage.ts";
import type { HealthSystemInfo, PortalPageName, ToolDeps } from "../deps.ts";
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
        "`portal_message`, `portal_visit`, `portal_referral`, `portal_order` or " +
        "`portal_document`.",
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
  detail: z
    .enum(["problems", "all"])
    .optional()
    .describe(
      'What `coverage` and `trackingSince` carry. "problems" (the default) keeps the answer ' +
        "small: `coverage` lists only the pairs that need attention (not ok, unsupported or " +
        "not_applicable), `coverageSummary` counts every pair by status, and `trackingSince` " +
        "is {default, exceptions}: the instant most pairs began tracking, then the pairs that " +
        "began at another instant or are still in baseline (null; their changes are not " +
        'reported yet). "all" returns the full `coverage` list and one `trackingSince` row ' +
        "per pair that has begun tracking.",
    ),
  ...jqArg(CHANGES_TOOL, "changes"),
});

/** The item types a call covers. */
function typesOf(requested: readonly string[] | undefined): string[] {
  return requested === undefined ? ITEM_TYPE_NAMES : [...new Set(requested)];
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

/** The portal list page each of their item types is read from. */
const PAGE_OF_TYPE: ReadonlyMap<string, PortalPageName> = new Map([
  [PORTAL_REFERRAL_TYPE, "referrals"],
  [PORTAL_ORDER_TYPE, "orders"],
  [PORTAL_DOCUMENT_TYPE, "documents"],
]);

/** Each covered list page's coverage, as its own tool reports it (the policy applied there). */
async function pagesCoverage(
  deps: ToolDeps,
  types: readonly string[],
  selected: readonly HealthSystemInfo[],
  rules: PolicyRules,
  now: number,
): Promise<{ coverage: CoverageEntry[][]; warnings: string[] }> {
  const coverage: CoverageEntry[][] = [];
  const warnings: string[] = [];
  for (const type of types) {
    const page = PAGE_OF_TYPE.get(type);
    if (page === undefined) continue;
    const answer = await pageCoverage(deps, page, selected, rules, now);
    coverage.push(answer.coverage);
    // The last read's gaps, one warning each, as the page tools give them:
    // a scan a gap keeps unknown is otherwise invisible to a caller that only
    // reads this answer, since its coverage entry is `ok`.
    warnings.push(...answer.warnings);
  }
  return { coverage, warnings };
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
        "patient-portal messages, visits, referrals, upcoming orders and documents). " +
        "Pass `since` (an instant) or the " +
        "`cursor` a previous answer returned. Filtering is on `at`, when the sync " +
        "DETECTED the change -- never the item's clinical date -- so a result dated " +
        "weeks ago that first appeared this morning is a change of this morning, and " +
        "a sync that was down for days still reports everything it found once it " +
        "came back. Each item: `changeId`, `kind` (new, new_thread, new_message, " +
        "status_changed, updated, now_unread, no_longer_listed, reappeared), `type`, " +
        "`id` (and `threadId` for a message) exactly as `tool` takes them, `label`, " +
        "`status`/`previousStatus`, `at`, `firstSeenAt`, `lastChangedAt`, " +
        "`healthSystem`. Read the full item with `tool`. The answer's `cursor` " +
        "continues after this answer. By default the answer is small: `coverage` lists " +
        "only the pairs that need attention and `coverageSummary` counts all of them by " +
        "status; `trackingSince` is {default, exceptions}: when most (health system, type) " +
        "pairs began tracking, then each pair that began at another instant or is still " +
        "in baseline (null: its changes are not reported yet). Nothing before tracking " +
        'began is reported. Pass `detail: "all"` for the full `coverage` list and one ' +
        "`trackingSince` row per pair. Two warnings say an empty answer proves nothing: " +
        "`changes_window_before_tracking:<healthSystemId>:<type>` (the window begins " +
        "before that pair's tracking did, or it is still in baseline) and " +
        "`changes_window_gap:<healthSystemId>:<type>` (that pair could not be checked " +
        "recently: its last sync failed or is older than its stale threshold); " +
        "`<code>:<healthSystemId>:*` stands for every type the call covers for that " +
        "health system. For the portal pages it covers, each gap of the last read is " +
        "one warning, `portal_page_gap:<healthSystemId>:<page>:<part>:<reason>:<count>`, " +
        "as the page tools give it, whatever the coverage status: `unread_not_opened` " +
        "(an unread test result is never opened, so its scans are unknown), " +
        "`backfill_pending` and `absence_unconfirmed` are expected and pass on their own, " +
        "`details_stuck` and `unparsed_standing` are standing problems that no longer " +
        "hold tracking back, and every other reason means that read missed something. " +
        "A change that was undone between two syncs is never seen. A " +
        "daily caller that records what it raised passes `since` = now minus 48 hours " +
        "(which survives one missed run) and drops the " +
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

      const [syncStatus, messageSync, pageSync, tracking] = await Promise.all([
        deps.syncStatus(),
        deps.portalMessageSync(),
        deps.portalPageSync(),
        deps.changeTracking(),
      ]);
      const detail = args.detail ?? "problems";
      const windowInput: WindowInput = {
        healthSystems: selected,
        types,
        rules: run.rules,
        windowStart,
        now: run.now,
        syncStatus,
        messageSync,
        pageSync,
        tracking,
      };
      const fhirTypes = types.filter((type) =>
        (TRACKED_FHIR_TYPES as readonly string[]).includes(type),
      );
      const pages = await pagesCoverage(deps, types, selected, run.rules, run.now);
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
        ...pages.coverage,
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
          ...windowWarnings(windowInput),
          ...pages.warnings,
        ],
        coverage: detail === "all" ? coverage : problemCoverage(coverage),
        selfLimited: { total: visible.length, truncated: cut },
        extra: {
          cursor: next,
          trackingSince:
            detail === "all"
              ? trackingList(selected, types, run.rules, tracking)
              : trackingSummary(windowInput),
          coverageSummary: coverageSummary(coverage),
        },
        now: run.now,
      });
    },
  );
}
