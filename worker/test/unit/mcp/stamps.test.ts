// `firstSeenAt` / `lastChangedAt`: how an item made from several takes them,
// and that every shape carrying them declares them, so an exposure rule can
// name them.

import { describe, expect, it } from "vitest";

import { mergedStampFields, stampFields } from "../../../src/mcp/stamps.ts";
import { resolveInShape } from "../../../src/policy/tree.ts";

const EARLY = "2026-05-01T00:00:00.000Z";
const LATE = "2026-05-09T00:00:00.000Z";

describe("stampFields", () => {
  it("writes both as ISO instants or null, and nothing when the reader did not say", () => {
    expect(stampFields({ firstSeenAt: 1_777_593_600, lastChangedAt: null })).toStrictEqual({
      firstSeenAt: EARLY,
      lastChangedAt: null,
    });
    expect(stampFields(undefined)).toStrictEqual({});
  });
});

describe("mergedStampFields", () => {
  it("takes the earliest first sighting and the latest change", () => {
    expect(
      mergedStampFields([
        { firstSeenAt: LATE, lastChangedAt: EARLY },
        { firstSeenAt: EARLY, lastChangedAt: LATE },
      ]),
    ).toStrictEqual({ firstSeenAt: EARLY, lastChangedAt: LATE });
  });

  it("treats a null first sighting (there before tracking began) as the earliest", () => {
    expect(
      mergedStampFields([
        { firstSeenAt: EARLY, lastChangedAt: null },
        { firstSeenAt: null, lastChangedAt: null },
      ]),
    ).toStrictEqual({ firstSeenAt: null, lastChangedAt: null });
  });

  it("counts only members that carry them, and adds nothing when none does", () => {
    expect(mergedStampFields([{ id: "a" }, { firstSeenAt: LATE }])).toStrictEqual({
      firstSeenAt: LATE,
    });
    expect(mergedStampFields([{ id: "a" }])).toStrictEqual({});
  });
});

describe("the field tree", () => {
  it.each([
    "normalized:Condition",
    "normalized:Encounter",
    "normalized:Observation",
    "view:Appointment",
    "view:ConditionGroup",
    "view:Message",
    "view:MessageThread",
    "view:MessageThreadDetail",
    "system:change",
  ])("declares both stamps on %s", (shape) => {
    expect(resolveInShape(shape, ["firstSeenAt"]).ok).toBe(true);
    expect(resolveInShape(shape, ["lastChangedAt"]).ok).toBe(true);
  });

  it("declares them on a thread's messages", () => {
    expect(resolveInShape("view:MessageThreadDetail", ["messages", "firstSeenAt"]).ok).toBe(true);
  });

  it.each([
    "changeId",
    "type",
    "resourceType",
    "id",
    "threadId",
    "healthSystem",
    "healthSystemId",
    "label",
    "kind",
    "status",
    "previousStatus",
    "at",
    "tool",
    "found",
  ])("declares %s on a change", (field) => {
    expect(resolveInShape("system:change", [field]).ok).toBe(true);
  });
});
