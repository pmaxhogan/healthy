/**
`list_health_systems` and `get_sync_status`: the two tools that describe the server
rather than the record.

Both still go through `respond`, and so through the policy filter. That is not
ceremony. `list_health_systems` is exactly where a `health_system` deny rule has to bite
-- a denied health system that still appears in a directory listing has been
announced, which is most of what the rule was meant to prevent -- and
`get_sync_status` names resource types, so a `resource` deny rule has to reach
it too or the deny-list would leak the shape of what it is hiding.
*/

import { toIso } from "../../lib/time.ts";
import { isToolDenied } from "../../policy/rules.ts";
import { explainSyncCode, explainSyncWarnings } from "../../sync/sync-state-codes.ts";
import { sharedOnlyArgs } from "../args.ts";
import { effectiveLimit, selectHealthSystems } from "../collect.ts";
import { syncStatusOf } from "../coverage.ts";
import { respond } from "../respond.ts";
import { activityRow, alertRows, freshnessOf, streakRows, verdictOf } from "../sync-health.ts";

import { readTool } from "./register.ts";

import type { HealthSystemInfo, SyncActivity, SyncHealth, ToolDeps } from "../deps.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** A unix-second column as an ISO instant, or null when it never happened. */
function iso(seconds: number | null): string | null {
  return seconds === null ? null : toIso(seconds);
}

function healthSystemItem(
  healthSystem: HealthSystemInfo,
  health: SyncHealth,
  now: number,
): Record<string, unknown> {
  const verdict = verdictOf(healthSystem, health, now);
  return {
    kind: "health_system",
    healthSystem: healthSystem.displayName,
    healthSystemId: healthSystem.id,
    environment: healthSystem.environment,
    enabled: healthSystem.enabled,
    status: healthSystem.status,
    portalUrl: healthSystem.portalUrl,
    lastSyncAt: iso(healthSystem.lastSyncAt),
    lastFullRefreshAt: iso(healthSystem.lastFullRefreshAt),
    lastErrorCode: healthSystem.lastErrorCode,
    needsReauthSince: iso(healthSystem.needsReauthSince),
    // The FHIR connection above and the patient portal are separate: a
    // portal-only health system is `not_connected` on FHIR while its portal syncs.
    portalState: healthSystem.portal?.state ?? "no_portal",
    portalLastOkAt: iso(healthSystem.portal?.lastOkAt ?? null),
    portalLastErrorCode: healthSystem.portal?.lastErrorCode ?? null,
    healthy: verdict.healthy,
    problems: verdict.problems,
  };
}

/** What the sync engine is doing, or null when it cannot be asked: see `activityRow`. */
async function activityOrNull(
  deps: ToolDeps,
  healthSystemIds: readonly string[],
): Promise<SyncActivity | null> {
  try {
    return await deps.sync.activity(healthSystemIds);
  } catch {
    return null;
  }
}

