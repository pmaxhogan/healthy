// `documentText`: what it spends on the health system, and what it remembers.
//
// The Binary is the metered thing (Epic answers 4135 once the day's quota is gone), so
// the point of the cache is that a document costs one request however many times it is
// asked for -- including a document that cannot be read. Pinned here, with a fake
// repository and a fake FHIR client counting reads:
//
//   - a PDF that is damaged, a body of a type that is not read, and a reader failure are
//     remembered, so a second call spends no request and answers the same way
//   - a failure that is not the document's (the cap, an upstream error) is not
//   - a reader failure is forgotten after an hour, the others after thirty days
//   - a text too long for one row is stored in parts and comes back whole; a part gone
//     missing makes it a miss, never a short text
//
// Synthetic documents only.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { RenderError } from "../../../src/lib/render/errors.ts";
import { PART_CHARS, splitText } from "../../../src/mcp/binary-cache.ts";
import { writePdf } from "../lib/render/pdf-writer.ts";

import type { Repos } from "../../../src/db/index.ts";

interface World {
  reads: number;
  binary: { contentType: string; data?: string };
  readError: Error | undefined;
}

const world = vi.hoisted((): World => ({
  reads: 0,
  binary: { contentType: "application/pdf", data: "" },
  readError: undefined,
}));

vi.mock("../../../src/sync/index.ts", () => ({
  getFhirClientFor: () =>
    Promise.resolve({
      client: {
        read: () => {
          world.reads += 1;
          return world.readError === undefined
            ? Promise.resolve(world.binary)
            : Promise.reject(world.readError);
        },
      },
    }),
}));

const reader = vi.hoisted(() => ({
  override: undefined as undefined | (() => Promise<unknown>),
}));

vi.mock("../../../src/mcp/document-pdf.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/mcp/document-pdf.ts")>();
  return {
    ...original,
    readPdfText: (bytes: Uint8Array, pages?: number[]) =>
      reader.override === undefined ? original.readPdfText(bytes, pages) : reader.override(),
  };
});

const { documentText } = await import("../../../src/mcp/binary.ts");

const HOUR = 3600;
const DAY = 24 * HOUR;

interface Row {
  resource: Record<string, unknown>;
  expires: number;
}

const cacheKey = (type: string, id: string): string => `${type}/${id}`;

/** An in-memory stand-in for the cache repo: the three calls `documentText` makes. */
function fakeRepos(clock: { now: number }) {
  const rows = new Map<string, Row>();
  const repos = {
    ctx: {},
    fhirCache: {
      get: (_hs: string, type: string, id: string) => {
        const row = rows.get(cacheKey(type, id));
        return Promise.resolve(row !== undefined && row.expires > clock.now ? row : null);
      },
      listByType: (_hs: string, type: string) => {
        const listed: { resourceId: string; resource: Record<string, unknown> }[] = [];
        for (const [k, row] of rows) {
          if (k.startsWith(`${type}/`)) {
            listed.push({ resourceId: k.slice(type.length + 1), resource: row.resource });
          }
        }
        return Promise.resolve(listed);
      },
      upsertMany: (
        _hs: string,
        resources: { resourceType: string; id: string }[],
        ttlMs: number,
      ) => {
        for (const resource of resources) {
          rows.set(cacheKey(resource.resourceType, resource.id), {
            resource: resource,
            expires: clock.now + ttlMs / 1000,
          });
        }
        return Promise.resolve({ written: resources.length, unchanged: 0, changes: 0 });
      },
    },
  };
  return { repos: repos as unknown as Repos, rows };
}

/** What a logger does with a line these tests do not look at. */
function ignore(): void {
  // Nothing to keep.
}

const log = {
  debug: ignore,
  info: ignore,
  warn: ignore,
  error: ignore,
  time: async <T>(_event: string, fn: () => Promise<T>) => fn(),
  child: () => log,
};

const clock = { now: 1_000_000 };
const held: { rows: Map<string, Row>; call: () => ReturnType<typeof documentText> } = {
  rows: new Map(),
  call: () => Promise.reject(new Error("not set up")),
};
const call = () => held.call();

beforeEach(async () => {
  world.reads = 0;
  world.readError = undefined;
  world.binary = { contentType: "application/pdf", data: "" };
  reader.override = undefined;
  clock.now = 1_000_000;
  const fake = fakeRepos(clock);
  held.rows = fake.rows;
  // Two DocumentReferences whose one attachment is a PDF Binary each.
  await fake.repos.fhirCache.upsertMany(
    "hs-1",
    ["1", "2"].map((n) => ({
      resourceType: "DocumentReference",
      id: `doc-${n}`,
      status: "current",
      content: [{ attachment: { contentType: "application/pdf", url: `Binary/bin-${n}` } }],
    })),
    90 * DAY * 1000,
  );
  held.call = () => documentText({ repos: fake.repos, log }, "hs-1", "doc-1");
});

