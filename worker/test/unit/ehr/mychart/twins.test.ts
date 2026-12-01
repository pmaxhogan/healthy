// How content-identical twins keep their numbers from one read to the next
// (`pairTwins`, `identitiesOf`): persistent assignments, paired by the
// portal's own row id first, oldest first otherwise, a new twin always the
// next free number. Every value is synthetic.

import { describe, expect, it } from "vitest";

import { identitiesOf, pairTwins } from "../../../../src/ehr/mychart/pages.ts";

import type { StoredTwin, TwinBook } from "../../../../src/ehr/mychart/pages.ts";

/** Current rows in portal order (newest first), each with its row id. */
function rows(...refs: (string | null)[]) {
  return refs.map((ref, position) => ({ position, ref }));
}

function stored(...refs: (string | null)[]): StoredTwin[] {
  return refs.map((ref, index) => ({ ordinal: index + 1, ref, active: true }));
}

describe("pairTwins", () => {
  it("numbers a first read oldest first", () => {
    expect(pairTwins(rows("c", "b", "a"), [])).toStrictEqual([3, 2, 1]);
  });

  it("keeps every number when the twins swap places in the list", () => {
    // Stored: a#1, b#2. The portal now lists a first.
    expect(pairTwins(rows("a", "b"), stored("a", "b"))).toStrictEqual([1, 2]);
    expect(pairTwins(rows("b", "a"), stored("a", "b"))).toStrictEqual([2, 1]);
  });

  it("gives a new twin at the top the next free number, and moves no other", () => {
    expect(pairTwins(rows("new", "b", "a"), stored("a", "b"))).toStrictEqual([3, 2, 1]);
  });

  it("leaves the number of a twin that left unused, and shifts no other", () => {
    // a (#1, the oldest) is gone: b keeps #2, c keeps #3.
    expect(pairTwins(rows("c", "b"), stored("a", "b", "c"))).toStrictEqual([3, 2]);
  });

  it("pairs oldest first when every row id changed (a new session's)", () => {
    expect(pairTwins(rows("y", "x"), stored("a", "b"))).toStrictEqual([2, 1]);
  });

  it("never hands a twin already missed to another row by position", () => {
    // #2 left; a new session's ids match nothing: the two rows are #1 and #3.
    const twins = stored("a", "b", "c").map((twin) =>
      twin.ordinal === 2 ? { ...twin, active: false } : twin,
    );
    expect(pairTwins(rows("y", "x"), twins)).toStrictEqual([3, 1]);
    // Its own id still claims it back.
    expect(pairTwins(rows("c", "b", "a"), twins)).toStrictEqual([3, 2, 1]);
  });

  it("gives a new twin a number above every one in use, gaps and all", () => {
    const gapped: StoredTwin[] = [
      { ordinal: 1, ref: "a", active: true },
      { ordinal: 3, ref: "c", active: true },
    ];
    expect(pairTwins(rows("new", "c", "a"), gapped)).toStrictEqual([4, 3, 1]);
  });

  it("pairs oldest first when nothing has a row id", () => {
    expect(pairTwins(rows(null, null), stored(null, null))).toStrictEqual([2, 1]);
  });
});

/** A book over a fixed set of stored twins per base, row ids stored as themselves. */
function book(byBase: Map<string, StoredTwin[]>): TwinBook {
  return {
    stored: (base) => Promise.resolve(byBase.get(base) ?? []),
    refOf: (_base, rowId) => Promise.resolve(rowId),
  };
}

describe("identitiesOf", () => {
  it("keeps a twin's identity whatever else about it changes, by its row id", async () => {
    const first = await identitiesOf("doc", [["Twin"], ["Twin"]], ["b", "a"]);
    expect(first).toHaveLength(2);
    const base = first[0]?.replace(/#\d+$/u, "") ?? "";
    // Stored as the first read left them; the portal now lists them the other way round.
    const twins = book(new Map([[base, stored("a", "b")]]));
    const again = await identitiesOf("doc", [["Twin"], ["Twin"]], ["a", "b"], twins);
    expect(again).toStrictEqual([first[1], first[0]]);
  });
});
