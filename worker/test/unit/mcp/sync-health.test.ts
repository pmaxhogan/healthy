// "Is anything not healthy right now, and since when?" from one call: the
// `healthy`/`problems` verdict on list_health_systems, and the alert,
// failing_streak and sync_activity rows (and the freshness fields) on
// get_sync_status, over the in-memory transport with faked dependencies.
//
// Every id and name is synthetic.

import { beforeEach, describe, expect, it } from "vitest";

import { buildRules } from "../../../src/policy/rules.ts";

import {
  HEALTH_SYSTEM_A,
  HEALTH_SYSTEM_B,
  NAME_A,
  NOW,
  callTool,
  connectTools,
  fakeDeps,
  fakeState,
} from "./helpers.ts";

import type { HealthSystemInfo, PortalAccountInfo } from "../../../src/mcp/deps.ts";
import type { PolicyRuleInput } from "../../../src/policy/rules.ts";
import type { FakeState } from "./helpers.ts";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
const deny = (rule: PolicyRuleInput) => buildRules([rule]);

/** A health system whose sync is healthy: refreshed an hour ago, portal read an hour ago. */
function sound(id: string, overrides: Partial<HealthSystemInfo> = {}): HealthSystemInfo {
  return {
    id,
    displayName: id === HEALTH_SYSTEM_A ? NAME_A : "Other Clinic",
    environment: "sandbox",
    portalUrl: null,
    enabled: true,
    status: "connected",
    lastSyncAt: NOW - 3600,
    lastFullRefreshAt: NOW - 3600,
    lastErrorCode: null,
    needsReauthSince: null,
    portal: null,
    ...overrides,
  };
}

function portal(overrides: Partial<PortalAccountInfo> = {}): PortalAccountInfo {
  return {
    state: "active",
    hasCredentials: true,
    lastOkAt: NOW - 3600,
    lastErrorCode: null,
    needsReauthSince: null,
    ...overrides,
  };
}

const world: { state: FakeState; client: Client } = {
  state: fakeState(),
  client: undefined as unknown as Client,
};

async function connect(): Promise<void> {
  world.client = await connectTools(fakeDeps(world.state));
}

beforeEach(async () => {
  world.state = fakeState({
    healthSystems: [sound(HEALTH_SYSTEM_A), sound(HEALTH_SYSTEM_B)],
  });
  await connect();
});

function rowFor(items: Record<string, unknown>[], healthSystemId: string) {
  const row = items.find((item) => item.healthSystemId === healthSystemId);
  if (row === undefined) throw new Error(`no row for ${healthSystemId}`);
  return row;
}

