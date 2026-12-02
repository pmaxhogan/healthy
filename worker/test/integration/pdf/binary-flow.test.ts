// `documentText` against a real D1: what it spends on the health system, and what it remembers.
//
// The Binary is the metered thing (Epic answers 4135 once the day's quota is gone), so a
// document must cost one request however often it is asked for, including a document that
// cannot be read. The health system's client is replaced by one that counts reads; the cache,
// the sealing, the expiry and the PDF reader are the real ones. The rules of the cache itself
// (which failures, how long, parts) are in test/unit/mcp/binary-cache.test.ts.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeCtx } from "../../../src/db/client.ts";
import { makeRepos } from "../../../src/db/index.ts";
import { bytesToBase64 } from "../../../src/lib/base64.ts";
import { documentText } from "../../../src/mcp/binary.ts";
import { writePdf } from "../../unit/lib/render/pdf-writer.ts";
import { resetDb } from "../db/helpers.ts";

import type { Env } from "../../../src/env.ts";
import type { FhirClientResolver } from "../../../src/mcp/binary.ts";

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

/** The health system's client, counting the requests made of it. */
const resolveClient = (() =>
  Promise.resolve({
    client: {
      read: () => {
        world.reads += 1;
        return world.readError === undefined
          ? Promise.resolve(world.binary)
          : Promise.reject(world.readError);
      },
    },
  })) as unknown as FhirClientResolver;

const DAY = 24 * 3600;
const clock = { now: 1_780_272_000 };

/** A key for this isolate: nothing may commit one, not even a throwaway. */
function randomDataKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCodePoint(...bytes));
}

const TEST_ENV = { ...env, DATA_KEY: randomDataKey() } as unknown as Env;

const held: { call: () => ReturnType<typeof documentText> } = {
  call: () => Promise.reject(new Error("not set up")),
};
const call = () => held.call();

/** How many cache rows of the Binary text kind exist (a long text is several). */
async function storedRows(): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM fhir_cache WHERE resource_type = ?")
    .bind("_binary_text")
    .first<{ n: number }>();
  return row?.n ?? 0;
}

beforeEach(async () => {
  await resetDb();
  world.reads = 0;
  world.readError = undefined;
  world.binary = { contentType: "application/pdf", data: "" };
  clock.now = 1_780_272_000;
  const repos = makeRepos(makeCtx(env.DB, TEST_ENV, { now: () => clock.now }));
  const healthSystem = await repos.healthSystems.create({
    vendor: "epic",
    displayName: "Example Health",
    fhirBaseUrl: "https://a.fhir.example.test/R4",
    environment: "sandbox",
  });
  await repos.fhirCache.upsertMany(
    healthSystem.id,
    [
      {
        resourceType: "DocumentReference",
        id: "doc-1",
        status: "current",
        content: [{ attachment: { contentType: "application/pdf", url: "Binary/bin-1" } }],
      },
    ],
    90 * DAY * 1000,
  );
  held.call = () =>
    documentText({ repos, log: repos.ctx.log, resolveClient }, healthSystem.id, "doc-1");
});

describe("a document that cannot be read costs one request", () => {
  it("remembers a damaged PDF: the second call answers corrupt and fetches nothing", async () => {
    world.binary.data = bytesToBase64(new TextEncoder().encode("%PDF-1.4 not a pdf"));

    expect(await call()).toMatchObject({ ok: false, reason: "corrupt" });
    expect(await call()).toMatchObject({ ok: false, reason: "corrupt" });
    expect(world.reads).toBe(1);
  });

  it("remembers a body of a type that is not read, even when the record said PDF", async () => {
    world.binary = { contentType: "image/tiff", data: bytesToBase64(new Uint8Array([1, 2, 3])) };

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

  it("does not remember what is not the document's fault", async () => {
    world.readError = new Error("upstream down");

    expect(await call()).toMatchObject({ ok: false, reason: "upstream" });
    expect(await call()).toMatchObject({ ok: false, reason: "upstream" });
    expect(world.reads).toBe(2);
  });

  it("answers a PDF with no text layer from the cache the second time", async () => {
    world.binary.data = bytesToBase64(await writePdf([{ lines: [] }]));

    expect(await call()).toMatchObject({ ok: true, code: "no_text_layer", cached: false });
    expect(await call()).toMatchObject({ ok: true, code: "no_text_layer", cached: true });
    expect(world.reads).toBe(1);
  });
});

describe("a text longer than one row", () => {
  it("is stored in parts, read back whole, and is a miss when a part is gone", async () => {
    // 520 pages of 40 lines: about 1.6 million characters of text from a small file.
    const lines = Array.from({ length: 40 }, () =>
      "Invented words repeat here and there. ".repeat(2),
    );
    world.binary.data = bytesToBase64(
      await writePdf(Array.from({ length: 520 }, () => ({ lines, flate: true }))),
    );

    const first = await call();
    const second = await call();

    expect(first).toMatchObject({ ok: true, cached: false, pageCount: 520 });
    expect(second).toMatchObject({ ok: true, cached: true });
    expect(second.ok && second.text).toBe(first.ok ? first.text : "?");
    expect(second.ok ? second.text.length : 0).toBeGreaterThan(1_500_000);
    expect(world.reads).toBe(1);
    expect(await storedRows()).toBeGreaterThan(1);

    // Any one row gone (the first part, or one after it) leaves nothing to trust.
    await env.DB.prepare(
      "DELETE FROM fhir_cache WHERE rowid = (SELECT MAX(rowid) FROM fhir_cache WHERE resource_type = ?)",
    )
      .bind("_binary_text")
      .run();
    const third = await call();

    expect(third).toMatchObject({ ok: true, cached: false });
    expect(world.reads).toBe(2);
  });
});
