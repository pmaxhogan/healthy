// The compact `get_changes` envelope: problems-only coverage with a summary,
// `trackingSince` as {default, exceptions}, and the two window warnings with
// their collapse. A synthetic record of five health systems and every tracked
// type; every id is made up.

import { beforeEach, describe, expect, it } from "vitest";

import {
  ITEM_TYPES,
  PORTAL_MESSAGE_TYPE,
  PORTAL_VISIT_TYPE,
  TRACKED_FHIR_TYPES,
} from "../../../src/db/item-vocabulary.ts";
import { UNSUPPORTED_ERROR_CODE } from "../../../src/sync/sync-state-codes.ts";

import { NOW, callTool, connectTools, fakeDeps, fakeState } from "./helpers.ts";

import type { HealthSystemInfo } from "../../../src/mcp/deps.ts";
import type { FakeState } from "./helpers.ts";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

const TOOL = "get_changes";
const HOUR = 3600;
const DAY = 86_400;
/** When tracking began for every pair of the synthetic record. */
const TRACKED_AT = NOW - 30 * DAY;
const SHARED = new Date(TRACKED_AT * 1000).toISOString();
const HEALTH_SYSTEMS = ["hs_1", "hs_2", "hs_3", "hs_4", "hs_5"];
// eslint-disable-next-line unicorn/prefer-iterator-to-array -- Iterator#toArray() needs a lib newer than the ES2022 one this Worker compiles against.
const TYPES = [...ITEM_TYPES.keys()];
const FHIR_TYPES: readonly string[] = TRACKED_FHIR_TYPES;
/** A window starting an hour ago: inside tracking, and shorter than any sync cadence. */
const SINCE_HOUR = new Date((NOW - HOUR) * 1000).toISOString();
const SINCE_TWO_DAYS = new Date((NOW - 2 * DAY) * 1000).toISOString();

function healthSystem(id: string): HealthSystemInfo {
  return {
    id,
    displayName: `Synthetic ${id}`,
    environment: "sandbox",
    portalUrl: "https://portal.example.test",
    enabled: true,
    status: "connected",
    lastSyncAt: NOW - HOUR,
    lastFullRefreshAt: NOW - 3 * HOUR,
    lastErrorCode: null,
    needsReauthSince: null,
    portal: {
      state: "active",
      hasCredentials: true,
      lastOkAt: NOW - 600,
      lastErrorCode: null,
      needsReauthSince: null,
    },
  };
}

interface World {
  state: FakeState;
  client: Client;
}

const world = { state: undefined, client: undefined } as unknown as World;

/** A healthy record: every pair read an hour ago or less, tracked since the same instant. */
function healthyRecord(): FakeState {
  const state = fakeState({ healthSystems: HEALTH_SYSTEMS.map((id) => healthSystem(id)) });
  state.syncStatus = HEALTH_SYSTEMS.flatMap((healthSystemId) =>
    TRACKED_FHIR_TYPES.map((resourceType) => ({
      healthSystemId,
      resourceType,
      lastFullAt: NOW - 3 * HOUR,
      lastOk: true,
      lastErrorCode: null,
      warnings: [],
    })),
  );
  state.messageSync = HEALTH_SYSTEMS.map((healthSystemId) => ({
    healthSystemId,
    lastAttemptAt: NOW - 600,
    lastOkAt: NOW - 600,
    lastErrorCode: null,
    complete: true,
    gaps: [],
  }));
  state.pageSync = HEALTH_SYSTEMS.flatMap((healthSystemId) =>
    (["referrals", "orders", "documents"] as const).map((page) => ({
      healthSystemId,
      page,
      lastAttemptAt: NOW - 600,
      lastOkAt: NOW - 600,
      lastErrorCode: null,
      complete: true,
      count: 1,
      gaps: [],
    })),
  );
  state.tracking = HEALTH_SYSTEMS.flatMap((healthSystemId) =>
    TYPES.map((itemType) => ({ healthSystemId, itemType, trackingSince: TRACKED_AT })),
  );
  return state;
}

