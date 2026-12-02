// What is not healthy right now, from the real tables: `alerts`, `sync_failures`
// and `run_log` through get_sync_status, and the verdict on list_health_systems.
// Also the real cron constants, run through the schedule math the sync_activity
// row uses, so a schedule the math cannot read fails here and not in production.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { makeCtx } from "../../../src/db/client.ts";
import { makeRepos } from "../../../src/db/index.ts";
import { makeToolDeps } from "../../../src/mcp/deps-d1.ts";
import { registerTools } from "../../../src/mcp/tools/index.ts";
import { nextCronRun } from "../../../src/sync/cron-next.ts";
import { CRON_FULL_REFRESH, CRON_HOURLY } from "../../../src/sync/scheduled.ts";
import { resetDb } from "../db/helpers.ts";

import type { Repos } from "../../../src/db/index.ts";
import type { Env } from "../../../src/env.ts";
import type { SyncEngine } from "../../../src/mcp/deps-d1.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** 2026-06-01T00:00:00Z. */
const NOW = 1_780_272_000;

function randomDataKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCodePoint(...bytes));
}

const TEST_ENV = { ...env, DATA_KEY: randomDataKey() } as unknown as Env;

const time = { now: NOW };

function repos(): Repos {
  return makeRepos(makeCtx(env.DB, TEST_ENV, { now: () => time.now }));
}

