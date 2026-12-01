// The change registry's decisions: given what the registry says and what one
// pass saw, which rows to write and which changes to log. Pure, so every rule
// is pinned here; the integration tests run the same rules through real D1.
//
// Keys, groups and digests are synthetic strings. No record is named.

import { describe, expect, it } from "vitest";

import {
  readMayEndBaseline,
  decideChanges,
  entryKey,
  packGroups,
  parseState,
} from "../../../src/db/change-decisions.ts";
import { CHANGE_DIGEST_REVISION } from "../../../src/db/item-vocabulary.ts";
import { partsOf } from "../../../src/mcp/message-gaps.ts";

import type { Observation, RegistryState } from "../../../src/db/change-decisions.ts";

const REV = String(CHANGE_DIGEST_REVISION);
const D1 = `${REV}:digest-one`;
const D2 = `${REV}:digest-two`;

function state(
  rows: [
    type: string,
    key: string,
    group: string | null,
    status: string | null,
    digest: string | null,
  ][],
  tracked: string[],
): RegistryState {
  return parseState(
    rows.map(([type, key, group, status, digest]) => ({
      item_type: type,
      item_key: key,
      group_key: group,
      status,
      change_digest: digest,
    })),
    tracked.map((type) => ({ item_type: type })),
  );
}

function condition(status: string | null, digest: string | null): Observation {
  return { type: "Condition", key: "k1", status, digest };
}

function message(
  key: string,
  group: string,
  status: "read" | "unread" | null,
  order: string,
  reappeared = false,
): Observation {
  return { type: "portal_message", key, group, status, digest: null, order, reappeared };
}

function tracked(rows: Parameters<typeof state>[0]): ReturnType<typeof state> {
  return state(rows, ["Condition", "portal_message", "portal_visit"]);
}

describe("decideChanges: baseline", () => {
  it("registers everything with no first-seen time and logs nothing", () => {
    const decisions = decideChanges(state([], []), [condition("active", D1)]);

    expect(decisions).toStrictEqual([
      {
        type: "Condition",
        key: "k1",
        write: { mode: "upsert", group: null, status: "active", digest: D1, firstSeen: false },
        event: null,
        prior: null,
      },
    ]);
  });

  it("fills a status or digest the migration left empty, silently, even once tracked", () => {
    const seeded = state([["Condition", "k1", null, null, null]], ["Condition"]);
    const [decision] = decideChanges(seeded, [condition("active", D1)]);

    expect(decision?.event).toBeNull();
    expect(decision?.write).toMatchObject({ status: "active", digest: D1 });
  });

  it("ignores a removal while in baseline", () => {
    const decisions = decideChanges(
      state([["portal_visit", "v1", null, "scheduled", D1]], []),
      [],
      [{ type: "portal_visit", key: "v1" }],
    );

    expect(decisions).toStrictEqual([]);
  });
});

