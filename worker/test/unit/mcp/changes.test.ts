// `get_changes` over the in-memory deps: the window, the join to each item's
// own tool, the policy, the cursor and the warnings. The change log here is
// hand-written; the integration tests produce one from real syncs.
//
// Every record and id is synthetic.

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

import type { ChangeLogEntry, PortalMessageRecord } from "../../../src/mcp/deps.ts";
import type { PolicyRuleInput } from "../../../src/policy/rules.ts";
import type { FakeState, ToolAnswer } from "./helpers.ts";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

const TOOL = "get_changes";
const HOUR_AGO = new Date((NOW - 3600) * 1000).toISOString();

const counter = { seq: 0 };

function change(
  itemType: string,
  itemKey: string,
  overrides: Partial<ChangeLogEntry> = {},
): ChangeLogEntry {
  counter.seq += 1;
  return {
    seq: counter.seq,
    at: NOW - 60,
    healthSystemId: HEALTH_SYSTEM_A,
    itemType,
    itemKey,
    kind: "new",
    status: null,
    previousStatus: null,
    ...overrides,
  };
}

const world = {
  state: undefined as unknown as FakeState,
  client: undefined as unknown as Client,
};

async function connect(): Promise<void> {
  world.client = await connectTools(fakeDeps(world.state));
}

function ask(args: Record<string, unknown>): Promise<ToolAnswer> {
  return callTool(world.client, TOOL, args);
}

function envelope(answer: ToolAnswer): Record<string, unknown> {
  return JSON.parse(answer.text) as Record<string, unknown>;
}

beforeEach(async () => {
  counter.seq = 0;
  world.state = fakeState();
  await connect();
});

describe("get_changes: the window", () => {
  it("wants exactly one of since or cursor", async () => {
    const none = await ask({});
    const both = await ask({ since: HOUR_AGO, cursor: "c1.0.0" });
    const bad = await ask({ cursor: "not-a-cursor" });

    expect(none.error).toBe("invalid_changes_window");
    expect(both.error).toBe("invalid_changes_window");
    expect(bad.error).toBe("invalid_cursor");
  });

  it("filters on when the sync detected a change, never on the item's clinical date", async () => {
    // cond-2 was recorded in 2025; the sync first saw it a minute ago.
    world.state.changes = [
      change("Condition", "Condition/cond-1", { at: NOW - 7200 }),
      change("Condition", "Condition/cond-2", { at: NOW - 60 }),
    ];
    const answer = await ask({ since: HOUR_AGO });

    expect(answer.items).toHaveLength(1);
    expect(answer.items[0]).toStrictEqual({
      changeId: "chg_2",
      type: "Condition",
      resourceType: "Condition",
      id: "cond-2",
      healthSystem: NAME_A,
      healthSystemId: HEALTH_SYSTEM_A,
      label: "Sprained ankle",
      kind: "new",
      status: null,
      previousStatus: null,
      at: new Date((NOW - 60) * 1000).toISOString(),
      firstSeenAt: null,
      lastChangedAt: null,
      tool: "get_conditions",
      found: true,
    });
  });

  it("names the tool an Observation is served by, from its category", async () => {
    world.state.changes = [
      change("Observation", "Observation/obs-lab"),
      change("Observation", "Observation/obs-vital"),
    ];
    const answer = await ask({ since: HOUR_AGO });

    expect(answer.items.map((item) => [item.id, item.tool])).toStrictEqual([
      ["obs-lab", "get_lab_results"],
      ["obs-vital", "get_vitals"],
    ]);
  });

  it("leaves out a change no tool serves, and says how many", async () => {
    const pool = world.state.pools.get(HEALTH_SYSTEM_A);
    if (pool === undefined) throw new Error("the fake has health system A");
    pool.Specimen = [{ resourceType: "Specimen", id: "sp-1" }];
    world.state.changes = [change("Specimen", "Specimen/sp-1")];
    const answer = await ask({ since: HOUR_AGO });

    expect(answer.items).toStrictEqual([]);
    expect(answer.warnings).toContain("changes_without_tool:Specimen:1");
  });

  it("reports a change whose item left the cache with nothing read from the item", async () => {
    world.state.changes = [
      change("Condition", "Condition/gone", { kind: "status_changed", status: "resolved" }),
    ];
    const answer = await ask({ since: HOUR_AGO });
    const [item] = answer.items;

    expect(item).toMatchObject({ found: false, label: null, status: null, tool: "get_conditions" });
    expect(item?.id).toBeUndefined();
  });

  it("narrows by types and kinds", async () => {
    world.state.changes = [
      change("Condition", "Condition/cond-1"),
      change("Condition", "Condition/cond-2", { kind: "updated" }),
      change("MedicationRequest", "MedicationRequest/med-1"),
    ];
    const answer = await ask({ since: HOUR_AGO, types: ["Condition"], kinds: ["updated"] });

    expect(answer.items.map((item) => item.id)).toStrictEqual(["cond-2"]);
  });
});