async function connect(engine?: SyncEngine): Promise<Client> {
  const server = new McpServer({ name: "Healthy", version: "test" });
  registerTools(
    server,
    makeToolDeps({
      env: TEST_ENV,
      caller: { clientId: "client-int", grantId: "grant-int" },
      now: () => time.now,
      ...(engine !== undefined && { syncEngine: engine }),
    }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "test" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

async function answer(
  client: Client,
  tool: string,
): Promise<{ items: Record<string, unknown>[]; warnings: string[] }> {
  const result = (await client.callTool({ name: tool, arguments: {} })) as CallToolResult;
  const first = result.content[0];
  const text = first?.type === "text" ? first.text : "";
  return JSON.parse(text) as { items: Record<string, unknown>[]; warnings: string[] };
}

async function items(client: Client, tool: string): Promise<Record<string, unknown>[]> {
  const { items: rows } = await answer(client, tool);
  return rows;
}

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

async function seedHealthSystem(): Promise<string> {
  const db = repos();
  const healthSystem = await db.healthSystems.create({
    vendor: "epic",
    displayName: "Example Health",
    fhirBaseUrl: "https://a.fhir.example.test/R4",
    environment: "sandbox",
  });
  await db.connections.upsertTokens(healthSystem.id, {
    patientFhirId: "synthetic-patient",
    accessToken: "seeded-access-token",
    accessExpiresAt: NOW + 3600,
    refreshToken: "seeded-refresh-token",
    scope: "patient/Encounter.rs",
    status: "connected",
  });
  return healthSystem.id;
}

beforeEach(async () => {
  await resetDb();
  time.now = NOW;
});

describe("the schedule behind sync_activity", () => {
  it("reads both real cron constants", () => {
    expect(nextCronRun(CRON_HOURLY, NOW)).toBe(NOW + 7 * 60);
    expect(nextCronRun(CRON_FULL_REFRESH, NOW)).toBe(NOW + 2 * 3600 + 23 * 60);
  });
});

describe("get_sync_status over the real alert, streak and run tables", () => {
  it("lists an open alert and a failing streak with when each began, and none once resolved", async () => {
    const healthSystemId = await seedHealthSystem();
    const db = repos();
    time.now = NOW - 6 * 3600;
    await db.alerts.openOrGet(
      `health_system:${healthSystemId}`,
      "sync_failing",
      "upstream_unavailable",
    );
    await db.syncFailures.fail(
      `health_system:${healthSystemId}`,
      "refresh",
      "upstream_unavailable",
    );
    time.now = NOW - 600;
    await db.syncFailures.fail(
      `health_system:${healthSystemId}`,
      "refresh",
      "upstream_unavailable",
    );
    time.now = NOW;
    const client = await connect();

    const rows = await items(client, "get_sync_status");

    expect(rows.find((row) => row.kind === "alert")).toStrictEqual({
      kind: "alert",
      alertKind: "sync_failing",
      healthSystem: "Example Health",
      healthSystemId,
      subject: "health_system",
      reasonCode: "upstream_unavailable",
      openedAt: iso(NOW - 6 * 3600),
    });
    expect(rows.find((row) => row.kind === "failing_streak")).toStrictEqual({
      kind: "failing_streak",
      healthSystem: "Example Health",
      healthSystemId,
      subject: "health_system",
      check: "refresh",
      failures: 2,
      firstFailedAt: iso(NOW - 6 * 3600),
      lastFailedAt: iso(NOW - 600),
      lastErrorCode: "upstream_unavailable",
    });
    const listed = await items(client, "list_health_systems");
    // A connection that has never finished a refresh is stale as well.
    expect(listed[0]).toMatchObject({ healthy: false, problems: ["sync_failing", "stale"] });

    await db.alerts.resolve(`health_system:${healthSystemId}`);
    await db.syncFailures.clear(`health_system:${healthSystemId}`, "refresh");
    const after = await items(await connect(), "get_sync_status");
    expect(after.some((row) => row.kind === "alert" || row.kind === "failing_streak")).toBe(false);
  });

  it("reports an open run as running since it began, and a finished one as the last run", async () => {
    await seedHealthSystem();
    const db = repos();
    time.now = NOW - 7200;
    const finished = await db.runLog.start("full");
    time.now = NOW - 3600;
    await db.runLog.finish(finished, { ok: true });
    time.now = NOW - 120;
    await db.runLog.start("calendar");
    // The heartbeats each cron stamps as it starts (cron-heartbeat.ts).
    time.now = NOW - 53 * 60;
    await db.cronHeartbeats.start("hourly");
    time.now = NOW - 600;
    await db.cronHeartbeats.start("portal_keepalive");
    time.now = NOW;

    const rows = await items(await connect(), "get_sync_status");

    expect(rows.find((row) => row.kind === "sync_activity")).toStrictEqual({
      kind: "sync_activity",
      running: { refresh: false, calendar: true },
      runningSince: iso(NOW - 120),
      lastRunFinishedAt: iso(NOW - 3600),
      nextScheduledAt: { hourly: iso(NOW + 7 * 60), fullRefresh: iso(NOW + 2 * 3600 + 23 * 60) },
      // A schedule not seen since the heartbeat existed is null, not a guess.
      lastCronAt: {
        hourly: iso(NOW - 53 * 60),
        fullRefresh: null,
        portalKeepalive: iso(NOW - 600),
      },
    });
  });

  it("says nothing is running, and when the last run finished, when there is no open run", async () => {
    await seedHealthSystem();

    const rows = await items(await connect(), "get_sync_status");

    expect(rows.find((row) => row.kind === "sync_activity")).toMatchObject({
      running: { refresh: false, calendar: false },
      runningSince: null,
      lastRunFinishedAt: null,
    });
  });

  it("ignores a run row left open by an invocation that died long ago", async () => {
    await seedHealthSystem();
    time.now = NOW - 3 * 3600;
    await repos().runLog.start("full");
    time.now = NOW;

    const rows = await items(await connect(), "get_sync_status");

    expect(rows.find((row) => row.kind === "sync_activity")).toMatchObject({
      running: { refresh: false, calendar: false },
      runningSince: null,
    });
  });
});

const unreachable = (): Promise<never> => Promise.reject(new Error("unreachable"));

/** Runners that throw, as a Durable Object that is unreachable or mid-reset does. */
function brokenEngine(overrides: Partial<SyncEngine>): SyncEngine {
  return {
    startCalendarSync: unreachable,
    startFullRefresh: unreachable,
    calendarSyncBusy: unreachable,
    fullRefreshBusy: unreachable,
    portalSignInState: unreachable,
    refreshPortalMessages: unreachable,
    ...overrides,
  };
}

describe("a health system whose clinical searches failed", () => {
  it("is not healthy while coverage says a clinical type failed, streak or no streak", async () => {
    const healthSystemId = await seedHealthSystem();
    const db = repos();
    // Refreshed just now, so nothing is `stale`.
    const connection = await db.connections.getForHealthSystem(healthSystemId);
    await db.connections.recordSync(connection?.id ?? "", "full");
    // A read by id that failed, and a type the organisation does not offer: neither counts.
    await db.fhirSyncState.record(healthSystemId, "Practitioner", {
      ok: false,
      errorCode: "upstream_error",
    });
    await db.fhirSyncState.record(healthSystemId, "Specimen", {
      ok: false,
      errorCode: "unsupported",
    });
    await db.fhirSyncState.record(healthSystemId, "Condition", { ok: true, errorCode: null });

    const before = await items(await connect(), "list_health_systems");
    expect(before[0]).toMatchObject({ healthy: true, problems: [] });

    await db.fhirSyncState.record(healthSystemId, "Condition", {
      ok: false,
      errorCode: "upstream_unavailable",
    });

    const listed = await items(await connect(), "list_health_systems");
    expect(listed[0]).toMatchObject({ healthy: false, problems: ["resource_sync_failed"] });
    const status = await items(await connect(), "get_sync_status");
    expect(status.find((row) => row.kind === "health_system")).toMatchObject({
      healthy: false,
      problems: ["resource_sync_failed"],
    });
  });
});

describe("a runner that does not answer", () => {
  it("leaves running unknown, warns, and still returns the alerts and the resource rows", async () => {
    const healthSystemId = await seedHealthSystem();
    await repos().alerts.openOrGet(`health_system:${healthSystemId}`, "sync_failing", "x");

    const result = await answer(await connect(brokenEngine({})), "get_sync_status");

    expect(result.warnings).toContain("sync_activity_unavailable");
    expect(result.items.find((row) => row.kind === "sync_activity")).toMatchObject({
      running: { refresh: null, calendar: null },
    });
    expect(result.items.some((row) => row.kind === "alert")).toBe(true);
  });

  it("is still sure about a refresh an open run row shows, and unsure only about the calendar", async () => {
    await seedHealthSystem();
    await repos().runLog.start("full");

    const result = await answer(await connect(brokenEngine({})), "get_sync_status");

    expect(result.items.find((row) => row.kind === "sync_activity")).toMatchObject({
      running: { refresh: true, calendar: null },
    });
  });

  it("reports one that answers false as false, not unknown", async () => {
    await seedHealthSystem();
    const engine = brokenEngine({
      calendarSyncBusy: () => Promise.resolve(false),
      fullRefreshBusy: () => Promise.resolve(false),
    });

    const result = await answer(await connect(engine), "get_sync_status");

    expect(result.warnings).not.toContain("sync_activity_unavailable");
    expect(result.items.find((row) => row.kind === "sync_activity")).toMatchObject({
      running: { refresh: false, calendar: false },
    });
  });
});