/** Mark one pair as an organisation that does not offer the type: no tracking, no warning. */
function makeUnsupportedSpecimen(state: FakeState, healthSystemId: string): void {
  const row = state.syncStatus.find(
    (entry) => entry.healthSystemId === healthSystemId && entry.resourceType === "Specimen",
  );
  if (row === undefined) throw new Error("no such pair");
  Object.assign(row, { lastOk: false, lastFullAt: null, lastErrorCode: UNSUPPORTED_ERROR_CODE });
  state.tracking = state.tracking.filter(
    (entry) => !(entry.healthSystemId === healthSystemId && entry.itemType === "Specimen"),
  );
}

async function connect(state: FakeState): Promise<void> {
  world.state = state;
  world.client = await connectTools(fakeDeps(state));
}

async function ask(args: Record<string, unknown>) {
  const answer = await callTool(world.client, TOOL, args);
  return { answer, body: JSON.parse(answer.text) as Record<string, unknown> };
}

function setSync(
  healthSystemId: string,
  type: string,
  patch: Partial<FakeState["syncStatus"][number]>,
): void {
  const row = world.state.syncStatus.find(
    (entry) => entry.healthSystemId === healthSystemId && entry.resourceType === type,
  );
  if (row === undefined) throw new Error("no such pair");
  Object.assign(row, patch);
}

function setTracking(healthSystemId: string, type: string, trackingSince: number | null): void {
  world.state.tracking = world.state.tracking.filter(
    (entry) => !(entry.healthSystemId === healthSystemId && entry.itemType === type),
  );
  if (trackingSince !== null) {
    world.state.tracking.push({ healthSystemId, itemType: type, trackingSince });
  }
}

beforeEach(async () => {
  const state = healthyRecord();
  makeUnsupportedSpecimen(state, "hs_1");
  makeUnsupportedSpecimen(state, "hs_2");
  await connect(state);
});

