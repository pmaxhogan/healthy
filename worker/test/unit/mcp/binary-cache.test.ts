// What `get_document_text` remembers about a Binary (`binary-cache.ts`), against a fake store.
//
//   - a failure the same bytes would repeat is remembered, for thirty days or an hour,
//     and one that is not the document's is not
//   - a remembered failure from an older revision is ignored
//   - a text longer than a part is stored in parts and read back whole, with its PDF
//     summary; a part gone missing makes it a miss, never a short text
//
// The flow through `documentText` itself, counting the health system's requests against
// a real D1, is test/integration/pdf/binary-flow.test.ts.

import { describe, expect, it } from "vitest";

import {
  PART_CHARS,
  readCached,
  splitText,
  writeFailure,
  writeText,
} from "../../../src/mcp/binary-cache.ts";

import type { CacheStore } from "../../../src/mcp/binary-cache.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;

interface Row {
  resource: Record<string, unknown>;
  expires: number;
}

/** An in-memory cache with a clock the test moves (seconds). */
function fakeStore() {
  const clock = { now: 1_000_000 };
  const rows = new Map<string, Row>();
  const store: CacheStore = {
    fhirCache: {
      get: (_hs, type, id) => {
        const row = rows.get(`${type}/${id}`);
        return Promise.resolve(row !== undefined && row.expires > clock.now ? row : null);
      },
      upsertMany: (_hs, resources, ttlMs) => {
        for (const resource of resources) {
          rows.set(`${resource.resourceType}/${resource.id}`, {
            resource,
            expires: clock.now + ttlMs / 1000,
          });
        }
        return Promise.resolve();
      },
    },
  };
  return { clock, rows, store };
}

describe("a failure the same bytes would repeat", () => {
  it.each(["corrupt", "too_large", "unsupported"] as const)(
    "%s is remembered for thirty days",
    async (reason) => {
      const { clock, store } = fakeStore();

      expect(await writeFailure(store, "hs", "bin", reason)).toBe(true);

      expect(await readCached(store, "hs", "bin")).toStrictEqual({ kind: "failure", reason });
      clock.now += 29 * DAY;
      expect(await readCached(store, "hs", "bin")).toMatchObject({ kind: "failure" });
      clock.now += 2 * DAY;
      expect(await readCached(store, "hs", "bin")).toBeNull();
    },
  );

  it("a reader failure is remembered for an hour only", async () => {
    const { clock, store } = fakeStore();
    await writeFailure(store, "hs", "bin", "render_failed");

    clock.now += HOUR - 60;
    expect(await readCached(store, "hs", "bin")).toStrictEqual({
      kind: "failure",
      reason: "render_failed",
    });
    clock.now += 120;
    expect(await readCached(store, "hs", "bin")).toBeNull();
  });

  it.each(["cap_reached", "upstream", "not_found"] as const)(
    "%s is not the document's failure and is not remembered",
    async (reason) => {
      const { rows, store } = fakeStore();

      expect(await writeFailure(store, "hs", "bin", reason)).toBe(false);

      expect(rows.size).toBe(0);
    },
  );

  it("a failure written by an older revision of the reader is ignored", async () => {
    const { rows, store } = fakeStore();
    await writeFailure(store, "hs", "bin", "corrupt");
    const row = rows.get("_binary_text/bin");
    if (row === undefined) throw new Error("the failure was not stored");
    row.resource.revision = 0;

    expect(await readCached(store, "hs", "bin")).toBeNull();
  });
});

describe("a text", () => {
  const extra = { contentType: "application/pdf", documentId: "doc" };
  const summary = { pageCount: 2, pages: [{ page: 1, chars: 3, hasText: true }] };

  it("comes back with its PDF summary and its code", async () => {
    const { store } = fakeStore();
    await writeText(store, "hs", "bin", { text: "abc", ...summary, code: "no_text_layer" }, extra);

    expect(await readCached(store, "hs", "bin")).toStrictEqual({
      kind: "text",
      body: { text: "abc", ...summary, code: "no_text_layer" },
    });
  });

  it("longer than a part is stored in parts and comes back whole", async () => {
    const { rows, store } = fakeStore();
    const text = "Invented sentence. ".repeat(30_000);

    await writeText(store, "hs", "bin", { text, ...summary }, extra);

    expect(rows.size).toBe(Math.ceil(text.length / PART_CHARS));
    for (const row of rows.values()) {
      expect(JSON.stringify(row.resource).length).toBeLessThan(PART_CHARS + 2000);
    }
    expect(await readCached(store, "hs", "bin")).toStrictEqual({
      kind: "text",
      body: { text, ...summary },
    });
  });

  it("is a miss, not a short text, when a part has gone", async () => {
    const { rows, store } = fakeStore();
    await writeText(store, "hs", "bin", { text: "x".repeat(PART_CHARS * 2 + 1) }, extra);
    rows.delete("_binary_text/bin#2");

    expect(await readCached(store, "hs", "bin")).toBeNull();
  });

  it("is a miss when a part belongs to another write (a rewrite cut short)", async () => {
    const { rows, store } = fakeStore();
    await writeText(store, "hs", "bin", { text: "a".repeat(PART_CHARS + 1) }, extra);
    const oldPart = rows.get("_binary_text/bin#1");
    if (oldPart === undefined) throw new Error("the part was not stored");
    // A second write whose parts 1.. never landed leaves its part 0 beside the old part.
    await writeText(store, "hs", "bin", { text: "b".repeat(PART_CHARS + 1) }, extra);
    rows.set("_binary_text/bin#1", oldPart);

    expect(await readCached(store, "hs", "bin")).toBeNull();
  });

  it("is a miss when a part has expired a moment before the first", async () => {
    const { clock, rows, store } = fakeStore();
    await writeText(store, "hs", "bin", { text: "x".repeat(PART_CHARS + 1) }, extra);
    const part = rows.get("_binary_text/bin#1");
    if (part === undefined) throw new Error("the part was not stored");
    part.expires = clock.now - 1;

    expect(await readCached(store, "hs", "bin")).toBeNull();
  });
});

describe("splitText", () => {
  it("keeps a short text whole and joins back to the original at any length", () => {
    expect(splitText("short")).toStrictEqual(["short"]);
    expect(splitText("")).toStrictEqual([""]);
    const text = "x".repeat(PART_CHARS * 2 + 5);
    expect(splitText(text).join("")).toBe(text);
    expect(splitText(text)).toHaveLength(3);
  });

  it("never cuts an astral character in two", () => {
    const text = `${"a".repeat(PART_CHARS - 1)}\u{1F600}${"b".repeat(10)}`;

    const parts = splitText(text);

    expect(parts).toHaveLength(2);
    expect(parts.join("")).toBe(text);
    for (const part of parts) expect(part).toBe(part.toWellFormed());
  });
});
