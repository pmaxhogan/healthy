/**
Is anything not healthy right now, and since when?

The rows `get_sync_status` adds so a stateless script can answer that from one
call, and the verdict `list_health_systems` gives each health system. Everything
here is built from what the sync already records (`alerts`, `sync_failures`,
`run_log`, the connection and portal state) and is pure: no read, no clock of its
own. Codes and instants only; nothing from a record, never an error's text.

Exposure: an alert or a streak whose health system the owner's policy hides is
omitted, exactly as the health system's own rows are. The ones that belong to no
health system (the Google calendar account, the sync itself, a paired phone) stay;
a phone's go with the phone tools, so they are dropped when `hc_sync_status` is
denied.
*/

import { toIso } from "../lib/time.ts";

import { STALE_AFTER_SECONDS } from "./coverage.ts";

import type {
  FailingStreakEntry,
  HealthSystemInfo,
  OpenAlertEntry,
  SyncActivity,
  SyncHealth,
} from "./deps.ts";

/** What an alert or a streak is about, in words that name no id. */
type SubjectKind = "health_system" | "portal" | "google" | "sync" | "device" | "cron" | "mail";

/**
The subject heads that are a paired phone: its parked uploads, its uploads that
stopped arriving, its runner that stopped making progress. All three are
reported as `device` and dropped with the phone tools.
*/
const DEVICE_HEADS: ReadonlySet<string> = new Set(["device", "upload", "hc_runner"]);

/**
How long a signed-in portal may go without a successful read before the health
system is called `stale`. The same six hours the portal's visits and messages
coverage use: the portal pass is hourly.
*/
const PORTAL_STALE_AFTER_SECONDS = 6 * 60 * 60;

/** What an `alerts.subject` is about and, when it has one, the health system. */
interface ParsedSubject {
  kind: SubjectKind;
  healthSystemId?: string;
}

/** Split an `alerts.subject` into what it is about and, when it has one, the health system. */
function subjectOf(subject: string): ParsedSubject | null {
  if (subject === "google") return { kind: "google" };
  if (subject === "sync") return { kind: "sync" };
  if (subject === "mail") return { kind: "mail" };
  const colon = subject.indexOf(":");
  if (colon === -1) return null;
  const head = subject.slice(0, colon);
  const id = subject.slice(colon + 1);
  if (id === "") return null;
  if (head === "health_system" || head === "portal") return { kind: head, healthSystemId: id };
  if (head === "cron") return { kind: "cron" };
  return DEVICE_HEADS.has(head) ? { kind: "device" } : null;
}

/** The names of the health systems a call may see, by id. */
type Visible = ReadonlyMap<string, string>;

/**
The subject, parsed, when the caller may see what it is about: its health system is
visible, or it has none to hide. Null for a subject this does not know or may not show.
*/
function shownSubject(subject: string, context: RowContext): ParsedSubject | null {
  const parsed = subjectOf(subject);
  if (parsed === null) return null;
  const shown =
    parsed.healthSystemId === undefined
      ? parsed.kind !== "device" || context.devicesVisible
      : context.visible.has(parsed.healthSystemId);
  return shown ? parsed : null;
}

function tags(parsed: ParsedSubject, visible: Visible) {
  const { healthSystemId } = parsed;
  const healthSystem = healthSystemId === undefined ? undefined : visible.get(healthSystemId);
  return {
    ...(healthSystem !== undefined && { healthSystem }),
    ...(healthSystemId !== undefined && { healthSystemId }),
  };
}

export interface RowContext {
  /** Visible health systems: id to display name. */
  visible: Visible;
  /** False when the owner denies the phone tools: a phone's alerts are then left out. */
  devicesVisible: boolean;
}

/** One `kind: "alert"` row per open alert the caller may see. */
export function alertRows(alerts: readonly OpenAlertEntry[], context: RowContext) {
  const rows = [];
  for (const alert of alerts) {
    const parsed = shownSubject(alert.subject, context);
    if (parsed === null) continue;
    rows.push({
      kind: "alert",
      alertKind: alert.kind,
      ...tags(parsed, context.visible),
      subject: parsed.kind,
      reasonCode: alert.reasonCode,
      openedAt: toIso(alert.openedAt),
    });
  }
  return rows;
}

/** One `kind: "failing_streak"` row per failing pass the caller may see. */
export function streakRows(streaks: readonly FailingStreakEntry[], context: RowContext) {
  const rows = [];
  for (const streak of streaks) {
    const parsed = shownSubject(streak.subject, context);
    if (parsed === null) continue;
    rows.push({
      kind: "failing_streak",
      ...tags(parsed, context.visible),
      subject: parsed.kind,
      check: streak.check,
      failures: streak.failures,
      firstFailedAt: toIso(streak.firstFailedAt),
      lastFailedAt: toIso(streak.lastFailedAt),
      lastErrorCode: streak.lastErrorCode,
    });
  }
  return rows;
}