describe("list_health_systems: healthy and problems", () => {
  it("is healthy with no problems when everything is current", async () => {
    const answer = await callTool(world.client, "list_health_systems");

    for (const row of answer.items) expect(row).toMatchObject({ healthy: true, problems: [] });
  });

  it("names a connection that needs re-authorising, with its error", async () => {
    world.state.healthSystems = [
      sound(HEALTH_SYSTEM_A, {
        status: "needs_reauth",
        needsReauthSince: NOW - 7200,
        lastErrorCode: "upstream_auth",
      }),
      sound(HEALTH_SYSTEM_B),
    ];

    const answer = await callTool(world.client, "list_health_systems");

    expect(rowFor(answer.items, HEALTH_SYSTEM_A)).toMatchObject({
      healthy: false,
      problems: ["needs_reauth", "last_sync_failed"],
    });
    expect(rowFor(answer.items, HEALTH_SYSTEM_B)).toMatchObject({ healthy: true });
  });

  it("names a portal that needs signing in again, and one never signed in", async () => {
    world.state.healthSystems = [
      sound(HEALTH_SYSTEM_A, {
        portal: portal({ state: "needs_reauth", lastErrorCode: "portal_session_expired" }),
      }),
      sound(HEALTH_SYSTEM_B, { portal: portal({ state: "none", lastOkAt: null }) }),
    ];

    const answer = await callTool(world.client, "list_health_systems");

    expect(rowFor(answer.items, HEALTH_SYSTEM_A)).toMatchObject({
      healthy: false,
      problems: ["portal_needs_reauth", "last_sync_failed"],
    });
    expect(rowFor(answer.items, HEALTH_SYSTEM_B)).toMatchObject({
      healthy: false,
      problems: ["portal_not_signed_in"],
    });
  });

  it("is stale past thirteen hours without a refresh, and for a signed-in portal past six", async () => {
    world.state.healthSystems = [
      sound(HEALTH_SYSTEM_A, { lastFullRefreshAt: NOW - 14 * 3600 }),
      sound(HEALTH_SYSTEM_B, { portal: portal({ lastOkAt: NOW - 7 * 3600 }) }),
    ];

    const answer = await callTool(world.client, "list_health_systems");

    expect(rowFor(answer.items, HEALTH_SYSTEM_A)).toMatchObject({
      healthy: false,
      problems: ["stale"],
    });
    expect(rowFor(answer.items, HEALTH_SYSTEM_B)).toMatchObject({
      healthy: false,
      problems: ["stale"],
    });
  });

  it("is not stale just inside the line, and a portal-only health system has no refresh to be late", async () => {
    world.state.healthSystems = [
      sound(HEALTH_SYSTEM_A, { lastFullRefreshAt: NOW - 13 * 3600 }),
      sound(HEALTH_SYSTEM_B, {
        status: "not_connected",
        lastFullRefreshAt: null,
        lastSyncAt: null,
        portal: portal(),
      }),
    ];

    const answer = await callTool(world.client, "list_health_systems");

    for (const row of answer.items) expect(row).toMatchObject({ healthy: true, problems: [] });
  });

  it("is sync_failing while a sync_failing alert is open for the health system or its portal", async () => {
    world.state.syncHealth = {
      alerts: [
        {
          kind: "sync_failing",
          subject: `health_system:${HEALTH_SYSTEM_A}`,
          reasonCode: "upstream_unavailable",
          openedAt: NOW - 5 * 3600,
        },
        {
          kind: "sync_failing",
          subject: `portal:${HEALTH_SYSTEM_B}`,
          reasonCode: "portal_parse_failed",
          openedAt: NOW - 3600,
        },
      ],
      streaks: [],
    };

    const answer = await callTool(world.client, "list_health_systems");

    expect(rowFor(answer.items, HEALTH_SYSTEM_A)).toMatchObject({
      healthy: false,
      problems: ["sync_failing"],
    });
    expect(rowFor(answer.items, HEALTH_SYSTEM_B)).toMatchObject({
      healthy: false,
      problems: ["sync_failing"],
    });
  });

  it("does not count a streak that has not become an alert, or a reconnect alert, as sync_failing", async () => {
    world.state.syncHealth = {
      alerts: [
        {
          kind: "reconnect",
          subject: `health_system:${HEALTH_SYSTEM_A}`,
          reasonCode: "upstream_auth",
          openedAt: NOW - 3600,
        },
      ],
      streaks: [
        {
          subject: `health_system:${HEALTH_SYSTEM_B}`,
          check: "refresh",
          failures: 2,
          firstFailedAt: NOW - 8000,
          lastFailedAt: NOW - 400,
          lastErrorCode: "upstream_unavailable",
        },
      ],
    };

    const answer = await callTool(world.client, "list_health_systems");

    for (const row of answer.items) expect(row.problems).not.toContain("sync_failing");
  });

  it("never calls a disabled health system unhealthy", async () => {
    world.state.healthSystems = [
      sound(HEALTH_SYSTEM_A, { enabled: false, status: "needs_reauth", lastFullRefreshAt: null }),
      sound(HEALTH_SYSTEM_B),
    ];

    const answer = await callTool(world.client, "list_health_systems");

    expect(rowFor(answer.items, HEALTH_SYSTEM_A)).toMatchObject({ healthy: true, problems: [] });
  });

  it("lets a script ask whether anything at all is wrong", async () => {
    world.state.healthSystems = [
      sound(HEALTH_SYSTEM_A, { lastFullRefreshAt: NOW - 20 * 3600 }),
      sound(HEALTH_SYSTEM_B),
    ];

    const answer = await callTool(world.client, "list_health_systems", {
      jq: "any(.[]; .healthy == false)",
    });

    expect(answer.items).toStrictEqual([true]);
  });
});