describe("decideChanges: tracked", () => {
  it("logs a new item once, with its first-seen time", () => {
    const [decision] = decideChanges(tracked([]), [condition("active", D1)]);

    expect(decision?.event).toStrictEqual({ kind: "new", status: "active", previousStatus: null });
    expect(decision?.write).toMatchObject({ mode: "upsert", firstSeen: true });
  });

  it("writes nothing for an item the registry already has right", () => {
    expect(
      decideChanges(tracked([["Condition", "k1", null, "active", D1]]), [condition("active", D1)]),
    ).toStrictEqual([]);
  });

  it("names a status change, and prefers it over a content change in the same pass", () => {
    const [decision] = decideChanges(tracked([["Condition", "k1", null, "active", D1]]), [
      condition("resolved", D2),
    ]);

    expect(decision?.event).toStrictEqual({
      kind: "status_changed",
      status: "resolved",
      previousStatus: "active",
    });
    expect(decision?.write).toMatchObject({ status: "resolved", digest: D2 });
  });

  it("names a content change as updated", () => {
    const [decision] = decideChanges(tracked([["Condition", "k1", null, "active", D1]]), [
      condition("active", D2),
    ]);

    expect(decision?.event?.kind).toBe("updated");
  });

  it("re-takes a digest from an older revision silently", () => {
    const old = `${String(CHANGE_DIGEST_REVISION - 1)}:digest-old`;
    const [decision] = decideChanges(tracked([["Condition", "k1", null, "active", old]]), [
      condition("active", D1),
    ]);

    expect(decision?.event).toBeNull();
    expect(decision?.write).toMatchObject({ digest: D1 });
  });

  it("logs a new thread once, named by its earliest message, and a reply as new_message", () => {
    const registry = tracked([["portal_message", "m0", "thread-old", "read", null]]);
    const decisions = decideChanges(registry, [
      message("m2", "thread-new", "unread", "2026-05-02T00:00:00Z"),
      message("m1", "thread-new", "read", "2026-05-01T00:00:00Z"),
      message("m3", "thread-old", "unread", "2026-05-03T00:00:00Z"),
    ]);
    const events = new Map(decisions.map((decision) => [decision.key, decision.event?.kind]));

    expect(events).toStrictEqual(
      new Map([
        ["m2", undefined],
        ["m1", "new_thread"],
        ["m3", "new_message"],
      ]),
    );
    expect(decisions.every((decision) => decision.write?.mode === "upsert")).toBe(true);
  });

  it("reports read -> unread as now_unread and unread -> read not at all", () => {
    const registry = tracked([
      ["portal_message", "m1", "t", "read", null],
      ["portal_message", "m2", "t", "unread", null],
    ]);
    const decisions = decideChanges(registry, [
      message("m1", "t", "unread", "a"),
      message("m2", "t", "read", "b"),
    ]);
    const byKey = new Map(decisions.map((decision) => [decision.key, decision]));

    expect(byKey.get("m1")?.event).toStrictEqual({
      kind: "now_unread",
      status: "unread",
      previousStatus: "read",
    });
    expect(byKey.get("m2")?.event).toBeNull();
    expect(byKey.get("m2")?.write).toMatchObject({ status: "read" });
  });

  it("names a listing that is back reappeared, ahead of anything else", () => {
    const [decision] = decideChanges(tracked([["portal_message", "m1", "t", "read", null]]), [
      message("m1", "t", "unread", "a", true),
    ]);

    expect(decision?.event?.kind).toBe("reappeared");
  });

  it("logs a removal as no_longer_listed, touching only the change time", () => {
    const [decision] = decideChanges(
      tracked([["portal_visit", "v1", null, "scheduled", D1]]),
      [],
      [{ type: "portal_visit", key: "v1" }],
    );

    expect(decision).toStrictEqual({
      type: "portal_visit",
      key: "v1",
      write: { mode: "touch", group: null },
      event: { kind: "no_longer_listed", status: "scheduled", previousStatus: null },
      prior: { status: "scheduled", digest: D1 },
    });
  });

  it("ignores a type nothing tracks, and keeps the last sighting of a repeated key", () => {
    const decisions = decideChanges(tracked([]), [
      { type: "Practitioner", key: "p1", status: null, digest: null },
      condition("active", D1),
      condition("resolved", D1),
    ]);

    expect(decisions.map((decision) => decision.key)).toStrictEqual(["k1"]);
    expect(decisions[0]?.event?.status).toBe("resolved");
  });
});

describe("parseState", () => {
  it("indexes entries by type and key, and groups by type", () => {
    const parsed = state([["portal_message", "m1", "t1", "read", null]], ["portal_message"]);

    expect(parsed.entries.get(entryKey("portal_message", "m1"))).toStrictEqual({
      group: "t1",
      status: "read",
      digest: null,
    });
    expect(parsed.groups.has("portal_message\u{0}t1")).toBe(true);
    expect(parsed.groups.has("Condition\u{0}t1")).toBe(false);
  });
});

describe("packGroups", () => {
  it("never splits a group across batches, and skips empty ones", () => {
    const packed = packGroups([["a1", "a2"], [], ["b1", "b2", "b3"], ["c1"]], 4);

    expect(packed).toStrictEqual([
      ["a1", "a2"],
      ["b1", "b2", "b3", "c1"],
    ]);
  });
});

/** A partial read with one gap of this reason. */
const partialRead = (reason: string): Parameters<typeof partsOf>[0] => ({
  healthSystemId: "hs",
  lastAttemptAt: 0,
  lastOkAt: 0,
  lastErrorCode: null,
  complete: false,
  gaps: [{ folder: "conversations", reason, count: 1 }],
});

describe("readMayEndBaseline", () => {
  it("ends a baseline on a complete read, or one whose only gaps are standing", () => {
    expect(readMayEndBaseline({ complete: true, gaps: [] })).toBe(true);
    expect(
      readMayEndBaseline({ complete: false, gaps: [{ reason: "external_org_unsummarised" }] }),
    ).toBe(true);
    expect(
      readMayEndBaseline({
        complete: false,
        gaps: [{ reason: "external_org_unsummarised" }, { reason: "thread_unparsed" }],
      }),
    ).toBe(false);
    // Partial with nothing recorded: nothing proves the gaps are standing ones.
    expect(readMayEndBaseline({ complete: false, gaps: [] })).toBe(false);
    expect(readMayEndBaseline({ complete: false, gaps: undefined })).toBe(false);
  });

  it.each([
    "external_org_unsummarised",
    "messages_unparsed",
    "thread_unparsed",
    "undated",
    "list_short",
  ])("agrees with what coverage calls expected for %s", (reason) => {
    const [part] = partsOf(partialRead(reason));
    expect(readMayEndBaseline({ complete: false, gaps: [{ reason }] })).toBe(part?.expected);
  });
});