/**
The one `kind: "sync_activity"` row. Schedules are UTC. `running` says null for
what could not be found out, and null throughout when the engine could not be
asked at all (`activity` null): the caller adds `sync_activity_unavailable`.

The row is about the sync engine as a whole, not about one health system: the run
log records no health system, so a refresh in progress for a health system the
policy hides still shows as `running`, and `runningSince` and `lastRunFinishedAt`
are global. It reveals that something is syncing, never what or for whom.
*/
export function activityRow(activity: SyncActivity | null) {
  return {
    kind: "sync_activity",
    running: {
      refresh: activity?.refreshRunning ?? null,
      calendar: activity?.calendarRunning ?? null,
    },
    runningSince: activity?.runningSince == null ? null : toIso(activity.runningSince),
    lastRunFinishedAt:
      activity?.lastRunFinishedAt == null ? null : toIso(activity.lastRunFinishedAt),
    nextScheduledAt: {
      hourly: activity === null ? null : toIso(activity.nextHourlyAt),
      fullRefresh: activity === null ? null : toIso(activity.nextFullRefreshAt),
    },
    lastCronAt: {
      hourly: isoOrNull(activity?.lastCronAt.hourly),
      fullRefresh: isoOrNull(activity?.lastCronAt.fullRefresh),
      portalKeepalive: isoOrNull(activity?.lastCronAt.portalKeepalive),
    },
  };
}

function isoOrNull(seconds: number | null | undefined): string | null {
  return seconds == null ? null : toIso(seconds);
}

/** A `resource_sync` row's freshness: how old the last refresh is, and when it counts as stale. */
export function freshnessOf(lastFullAt: number | null, now: number) {
  return {
    staleAfterHours: STALE_AFTER_SECONDS / 3600,
    ageHours: lastFullAt === null ? null : Math.max(0, Math.floor((now - lastFullAt) / 3600)),
  };
}

/** The stable problem codes, in the order `list_health_systems` documents them. */
export type HealthProblem =
  | "needs_reauth"
  | "portal_needs_reauth"
  | "portal_not_signed_in"
  | "sync_failing"
  | "stale"
  | "last_sync_failed"
  | "resource_sync_failed";

/**
One health system's verdict: `healthy` and the `problems` that make it not. A
disabled health system is not synced, so it is never unhealthy for not being.
*/
export function verdictOf(
  healthSystem: HealthSystemInfo,
  health: SyncHealth,
  now: number,
): { healthy: boolean; problems: HealthProblem[] } {
  if (!healthSystem.enabled) return { healthy: true, problems: [] };
  const { portal } = healthSystem;
  const problems: HealthProblem[] = [];

  if (healthSystem.status === "needs_reauth") problems.push("needs_reauth");
  if (portal?.state === "needs_reauth") problems.push("portal_needs_reauth");
  if (portal?.state === "none") problems.push("portal_not_signed_in");

  const failing = health.alerts.some((alert) => {
    const parsed = subjectOf(alert.subject);
    return (
      alert.kind === "sync_failing" &&
      parsed?.healthSystemId === healthSystem.id &&
      (parsed.kind === "health_system" || parsed.kind === "portal")
    );
  });
  if (failing) problems.push("sync_failing");

  // A connection that is not connected has no refresh to be late; one that is, and
  // has never finished a refresh, is not healthy either.
  const fhirStale =
    healthSystem.status === "connected" &&
    (healthSystem.lastFullRefreshAt === null ||
      now - healthSystem.lastFullRefreshAt > STALE_AFTER_SECONDS);
  const portalStale =
    portal?.state === "active" &&
    (portal.lastOkAt === null || now - portal.lastOkAt > PORTAL_STALE_AFTER_SECONDS);
  if (fhirStale || portalStale) problems.push("stale");

  if (
    healthSystem.status === "error" ||
    healthSystem.lastErrorCode !== null ||
    (portal?.lastErrorCode ?? null) !== null
  ) {
    problems.push("last_sync_failed");
  }
  // Whatever the streaks say: a health system whose coverage reports a clinical
  // type `failed` is never called healthy.
  if (health.failedSearches.some((entry) => entry.healthSystemId === healthSystem.id)) {
    problems.push("resource_sync_failed");
  }
  return { healthy: problems.length === 0, problems };
}