describe("get_sync_status: what is wrong right now", () => {
  beforeEach(async () => {
    world.state.syncHealth = {
      alerts: [
        {
          kind: "sync_failing",
          subject: `health_system:${HEALTH_SYSTEM_A}`,
          reasonCode: "upstream_unavailable",
          openedAt: NOW - 6 * 3600,
        },
        {
          kind: "reconnect",
          subject: `portal:${HEALTH_SYSTEM_B}`,
          reasonCode: null,
          openedAt: NOW - 3600,
        },
        { kind: "sync_failing", subject: "google", reasonCode: "x", openedAt: NOW - 1800 },
        { kind: "hc_parked", subject: "device:dev-1", reasonCode: "y", openedAt: NOW - 900 },
      ],
      streaks: [
        {
          subject: `health_system:${HEALTH_SYSTEM_A}`,
          check: "refresh",
          failures: 4,
          firstFailedAt: NOW - 16 * 3600,
          lastFailedAt: NOW - 600,
          lastErrorCode: "upstream_unavailable",
        },
        {
          subject: `portal:${HEALTH_SYSTEM_B}`,
          check: "messages",
          failures: 3,
          firstFailedAt: NOW - 5 * 3600,
          lastFailedAt: NOW - 1200,
          lastErrorCode: "portal_parse_failed",
        },
      ],
    };
    await connect();
  });

  it("gives one alert row per open alert, with what, about whom, why and since when", async () => {
    const answer = await callTool(world.client, "get_sync_status");

    const alerts = answer.items.filter((item) => item.kind === "alert");
    expect(alerts).toStrictEqual([
      {
        kind: "alert",
        alertKind: "sync_failing",
        healthSystem: NAME_A,
        healthSystemId: HEALTH_SYSTEM_A,
        subject: "health_system",
        reasonCode: "upstream_unavailable",
        openedAt: iso(NOW - 6 * 3600),
      },
      {
        kind: "alert",
        alertKind: "reconnect",
        healthSystem: "Other Clinic",
        healthSystemId: HEALTH_SYSTEM_B,
        subject: "portal",
        reasonCode: null,
        openedAt: iso(NOW - 3600),
      },
      {
        kind: "alert",
        alertKind: "sync_failing",
        subject: "google",
        reasonCode: "x",
        openedAt: iso(NOW - 1800),
      },
      {
        kind: "alert",
        alertKind: "hc_parked",
        subject: "device",
        reasonCode: "y",
        openedAt: iso(NOW - 900),
      },
    ]);
  });

  it("reports the silences, with a subject that names no id, and a phone's only with the phone tools", async () => {
    world.state.syncHealth = {
      alerts: [
        {
          kind: "cron_stale",
          subject: "cron:hourly",
          reasonCode: "cron_not_firing",
          openedAt: NOW - 60,
        },
        {
          kind: "mail_rejected",
          subject: "mail",
          reasonCode: "mail_not_allowed",
          openedAt: NOW - 50,
        },
        {
          kind: "hc_upload_stale",
          subject: "upload:dev-1",
          reasonCode: "hc_upload_stale",
          openedAt: NOW - 40,
        },
        {
          kind: "hc_stuck",
          subject: "hc_runner:dev-1",
          reasonCode: "hc_stuck",
          openedAt: NOW - 30,
        },
      ],
      streaks: [],
    };
    await connect();

    const answer = await callTool(world.client, "get_sync_status");

    expect(
      answer.items
        .filter((item) => item.kind === "alert")
        .map((item) => [item.alertKind, item.subject]),
    ).toStrictEqual([
      ["cron_stale", "cron"],
      ["mail_rejected", "mail"],
      ["hc_upload_stale", "device"],
      ["hc_stuck", "device"],
    ]);

    world.state.rules = deny({ rule_type: "tool", target: "hc_sync_status" });
    await connect();
    const denied = await callTool(world.client, "get_sync_status");
    expect(
      denied.items.filter((item) => item.kind === "alert").map((item) => item.alertKind),
    ).toStrictEqual(["cron_stale", "mail_rejected"]);
  });

  it("gives one failing_streak row per failing pass", async () => {
    const answer = await callTool(world.client, "get_sync_status");

    expect(answer.items.filter((item) => item.kind === "failing_streak")).toStrictEqual([
      {
        kind: "failing_streak",
        healthSystem: NAME_A,
        healthSystemId: HEALTH_SYSTEM_A,
        subject: "health_system",
        check: "refresh",
        failures: 4,
        firstFailedAt: iso(NOW - 16 * 3600),
        lastFailedAt: iso(NOW - 600),
        lastErrorCode: "upstream_unavailable",
      },
      {
        kind: "failing_streak",
        healthSystem: "Other Clinic",
        healthSystemId: HEALTH_SYSTEM_B,
        subject: "portal",
        check: "messages",
        failures: 3,
        firstFailedAt: iso(NOW - 5 * 3600),
        lastFailedAt: iso(NOW - 1200),
        lastErrorCode: "portal_parse_failed",
      },
    ]);
  });

  it("omits an alert and a streak whose health system the owner hides", async () => {
    world.state.rules = deny({ rule_type: "health_system", target: HEALTH_SYSTEM_A });
    await connect();

    const answer = await callTool(world.client, "get_sync_status");

    const rows = answer.items.filter(
      (item) => item.kind === "alert" || item.kind === "failing_streak",
    );
    expect(rows.map((row) => row.healthSystemId)).toStrictEqual([
      HEALTH_SYSTEM_B,
      undefined,
      undefined,
      HEALTH_SYSTEM_B,
    ]);
    expect(answer.text).not.toContain(HEALTH_SYSTEM_A);
    expect(answer.text).not.toContain(NAME_A);
  });

  it("omits a phone's alert when the owner denies the phone status tool", async () => {
    world.state.rules = deny({ rule_type: "tool", target: "hc_sync_status" });
    await connect();

    const answer = await callTool(world.client, "get_sync_status");

    expect(answer.items.some((item) => item.subject === "device")).toBe(false);
    expect(answer.items.filter((item) => item.kind === "alert")).toHaveLength(3);
  });

  it("gives one sync_activity row: what is running, when it began, and when the next runs are due (UTC)", async () => {
    world.state.sync.activity = {
      ...world.state.sync.activity,
      calendarRunning: true,
      runningSince: NOW - 120,
    };
    world.state.sync.fullRefreshInFlight.add(HEALTH_SYSTEM_B);
    await connect();

    const answer = await callTool(world.client, "get_sync_status");

    expect(answer.items.filter((item) => item.kind === "sync_activity")).toStrictEqual([
      {
        kind: "sync_activity",
        running: { refresh: true, calendar: true },
        runningSince: iso(NOW - 120),
        lastRunFinishedAt: iso(NOW - 600),
        nextScheduledAt: { hourly: iso(NOW + 7 * 60), fullRefresh: iso(NOW + 2 * 3600 + 23 * 60) },
        lastCronAt: {
          hourly: iso(NOW - 53 * 60),
          fullRefresh: iso(NOW - 97 * 60),
          portalKeepalive: iso(NOW - 600),
        },
      },
    ]);
  });

  it("still answers every other row, with running unknown and a warning, when the engine cannot be asked", async () => {
    world.state.sync.activityThrows = true;
    await connect();

    const answer = await callTool(world.client, "get_sync_status");

    expect(answer.isError).toBe(false);
    expect(answer.warnings).toContain("sync_activity_unavailable");
    expect(answer.items.find((item) => item.kind === "sync_activity")).toStrictEqual({
      kind: "sync_activity",
      running: { refresh: null, calendar: null },
      runningSince: null,
      lastRunFinishedAt: null,
      nextScheduledAt: { hourly: null, fullRefresh: null },
      lastCronAt: { hourly: null, fullRefresh: null, portalKeepalive: null },
    });
    // The rows that are needed exactly then are all still there.
    expect(answer.items.filter((item) => item.kind === "alert")).toHaveLength(4);
    expect(answer.items.filter((item) => item.kind === "failing_streak")).toHaveLength(2);
    expect(answer.items.some((item) => item.kind === "resource_sync")).toBe(true);
  });

  it("says nothing about unavailability when the engine answered", async () => {
    const answer = await callTool(world.client, "get_sync_status");

    expect(answer.warnings).not.toContain("sync_activity_unavailable");
  });

  it("does not count a queued refresh for a health system the owner hides", async () => {
    world.state.rules = deny({ rule_type: "health_system", target: HEALTH_SYSTEM_B });
    world.state.sync.fullRefreshInFlight.add(HEALTH_SYSTEM_B);
    await connect();

    const answer = await callTool(world.client, "get_sync_status");

    expect(answer.items.find((item) => item.kind === "sync_activity")).toMatchObject({
      running: { refresh: false, calendar: false },
      runningSince: null,
    });
  });

  it("answers everything not healthy right now, with when it started, in one jq", async () => {
    const answer = await callTool(world.client, "get_sync_status", {
      healthSystems: [HEALTH_SYSTEM_A],
      jq: `.[] | select(.kind == "alert" or .kind == "failing_streak") | {kind, healthSystemId, what: (.alertKind // .check), since: (.openedAt // .firstFailedAt)}`,
    });

    expect(answer.items).toStrictEqual([
      {
        kind: "alert",
        healthSystemId: HEALTH_SYSTEM_A,
        what: "sync_failing",
        since: iso(NOW - 6 * 3600),
      },
      // The google, sync and device alerts belong to no health system; they come too.
      { kind: "alert", healthSystemId: null, what: "sync_failing", since: iso(NOW - 1800) },
      { kind: "alert", healthSystemId: null, what: "hc_parked", since: iso(NOW - 900) },
      {
        kind: "failing_streak",
        healthSystemId: HEALTH_SYSTEM_A,
        what: "refresh",
        since: iso(NOW - 16 * 3600),
      },
    ]);
  });
});

describe("get_sync_status: freshness on each resource row", () => {
  it("says how old the last refresh is, and null when there was none", async () => {
    world.state.syncStatus = [
      {
        healthSystemId: HEALTH_SYSTEM_A,
        resourceType: "Condition",
        lastFullAt: NOW - 5 * 3600 - 59,
        lastOk: true,
        lastErrorCode: null,
        warnings: [],
      },
      {
        healthSystemId: HEALTH_SYSTEM_A,
        resourceType: "Goal",
        lastFullAt: null,
        lastOk: false,
        lastErrorCode: "unsupported",
        warnings: [],
      },
    ];
    await connect();

    const answer = await callTool(world.client, "get_sync_status");

    const rows = answer.items.filter((item) => item.kind === "resource_sync");
    expect(rows[0]).toMatchObject({ resourceType: "Condition", ageHours: 5, staleAfterHours: 13 });
    expect(rows[1]).toMatchObject({ resourceType: "Goal", ageHours: null, staleAfterHours: 13 });
  });
});