async function under(...input: PolicyRuleInput[]): Promise<ToolAnswer> {
  world.state.rules = buildRules(input);
  await connect();
  return ask({ since: HOUR_AGO });
}

describe("get_changes: the policy of the item's own tool", () => {
  beforeEach(() => {
    world.state.changes = [
      change("Condition", "Condition/cond-1", {
        kind: "status_changed",
        status: "active",
        previousStatus: "resolved",
      }),
      change("Condition", "Condition/cond-b", { healthSystemId: HEALTH_SYSTEM_B }),
      change("MedicationRequest", "MedicationRequest/med-1"),
    ];
  });

  it("drops every change of a denied resource type", async () => {
    const answer = await under({ rule_type: "resource", target: "Condition" });

    expect(answer.items.map((item) => item.type)).toStrictEqual(["MedicationRequest"]);
    expect(answer.text).not.toContain("allergic");
  });

  it("drops the changes a denied tool would have served", async () => {
    const answer = await under({ rule_type: "tool", target: "get_conditions" });

    expect(answer.items.map((item) => item.type)).toStrictEqual(["MedicationRequest"]);
  });

  it("drops a denied health system's changes", async () => {
    const answer = await under({ rule_type: "health_system", target: HEALTH_SYSTEM_B });

    expect(answer.items.every((item) => item.healthSystemId === HEALTH_SYSTEM_A)).toBe(true);
    expect(answer.text).not.toContain("Migraine");
  });

  it("takes no label from a field the item's own rules hide", async () => {
    const answer = await under({ rule_type: "field", target: "Condition.code" });
    const conditions = answer.items.filter((item) => item.type === "Condition");

    expect(conditions.map((item) => item.label)).toStrictEqual([null, null]);
    expect(answer.text).not.toContain("allergic");
  });

  it("withholds the status when the item's own rules hide it", async () => {
    const answer = await under({ rule_type: "field", target: "Condition.clinicalStatus" });
    const [first] = answer.items;

    expect(first).toMatchObject({ kind: "status_changed", status: null, previousStatus: null });
  });

  it("shows the status otherwise", async () => {
    const answer = await under();
    const [first] = answer.items;

    expect(first).toMatchObject({ status: "active", previousStatus: "resolved" });
  });
});

describe("get_changes: the cursor", () => {
  it("hands out every change exactly once across pages, and goes on from the end", async () => {
    world.state.changes = [
      change("Condition", "Condition/cond-1"),
      change("Condition", "Condition/cond-2"),
      change("MedicationRequest", "MedicationRequest/med-1"),
    ];
    const seen: unknown[] = [];
    let answer = await ask({ since: HOUR_AGO, limit: 2 });
    seen.push(...answer.items.map((item) => item.changeId));
    expect(answer.truncated).toBe(true);
    expect(answer.total).toBe(3);

    answer = await ask({ cursor: envelope(answer).cursor, limit: 2 });
    seen.push(...answer.items.map((item) => item.changeId));
    expect(answer.truncated).toBe(false);
    expect(seen).toStrictEqual(["chg_1", "chg_2", "chg_3"]);

    const end = envelope(answer).cursor;
    const atEnd = await ask({ cursor: end });
    expect(atEnd.items).toStrictEqual([]);

    world.state.changes.push(change("Condition", "Condition/cond-1", { kind: "updated" }));
    const afterAppend = await ask({ cursor: end });
    expect(afterAppend.items.map((item) => item.changeId)).toStrictEqual(["chg_4"]);
  });

  it("moves past changes this call's filters left out, so a filtered walk does not stall", async () => {
    world.state.changes = [change("MedicationRequest", "MedicationRequest/med-1")];
    const answer = await ask({ since: HOUR_AGO, types: ["Condition"] });

    expect(answer.items).toStrictEqual([]);
    expect(envelope(answer).cursor).toMatch(/^c1\.1\./u);
  });
});