describe("get_changes: the compact default", () => {
  it("answers a healthy record with no change in a handful of bytes", async () => {
    const { answer, body } = await ask({ since: SINCE_TWO_DAYS });

    expect(new TextEncoder().encode(answer.text).byteLength).toBeLessThan(1500);
    expect(body.items).toStrictEqual([]);
    expect(body.warnings).toStrictEqual([]);
    expect(body.coverage).toStrictEqual([]);
    expect(body.trackingSince).toStrictEqual({ default: SHARED, exceptions: [] });
    // Five health systems x every tracked type, two of them unsupported.
    expect(body.coverageSummary).toStrictEqual({ ok: 113, unsupported: 2 });
    expect(TYPES).toHaveLength(23);
  });

  it("carries each portal page gap as the page tools' warning, expected ones too", async () => {
    const documents = world.state.pageSync.find(
      (entry) => entry.healthSystemId === "hs_3" && entry.page === "documents",
    );
    const referrals = world.state.pageSync.find(
      (entry) => entry.healthSystemId === "hs_4" && entry.page === "referrals",
    );
    if (documents === undefined || referrals === undefined) throw new Error("no such page");
    documents.gaps = [
      { part: "result_details", reason: "unread_not_opened", count: 2 },
      { part: "result_details", reason: "backfill_pending", count: 5 },
    ];
    referrals.gaps = [{ part: "details", reason: "details_stuck", count: 1 }];

    const { answer, body } = await ask({ since: SINCE_TWO_DAYS });
    expect(body.warnings).toStrictEqual([
      "portal_page_gap:hs_3:documents:result_details:backfill_pending:5",
      "portal_page_gap:hs_3:documents:result_details:unread_not_opened:2",
      "portal_page_gap:hs_4:referrals:details:details_stuck:1",
    ]);
    // Coverage is still ok: the gaps are warnings, not problems.
    expect(body.coverage).toStrictEqual([]);
    expect(new TextEncoder().encode(answer.text).byteLength).toBeLessThan(1800);

    // A call that leaves the page's type out carries none of its gaps.
    const { body: narrowed } = await ask({ since: SINCE_TWO_DAYS, types: ["portal_referral"] });
    expect(narrowed.warnings).toStrictEqual([
      "portal_page_gap:hs_4:referrals:details:details_stuck:1",
    ]);
  });

  it("lists only the pairs that need attention in coverage, and counts every pair", async () => {
    setSync("hs_3", "Condition", { lastOk: false, lastFullAt: null, lastErrorCode: "5001" });
    setSync("hs_4", "Procedure", { lastFullAt: NOW - 20 * HOUR });
    const { body } = await ask({ since: SINCE_TWO_DAYS });

    const coverage = body.coverage as { healthSystemId: string; resourceType: string }[];
    expect(
      coverage
        .map((entry) => `${entry.healthSystemId}:${entry.resourceType}`)
        .toSorted((a, b) => a.localeCompare(b)),
    ).toStrictEqual(["hs_3:Condition", "hs_4:Procedure"]);
    expect(body.coverageSummary).toStrictEqual({ ok: 111, stale: 1, failed: 1, unsupported: 2 });
    // Coverage's own warnings are untouched by the cut.
    expect(body.warnings).toContain("sync_failed:Condition:hs_3:5001");
    expect(body.warnings).toContain("stale:Procedure:hs_4:20h");
  });

  it('returns the full coverage and one tracking row per tracked pair with detail "all"', async () => {
    const { body } = await ask({ since: SINCE_TWO_DAYS, detail: "all" });

    expect(body.coverage).toHaveLength(115);
    const tracking = body.trackingSince as Record<string, unknown>[];
    expect(tracking).toHaveLength(113);
    expect(tracking[0]).toStrictEqual({
      healthSystemId: "hs_1",
      type: expect.any(String) as string,
      trackingSince: SHARED,
    });
    expect(body.coverageSummary).toStrictEqual({ ok: 113, unsupported: 2 });
    expect(body.warnings).toStrictEqual([]);
  });

  it("states the default as the instant most pairs share, with the exceptions beside it", async () => {
    const later = NOW - 5 * DAY;
    setTracking("hs_2", "Goal", later);
    setTracking("hs_3", PORTAL_MESSAGE_TYPE, null);
    const { body } = await ask({ since: SINCE_HOUR });

    expect(body.trackingSince).toStrictEqual({
      default: SHARED,
      exceptions: [
        {
          healthSystemId: "hs_2",
          type: "Goal",
          trackingSince: new Date(later * 1000).toISOString(),
        },
        { healthSystemId: "hs_3", type: PORTAL_MESSAGE_TYPE, trackingSince: null },
      ],
    });
  });

  it("does not list an unsupported pair, a pair never read, or a type the call left out", async () => {
    const { body } = await ask({ since: SINCE_HOUR, types: ["Condition", "Specimen"] });

    expect((body.trackingSince as { exceptions: unknown[] }).exceptions).toStrictEqual([]);
    expect(body.coverageSummary).toStrictEqual({ ok: 8, unsupported: 2 });
  });

  it("leaves every other tool's answer as it was", async () => {
    const { tools } = await world.client.listTools();
    const properties = (name: string) =>
      Object.keys(tools.find((tool) => tool.name === name)?.inputSchema.properties ?? {});
    expect(properties(TOOL)).toContain("detail");
    const others = tools.filter((entry) => entry.name !== TOOL);
    for (const tool of others) {
      expect(properties(tool.name)).not.toContain("detail");
    }

    await connect(fakeState());
    const conditions = await callTool(world.client, "get_conditions", {});
    const envelope = JSON.parse(conditions.text) as Record<string, unknown>;
    expect(Object.keys(envelope)).not.toContain("coverageSummary");
    expect(conditions.coverage?.some((entry) => entry.status === "ok")).toBe(true);
  });
});