export function registerHealthSystemTools(server: McpServer, deps: ToolDeps): void {
  readTool(
    server,
    deps,
    {
      name: "list_health_systems",
      description:
        "The health systems this server holds a record from, with the id and " +
        "display name every other tool's `health_systems` argument accepts, and whether " +
        "each connection is healthy. `healthy` is one derived boolean and `problems` " +
        "the stable codes behind a false one -- needs_reauth, portal_needs_reauth, " +
        "portal_not_signed_in, sync_failing, stale, last_sync_failed, " +
        "resource_sync_failed -- so " +
        '`any(.[]; .healthy == false)` answers "is anything wrong". A disabled health ' +
        "system is never unhealthy. `get_sync_status` says since when.",
      schema: sharedOnlyArgs("list_health_systems"),
    },
    async (args, run) => {
      const healthSystems = selectHealthSystems(
        await deps.healthSystems(),
        run.rules,
        args.healthSystems,
      );
      const health = await deps.syncHealth();
      return respond({
        tool: "list_health_systems",
        rules: run.rules,
        items: healthSystems.map((healthSystem) => healthSystemItem(healthSystem, health, run.now)),
        limit: effectiveLimit(args.limit),
        jq: args.jq,
        healthSystemIds: healthSystems.map((healthSystem) => healthSystem.id),
        now: run.now,
      });
    },
  );

  readTool(
    server,
    deps,
    {
      name: "get_sync_status",
      description:
        "How fresh the cached record is, and whether anything is wrong right now -- " +
        "the detail behind every other tool's `coverage`. Many rows, in this order: " +
        "one `kind: health_system` row per health system (as list_health_systems " +
        "gives, with `healthy` and `problems`); one `kind: alert` row per OPEN alert " +
        "(`alertKind` reconnect, sync_failing, hc_parked, cron_stale, hc_upload_stale, " +
        "mail_rejected or hc_stuck; `subject` health_system, portal, google, sync, " +
        "device, cron or mail, with `healthSystem` and `healthSystemId` " +
        "when it has one; `reasonCode`; `openedAt`, when it started); one " +
        "`kind: failing_streak` row per pass that has failed since it last worked " +
        "(`check` calendar, refresh, visits, messages or google_health, or a step of " +
        "the scheduled run itself for `sync`: keepalive, alert_sweep or prune; " +
        "`failures`; `firstFailedAt`; " +
        "`lastFailedAt`; `lastErrorCode`); exactly one `kind: sync_activity` row " +
        "(`running` {refresh, calendar}, `runningSince`, `lastRunFinishedAt` and " +
        "`nextScheduledAt` {hourly, fullRefresh} and `lastCronAt` {hourly, fullRefresh, " +
        "portalKeepalive}, when each cron last started (null when never seen), all UTC; " +
        "`running` is global, " +
        "and null with a `sync_activity_unavailable` warning when a runner would not " +
        "answer); then one " +
        "`kind: resource_sync` row per resource type per health system, typically " +
        "two dozen each. A resource_sync row has `healthSystem`, `healthSystemId`, " +
        "`resourceType`, `status` (coverage's vocabulary: ok, partial, stale, " +
        "failed, unsupported, never), `lastFullAt` (the last refresh attempt), " +
        "`ageHours` (hours since it, null when never) and `staleAfterHours` (when " +
        "`status` turns stale), `lastOk`, `lastErrorCode` " +
        "and `lastError` ({code, meaning, severity}, or null), and `warnings`: " +
        "what the health system reported on the last refresh, as " +
        "{code, count, meaning, severity}. Severity `info` (e.g. 4101 no " +
        "results, 4119 a patient's view may not be the complete record, 59204 " +
        "records from payers or other organisations not included) means the " +
        "search worked and nothing needs doing; `warning`, `error` and `unknown` " +
        "are the ones worth reading. `unsupported` means the health system does " +
        "not offer that type to patient apps (commonly Specimen) and is " +
        "harmless; a tool's `coverage` also says `not_applicable` for a source " +
        "the health system does not have at all (no patient portal, so no portal " +
        "messages) and, on a `partial` message read, `parts` naming why, each " +
        "with whether it is an `expected` limitation. A health system the owner " +
        "hides has no row of any kind. Filter with `jq` rather than reading every row.",
      schema: sharedOnlyArgs("get_sync_status"),
    },
    async (args, run) => {
      const healthSystems = selectHealthSystems(
        await deps.healthSystems(),
        run.rules,
        args.healthSystems,
      );
      const names = new Map(
        healthSystems.map((healthSystem) => [healthSystem.id, healthSystem.displayName]),
      );
      const status = await deps.syncStatus();
      const health = await deps.syncHealth();
      const healthSystemIds = healthSystems.map((healthSystem) => healthSystem.id);
      // Never the reason the rest of the status is withheld: a runner that cannot be
      // asked leaves `running` unknown and adds a warning.
      const activityItem = activityRow(await activityOrNull(deps, healthSystemIds));
      // `running` says null for what could not be found out: say so in the warnings too.
      const activityUnknown =
        activityItem.running.refresh === null || activityItem.running.calendar === null;

      const items: Record<string, unknown>[] = healthSystems.map((healthSystem) =>
        healthSystemItem(healthSystem, health, run.now),
      );
      // What is wrong right now and since when, then what the engine is doing. A
      // health system the owner hides has no alert, streak or running job here.
      const context = {
        visible: names,
        devicesVisible: !isToolDenied(run.rules, "hc_sync_status"),
      };
      items.push(
        ...alertRows(health.alerts, context),
        ...streakRows(health.streaks, context),
        activityItem,
      );
      for (const entry of status) {
        const name = names.get(entry.healthSystemId);
        // A row for a health system this call is not about (or that the deny-list
        // removed) is skipped here rather than filtered later: without a display
        // name there is nothing to tag it with.
        if (name === undefined) continue;
        items.push({
          kind: "resource_sync",
          healthSystem: name,
          healthSystemId: entry.healthSystemId,
          resourceType: entry.resourceType,
          status: syncStatusOf(entry, run.now),
          lastFullAt: iso(entry.lastFullAt),
          ...freshnessOf(entry.lastFullAt, run.now),
          lastOk: entry.lastOk,
          lastErrorCode: entry.lastErrorCode,
          lastError:
            entry.lastErrorCode === null
              ? null
              : { code: entry.lastErrorCode, ...explainSyncCode(entry.lastErrorCode) },
          warnings: explainSyncWarnings(entry.warnings),
        });
      }

      return respond({
        tool: "get_sync_status",
        rules: run.rules,
        items,
        limit: effectiveLimit(args.limit),
        jq: args.jq,
        healthSystemIds,
        warnings: activityUnknown ? ["sync_activity_unavailable"] : [],
        now: run.now,
      });
    },
  );
}