function stored(
  healthSystemId: string,
  key: string,
  external: boolean,
): PortalMessageRecord & { key: string } {
  return {
    threadId: "thread-1",
    messageId: "msg-1",
    fingerprint: "fp-1",
    thread: {
      subject: "Lab follow-up",
      folder: "conversations",
      external,
      practitioners: [],
    },
    message: {
      sent: "2026-05-30T10:00:00Z",
      role: "practitioner",
      body: "Results are in.",
      unread: true,
      attachments: [],
    },
    missing: false,
    key,
  };
}

describe("get_changes: messages", () => {
  it("reports one message two portals list once, from the copy the tools answer with", async () => {
    world.state.portalMessages = new Map([
      [HEALTH_SYSTEM_A, [stored(HEALTH_SYSTEM_A, "key-a", false)]],
      [HEALTH_SYSTEM_B, [stored(HEALTH_SYSTEM_B, "key-b", true)]],
    ]);
    world.state.changes = [
      change("portal_message", "key-b", { healthSystemId: HEALTH_SYSTEM_B, kind: "new_thread" }),
      change("portal_message", "key-a", { kind: "new_thread", status: "unread" }),
    ];
    const answer = await ask({ since: HOUR_AGO });

    expect(answer.items).toHaveLength(1);
    expect(answer.items[0]).toMatchObject({
      type: "portal_message",
      resourceType: "Communication",
      id: "msg-1",
      threadId: "thread-1",
      label: "Lab follow-up",
      kind: "new_thread",
      status: "unread",
      healthSystemId: HEALTH_SYSTEM_A,
      tool: "get_messages",
    });
  });
});

describe("get_changes: could not look", () => {
  it("warns for a pair whose last good pass is older than its stale threshold", async () => {
    world.state.tracking = [
      { healthSystemId: HEALTH_SYSTEM_A, itemType: "Condition", trackingSince: NOW - 10 * 86_400 },
    ];
    // The fake's Condition pass for HS-1 succeeded three hours ago: a healthy
    // record, so a window shorter than the refresh cadence says nothing.
    const recent = await ask({ since: HOUR_AGO, types: ["Condition"] });
    world.state.syncStatus = world.state.syncStatus.map((entry) => ({
      ...entry,
      lastFullAt: NOW - 14 * 3600,
    }));
    const stale = await ask({ since: HOUR_AGO, types: ["Condition"] });

    expect(recent.warnings).not.toContain(`changes_window_gap:${HEALTH_SYSTEM_A}:Condition`);
    expect(stale.warnings).toContain(`changes_window_gap:${HEALTH_SYSTEM_A}:Condition`);
    expect(envelope(recent).trackingSince).toStrictEqual({
      default: new Date((NOW - 10 * 86_400) * 1000).toISOString(),
      exceptions: [],
    });
  });

  it("warns when tracking began after the window did", async () => {
    world.state.tracking = [
      { healthSystemId: HEALTH_SYSTEM_A, itemType: "Condition", trackingSince: NOW - 3600 },
    ];
    const answer = await ask({
      since: new Date((NOW - 2 * 86_400) * 1000).toISOString(),
      types: ["Condition"],
    });

    expect(answer.warnings).toContain(
      `changes_window_before_tracking:${HEALTH_SYSTEM_A}:Condition`,
    );
    expect(answer.warnings).not.toContain(`changes_window_gap:${HEALTH_SYSTEM_A}:Condition`);
  });
});