describe("get_changes: changes_window_before_tracking", () => {
  it("warns for a pair whose tracking began after the window did", async () => {
    setTracking("hs_2", "Condition", NOW - HOUR);
    const { body } = await ask({ since: SINCE_TWO_DAYS });

    expect(body.warnings).toStrictEqual(["changes_window_before_tracking:hs_2:Condition"]);
  });

  it("warns for a pair still in baseline, once it has been read", async () => {
    setTracking("hs_2", "Condition", null);
    const { body } = await ask({ since: SINCE_HOUR });

    expect(body.warnings).toStrictEqual(["changes_window_before_tracking:hs_2:Condition"]);
    expect((body.trackingSince as { exceptions: unknown[] }).exceptions).toStrictEqual([
      { healthSystemId: "hs_2", type: "Condition", trackingSince: null },
    ]);
  });

  it("says nothing for a pair that was never read, or that the organisation does not offer", async () => {
    setSync("hs_2", "Condition", { lastOk: false, lastFullAt: null, lastErrorCode: "unsupported" });
    setTracking("hs_2", "Condition", null);
    world.state.syncStatus = world.state.syncStatus.filter(
      (entry) => !(entry.healthSystemId === "hs_3" && entry.resourceType === "Goal"),
    );
    setTracking("hs_3", "Goal", null);
    const { body } = await ask({ since: SINCE_HOUR });

    // Coverage's own `never_synced` says the pair was not read; the window says nothing.
    expect(body.warnings).toStrictEqual([
      "incomplete_no_data_is_not_absence",
      "never_synced:Goal:hs_3",
    ]);
  });

  it("collapses a whole health system still in baseline to one warning", async () => {
    for (const type of TYPES) setTracking("hs_4", type, null);
    const { body } = await ask({ since: SINCE_HOUR });

    expect(body.warnings).toStrictEqual(["changes_window_before_tracking:hs_4:*"]);
  });

  it("collapses nothing when one type of the health system is fine", async () => {
    const others = TYPES.filter((entry) => entry !== "Goal");
    for (const type of others) setTracking("hs_4", type, null);
    const { body } = await ask({ since: SINCE_HOUR });

    const warnings = body.warnings as string[];
    expect(warnings).toHaveLength(22);
    expect(warnings).toContain("changes_window_before_tracking:hs_4:Condition");
    expect(warnings).not.toContain("changes_window_before_tracking:hs_4:*");
  });

  it("collapses over the types the call covers, not every type there is", async () => {
    setTracking("hs_4", "Condition", null);
    setTracking("hs_4", "Procedure", null);
    const both = await ask({ since: SINCE_HOUR, types: ["Condition", "Procedure"] });
    const one = await ask({ since: SINCE_HOUR, types: ["Condition"] });
    const all = await ask({ since: SINCE_HOUR });

    expect(both.body.warnings).toStrictEqual(["changes_window_before_tracking:hs_4:*"]);
    expect(one.body.warnings).toStrictEqual(["changes_window_before_tracking:hs_4:Condition"]);
    const listed = (all.body.warnings as string[]).toSorted((a, b) => a.localeCompare(b));
    expect(listed).toStrictEqual([
      "changes_window_before_tracking:hs_4:Condition",
      "changes_window_before_tracking:hs_4:Procedure",
    ]);
  });
});

