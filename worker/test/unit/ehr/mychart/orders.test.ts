// The upcoming-orders read, against a synthetic health-upkeep answer
// (`page-fixtures.ts`).
//
// What matters: one request, carrying the injected page nonce; every field is
// read from where the portal puts it (provider by id, category from the order's
// group, organisation from the group's organisation); instructions arrive as
// plain text, never markup; and two orders that look alike are still two items.

import { describe, expect, it } from "vitest";

import { loadUpcomingOrders } from "../../../../src/ehr/mychart/orders.ts";
import { PATHS } from "../../../../src/ehr/mychart/wire.ts";

import { EXTERNAL_ORG, NONCE, fakePost, newState, upkeepAnswer } from "./page-fixtures.ts";

import type { OrderSeed } from "./page-fixtures.ts";

function load(seeds: OrderSeed[]) {
  const state = newState();
  state.answers.set(PATHS.healthUpkeep, upkeepAnswer(seeds));
  return { state, result: loadUpcomingOrders(fakePost(state), () => NONCE) };
}

describe("loadUpcomingOrders", () => {
  it("makes one call, with the injected PageNonce", async () => {
    const { state, result } = load([{ key: "o1", name: "Example blood panel" }]);
    const done = await result;
    expect(state.calls).toEqual([{ path: PATHS.healthUpkeep, body: { PageNonce: NONCE } }]);
    expect(done.requests).toBe(1);
  });

  it("parses dates, category, ordering clinician and flags for a local order", async () => {
    const { result } = load([
      {
        key: "o1",
        name: "Example blood panel",
        ordered: "2026-01-10",
        latest: "2026-03-01",
        group: "Procedure",
      },
    ]);
    const { items } = await result;
    const [item] = items;
    expect(item).toMatchObject({
      name: "Example blood panel",
      orderedOn: "2026-01-10",
      earliestDate: "2026-01-11",
      latestDate: "2026-03-01",
      category: "Procedure",
      orderedBy: "Dr. Example Orderer",
      anytime: false,
      approximate: false,
      standing: false,
      external: false,
    });
    expect(item).not.toHaveProperty("organization");
    expect(item).not.toHaveProperty("softLatestDate");
  });

  it("flattens instructions HTML to plain text", async () => {
    const { result } = load([
      {
        key: "o1",
        name: "Example scan",
        instructions: "<p>Drink <b>water</b> first.</p><ul><li>Arrive early</li></ul>",
      },
    ]);
    const { items } = await result;
    const [item] = items;
    expect(item?.instructions).toContain("Drink water first.");
    expect(item?.instructions).toContain("Arrive early");
    expect(item?.instructions).not.toMatch(/[<>]/u);
  });

  it("marks another organisation's order external and names the organisation", async () => {
    const { result } = load([
      { key: "o1", name: "Local order" },
      { key: "o2", name: "Remote order", org: EXTERNAL_ORG },
    ]);
    const { items } = await result;
    expect(items[0]).toMatchObject({ external: false });
    expect(items[1]).toMatchObject({ external: true, organization: "Example Community Hospital" });
  });

  it("gives two orders with identical name and date distinct identities", async () => {
    const { result } = load([
      { key: "o1", name: "Example repeat test" },
      { key: "o2", name: "Example repeat test" },
    ]);
    const { items } = await result;
    expect(items).toHaveLength(2);
    expect(items[0]?.identity).not.toBe(items[1]?.identity);
    expect(items[0]?.identity).toMatch(/#1$/u);
    expect(items[1]?.identity).toMatch(/#2$/u);
  });

  it("numbers twins by their content, not by the order the portal keyed them in", async () => {
    // Two sessions: the same two orders under other per-session keys, in the
    // other order. Each keeps its identity.
    const first = await load([
      { key: "a1", name: "Example repeat test", latest: "2026-03-01" },
      { key: "a2", name: "Example repeat test", latest: "2026-04-01" },
    ]).result;
    const second = await load([
      { key: "b1", name: "Example repeat test", latest: "2026-04-01" },
      { key: "b2", name: "Example repeat test", latest: "2026-03-01" },
    ]).result;
    const byDue = (items: typeof first.items) =>
      new Map(items.map((item) => [item.latestDate, item.identity]));
    expect(byDue(second.items)).toEqual(byDue(first.items));
    expect(new Set(first.items.map((item) => item.identity)).size).toBe(2);
  });

  it("keys an order on its own row, so a blank category or organisation lookup does not re-key it", async () => {
    const before = await load([{ key: "o1", name: "Example panel", group: "Lab" }]).result;
    const blank = load([{ key: "o1", name: "Example panel", group: "Lab" }]);
    const answer = blank.state.answers.get(PATHS.healthUpkeep) as Record<string, unknown>;
    answer.upcomingOrderGroups = {};
    const after = await blank.result;
    expect(after.items[0]?.identity).toBe(before.items[0]?.identity);
    expect(after.items[0]).not.toHaveProperty("category");
  });

  it("an empty upcomingOrders object is a complete load of nothing", async () => {
    const { result } = load([]);
    expect(await result).toMatchObject({ items: [], complete: true, gaps: [], requests: 1 });
  });

  it("an answer with no upcomingOrders object throws portal_parse_failed", async () => {
    for (const answer of [
      {},
      { upcomingOrders: [] },
      { upcomingOrders: "x" },
      "<html></html>",
      null,
    ]) {
      const state = newState();
      state.answers.set(PATHS.healthUpkeep, answer);
      await expect(loadUpcomingOrders(fakePost(state), () => NONCE)).rejects.toMatchObject({
        code: "portal_parse_failed",
      });
    }
  });

  it("counts an order with no name as unparsed and leaves the list incomplete", async () => {
    const state = newState();
    const answer = upkeepAnswer([
      { key: "o1", name: "Example blood panel" },
      { key: "o2", name: "" },
    ]);
    state.answers.set(PATHS.healthUpkeep, answer);
    const done = await loadUpcomingOrders(fakePost(state), () => NONCE);
    expect(done.items).toHaveLength(1);
    expect(done.gaps).toEqual([{ part: "list", reason: "unparsed", count: 1 }]);
    expect(done.complete).toBe(false);
  });
});