const base64 = (bytes: Uint8Array): string => btoa(String.fromCodePoint(...bytes));

describe("a document that cannot be read costs one request", () => {
  it("remembers a damaged PDF: the second call answers corrupt and fetches nothing", async () => {
    world.binary.data = base64(new TextEncoder().encode("%PDF-1.4 not a pdf"));

    const first = await call();
    const second = await call();

    expect(first).toMatchObject({ ok: false, reason: "corrupt" });
    expect(second).toMatchObject({ ok: false, reason: "corrupt" });
    expect(world.reads).toBe(1);
  });

  it("remembers a body of a type that is not read, even when the record said PDF", async () => {
    world.binary = { contentType: "image/tiff", data: base64(new Uint8Array([1, 2, 3])) };

    expect(await call()).toMatchObject({ ok: false, reason: "unsupported" });
    expect(await call()).toMatchObject({ ok: false, reason: "unsupported" });
    expect(world.reads).toBe(1);
  });

  it("remembers a Binary with no data", async () => {
    world.binary = { contentType: "application/pdf" };

    expect(await call()).toMatchObject({ ok: false, reason: "unsupported" });
    expect(await call()).toMatchObject({ ok: false, reason: "unsupported" });
    expect(world.reads).toBe(1);
  });

  it("remembers a reader failure for an hour, and asks again after that", async () => {
    world.binary.data = base64(await writePdf([{ lines: ["Invented"] }]));
    reader.override = () => Promise.reject(new RenderError("internal", "reader failed"));

    expect(await call()).toMatchObject({ ok: false, reason: "render_failed" });
    clock.now += HOUR - 60;
    expect(await call()).toMatchObject({ ok: false, reason: "render_failed" });
    expect(world.reads).toBe(1);

    clock.now += 120;
    reader.override = undefined;
    expect(await call()).toMatchObject({ ok: true, text: expect.stringContaining("Invented") });
    expect(world.reads).toBe(2);
  });

  it("remembers a damaged PDF for thirty days", async () => {
    world.binary.data = base64(new TextEncoder().encode("%PDF-1.4 not a pdf"));
    await call();

    clock.now += 29 * DAY;
    await call();
    expect(world.reads).toBe(1);

    clock.now += 2 * DAY;
    await call();
    expect(world.reads).toBe(2);
  });

  it("does not remember what is not the document's fault", async () => {
    world.readError = new Error("upstream down");
    expect(await call()).toMatchObject({ ok: false, reason: "upstream" });
    expect(await call()).toMatchObject({ ok: false, reason: "upstream" });
    expect(world.reads).toBe(2);
  });

  it("answers an encrypted PDF and one with no text layer from the cache the second time", async () => {
    world.binary.data = base64(await writePdf([{ lines: [] }]));

    const first = await call();
    const second = await call();

    expect(first).toMatchObject({ ok: true, code: "no_text_layer", cached: false });
    expect(second).toMatchObject({ ok: true, code: "no_text_layer", cached: true });
    expect(world.reads).toBe(1);
  });
});

describe("a text longer than one row", () => {
  const long = "Invented sentence. ".repeat(30_000); // 570,000 characters

  it("is stored in parts and comes back whole from the cache", async () => {
    world.binary.data = base64(await writePdf([{ lines: ["Invented"] }]));
    reader.override = () => Promise.resolve({ pageCount: 1, pages: [], text: long });

    const first = await call();
    const second = await call();

    expect(first).toMatchObject({ ok: true, cached: false });
    expect(second).toMatchObject({ ok: true, cached: true });
    expect(second.ok && second.text).toBe(long);
    expect(world.reads).toBe(1);
    let stored = 0;
    for (const k of held.rows.keys()) if (k.startsWith("_binary_text/")) stored += 1;
    expect(stored).toBe(Math.ceil(long.length / PART_CHARS));
    for (const row of held.rows.values()) {
      expect(JSON.stringify(row.resource).length).toBeLessThan(PART_CHARS + 2000);
    }
  });

  it("is a miss, not a short text, when a part has gone", async () => {
    world.binary.data = base64(await writePdf([{ lines: ["Invented"] }]));
    reader.override = () => Promise.resolve({ pageCount: 1, pages: [], text: long });
    await call();
    held.rows.delete("_binary_text/bin-1#2");

    const again = await call();

    expect(again).toMatchObject({ ok: true, cached: false });
    expect(again.ok && again.text).toBe(long);
    expect(world.reads).toBe(2);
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