describe("get_changes: changes_window_gap", () => {
  it("warns for a pair whose last pass failed", async () => {
    setSync("hs_2", "Condition", { lastOk: false, lastFullAt: null, lastErrorCode: "5001" });
    const { body } = await ask({ since: SINCE_HOUR, types: ["Condition"] });

    expect(body.warnings).toContain("changes_window_gap:hs_2:Condition");
  });

  it("warns for a FHIR pair last read longer ago than the refresh's stale threshold", async () => {
    setSync("hs_2", "Condition", { lastFullAt: NOW - 14 * HOUR });
    setSync("hs_2", "Goal", { lastFullAt: NOW - 12 * HOUR });
    const { body } = await ask({ since: SINCE_TWO_DAYS, types: ["Condition", "Goal"] });

    expect(body.warnings).toContain("changes_window_gap:hs_2:Condition");
    expect(body.warnings).not.toContain("changes_window_gap:hs_2:Goal");
  });

  it("warns for portal messages and visits past their own, shorter, threshold", async () => {
    world.state.messageSync = world.state.messageSync.map((entry) =>
      entry.healthSystemId === "hs_2" ? { ...entry, lastOkAt: NOW - 7 * HOUR } : entry,
    );
    world.state.healthSystems = world.state.healthSystems.map((entry) =>
      entry.id === "hs_3" && entry.portal !== null
        ? { ...entry, portal: { ...entry.portal, lastOkAt: NOW - 7 * HOUR } }
        : entry,
    );
    const { body } = await ask({
      since: SINCE_TWO_DAYS,
      types: [PORTAL_MESSAGE_TYPE, PORTAL_VISIT_TYPE],
    });

    expect((body.warnings as string[]).filter((warning) => warning.includes("gap"))).toStrictEqual([
      `changes_window_gap:hs_2:${PORTAL_MESSAGE_TYPE}`,
      `changes_window_gap:hs_3:${PORTAL_VISIT_TYPE}`,
    ]);
  });

  it("warns for a portal that needs signing in again", async () => {
    world.state.healthSystems = world.state.healthSystems.map((entry) =>
      entry.id === "hs_3" && entry.portal !== null
        ? { ...entry, portal: { ...entry.portal, state: "needs_reauth" as const } }
        : entry,
    );
    const { body } = await ask({ since: SINCE_HOUR, types: [PORTAL_VISIT_TYPE] });

    expect(body.warnings).toContain(`changes_window_gap:hs_3:${PORTAL_VISIT_TYPE}`);
  });

  it("collapses a health system none of whose types could be checked", async () => {
    for (const type of FHIR_TYPES) {
      setSync("hs_5", type, { lastOk: false, lastFullAt: null, lastErrorCode: "5001" });
    }
    world.state.messageSync = world.state.messageSync.map((entry) =>
      entry.healthSystemId === "hs_5" ? { ...entry, lastErrorCode: "session_expired" } : entry,
    );
    world.state.healthSystems = world.state.healthSystems.map((entry) =>
      entry.id === "hs_5" && entry.portal !== null
        ? { ...entry, portal: { ...entry.portal, state: "needs_reauth" as const } }
        : entry,
    );
    world.state.pageSync = world.state.pageSync.map((entry) =>
      entry.healthSystemId === "hs_5"
        ? { ...entry, lastErrorCode: "portal_session_expired" }
        : entry,
    );
    const { body } = await ask({ since: SINCE_HOUR });

    expect(
      (body.warnings as string[]).filter((warning) => warning.startsWith("changes_window")),
    ).toStrictEqual(["changes_window_gap:hs_5:*"]);
  });

  it("does not raise a gap for a window shorter than the sync cadence on a healthy record", async () => {
    // Every pair was last read three hours ago and the window is thirty minutes.
    const since = new Date((NOW - 1800) * 1000).toISOString();
    const { answer, body } = await ask({ since });

    expect(answer.warnings).toStrictEqual([]);
    expect(body.coverage).toStrictEqual([]);
  });
});

function cursorFrom(from: number): string {
  return `c1.0.${String(from)}`;
}

describe("get_changes: the cursor's window", () => {
  it("judges the window from where the cursor says it starts", async () => {
    setTracking("hs_2", "Condition", NOW - 2 * HOUR);
    const early = await ask({ cursor: cursorFrom(NOW - DAY) });
    const late = await ask({ cursor: cursorFrom(NOW - HOUR) });

    expect(early.body.warnings).toStrictEqual(["changes_window_before_tracking:hs_2:Condition"]);
    expect(late.body.warnings).toStrictEqual([]);
  });

  it("carries the time of a complete answer into the next, so a daily walk stays quiet", async () => {
    const first = await ask({ since: SINCE_TWO_DAYS });
    const second = await ask({ cursor: first.body.cursor });

    expect(first.body.cursor).toBe(`c1.0.${String(NOW)}`);
    expect(second.body.warnings).toStrictEqual([]);
  });

  it("still warns for a pair that could not be checked, whatever the cursor's age", async () => {
    setSync("hs_2", "Condition", { lastOk: false, lastFullAt: null, lastErrorCode: "5001" });
    const { body } = await ask({ cursor: cursorFrom(NOW - 600), types: ["Condition"] });

    expect(body.warnings).toContain("changes_window_gap:hs_2:Condition");
  });
});
