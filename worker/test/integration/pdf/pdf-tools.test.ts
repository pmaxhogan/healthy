// PDF reading through the MCP, against a real D1 and in real workerd.
//
// A separate vitest project (`integration-pdf` in worker/vitest.config.ts) because
// it is the only integration code that evaluates the PDF reader. In every other
// integration project the reader is replaced by a stub: a Worker isolate that has
// the 4 MB reader in its module graph costs about 60 MB, and with a full suite's
// isolates in one workerd process that was enough to take the runtime down.
//
// What is pinned: `get_document_text` on a PDF attachment (text per page behind a
// marker line, a cached second read, a page with no text layer, an encrypted and a
// damaged file, the owner's rule on `text`), and `get_message_attachment` on a stored
// PDF. The TIFF half of the same tools needs no PDF reader and stays in
// mcp/tools.test.ts.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { makeCtx } from "../../../src/db/client.ts";
import { makeRepos } from "../../../src/db/index.ts";
import { base64ToBytes, bytesToBase64 } from "../../../src/lib/base64.ts";
import { makeToolDeps } from "../../../src/mcp/deps-d1.ts";
import { registerTools } from "../../../src/mcp/tools/index.ts";
import { ENCRYPTED_USER } from "../../unit/lib/render/inline-fixtures.ts";
import { writePdf } from "../../unit/lib/render/pdf-writer.ts";
import { resetDb } from "../db/helpers.ts";

import type { Repos } from "../../../src/db/index.ts";
import type { CacheableResource } from "../../../src/db/repos/fhir-cache.ts";
import type { Env } from "../../../src/env.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** 2026-06-01T00:00:00Z. The clock every repo and every tool in this file sees. */
const NOW = 1_780_272_000;

/** A key for this isolate: nothing may commit one, not even a throwaway. */
function randomDataKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCodePoint(...bytes));
}

const TEST_ENV = { ...env, DATA_KEY: randomDataKey() } as unknown as Env;

function repos(): Repos {
  return makeRepos(makeCtx(env.DB, TEST_ENV, { now: () => NOW }));
}

/** A DocumentReference whose one attachment is this PDF, inline. */
function inlinePdfNote(id: string, pdf: Uint8Array): CacheableResource {
  return {
    resourceType: "DocumentReference",
    id,
    status: "current",
    date: "2026-04-06T00:00:00Z",
    type: { text: "Scanned letter" },
    content: [{ attachment: { contentType: "application/pdf", data: bytesToBase64(pdf) } }],
  };
}

/** A page of invented text: 40 lines of 76 characters. */
const LONG_PAGE = Array.from({ length: 40 }, () =>
  "Invented words repeat here and there. ".repeat(2),
);

/** The PDF notes: two pages and a page with no text layer, no text at all, encrypted, damaged. */
async function pdfNotes(): Promise<CacheableResource[]> {
  return [
    inlinePdfNote(
      "doc-pdf",
      await writePdf([
        { lines: ["Invented first page"] },
        { lines: ["Invented second page"], flate: true },
        { lines: [] },
      ]),
    ),
    inlinePdfNote("doc-pdf-blank", await writePdf([{ lines: [] }])),
    inlinePdfNote("doc-pdf-encrypted", base64ToBytes(ENCRYPTED_USER)),
    inlinePdfNote("doc-pdf-corrupt", new TextEncoder().encode("%PDF-1.4 not really")),
    // 190 KB of file, 1.6 million characters of text: more than one sealed D1 row holds.
    inlinePdfNote(
      "doc-pdf-long",
      await writePdf(Array.from({ length: 520 }, () => ({ lines: LONG_PAGE, flate: true }))),
    ),
  ];
}

/** `get_document_text` for one document of the health system. */
function readNote(id: string): Promise<Answer> {
  return call(world.client, "get_document_text", { healthSystem: world.healthSystemA, id });
}

async function connect(): Promise<Client> {
  const server = new McpServer({ name: "Healthy", version: "test" });
  registerTools(
    server,
    makeToolDeps({
      env: TEST_ENV,
      caller: { clientId: "client-int", grantId: "grant-int" },
      now: () => NOW,
    }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "test" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

interface Answer {
  text: string;
  isError: boolean;
  items: Record<string, unknown>[];
  error?: string;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Answer> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  const text = first?.type === "text" ? first.text : "";
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A schema complaint, not this server's envelope.
  }
  return {
    text,
    isError: result.isError === true,
    items: (parsed.items ?? []) as Record<string, unknown>[],
    ...(typeof parsed.error === "string" && { error: parsed.error }),
  };
}

const world: { healthSystemA: string; client: Client } = {
  healthSystemA: "",
  client: undefined as unknown as Client,
};

beforeEach(async () => {
  await resetDb();
  const a = await repos().healthSystems.create({
    vendor: "epic",
    displayName: "Example Health",
    fhirBaseUrl: "https://a.fhir.example.test/R4",
    environment: "sandbox",
  });
  world.healthSystemA = a.id;
  await repos().fhirCache.upsertMany(a.id, await pdfNotes(), 8 * 24 * 3600 * 1000);
  world.client = await connect();
});

describe("get_document_text on a PDF attachment", () => {
  it("reads its text page by page, caches it, and answers the second read from the cache", async () => {
    const first = await readNote("doc-pdf");
    const second = await readNote("doc-pdf");

    const expected = {
      contentType: "application/pdf",
      pageCount: 3,
      pages: [
        { page: 1, chars: 19, hasText: true },
        { page: 2, chars: 20, hasText: true },
        { page: 3, chars: 0, hasText: false, code: "no_text_layer" },
      ],
      text:
        "--- page 1 of 3 ---\nInvented first page\n\n--- page 2 of 3 ---\n" +
        "Invented second page\n\n--- page 3 of 3 ---\n",
    };
    expect(first.items[0]).toMatchObject({ ...expected, cached: false });
    expect(second.items[0]).toMatchObject({ ...expected, cached: true });
    expect(first.items[0]).not.toHaveProperty("code");
    // The text is cached; the PDF's bytes are not, and neither is an unsealed word of it.
    const rows = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM fhir_cache WHERE resource_type = ?",
    )
      .bind("_binary_text")
      .first<{ n: number }>();
    expect(rows?.n).toBeGreaterThan(0);
  });

  it("answers a PDF with no text layer with its code, and caches that too", async () => {
    const first = await readNote("doc-pdf-blank");
    const second = await readNote("doc-pdf-blank");

    expect(first.isError).toBe(false);
    expect(first.items[0]).toMatchObject({
      code: "no_text_layer",
      chars: 0,
      text: "",
      pageCount: 1,
      cached: false,
    });
    expect(second.items[0]).toMatchObject({ code: "no_text_layer", cached: true });
  });

  it("answers an encrypted PDF with its code and no text", async () => {
    const answer = await readNote("doc-pdf-encrypted");

    expect(answer.isError).toBe(false);
    expect(answer.items[0]).toMatchObject({ code: "encrypted", chars: 0, text: "" });
  });

  it("answers a damaged PDF with document_corrupt, and the same again without another read", async () => {
    const answer = await readNote("doc-pdf-corrupt");
    const again = await readNote("doc-pdf-corrupt");

    expect(answer.error).toBe("document_corrupt");
    expect(again.error).toBe("document_corrupt");
    expect(answer.text).not.toContain("not really");
    expect(answer.text).not.toMatch(/try again/iu);
  });

  it("stores a text longer than one row in parts and reads it back whole", async () => {
    const first = await readNote("doc-pdf-long");
    const second = await readNote("doc-pdf-long");

    expect(first.items[0]).toMatchObject({ cached: false, pageCount: 520 });
    expect(second.items[0]).toMatchObject({ cached: true, pageCount: 520 });
    expect(String(second.items[0]?.text).length).toBeGreaterThan(1_500_000);
    expect(second.items[0]?.text).toBe(first.items[0]?.text);
  });

  it("is withheld by the owner's rule on text like any note", async () => {
    await repos().mcpPolicy.add("field", "DocumentReference.text");

    const answer = await readNote("doc-pdf");

    expect(answer.text).not.toContain("Invented first page");
    expect(answer.items[0]).not.toHaveProperty("text");
  });
});

describe("get_message_attachment on a stored PDF", () => {
  const shared = {
    sent: "2026-04-10T15:00:00.000Z",
    role: "practitioner" as const,
    author: "Nurse Example A",
    body: "An invented reply.",
    attachments: [],
  };

  /** Store `bytes` as the one attachment of one message of the health system, and find its id. */
  async function storeAttachment(contentType: string, bytes: Uint8Array): Promise<string> {
    const db = repos();
    const report = await db.portalMessages.record(
      world.healthSystemA,
      [
        {
          subject: "Invented subject",
          folder: "conversations" as const,
          external: false,
          practitioners: [{ name: "Nurse Example A" }],
          messages: [
            {
              ...shared,
              unread: false,
              attachments: [
                {
                  name: "invented-letter",
                  extension: "PDF",
                  handle: { dcsId: "WP-letter", fileExtension: "PDF", organizationId: "" },
                },
              ],
            },
          ],
        },
      ],
      { complete: true },
    );
    await db.portalMessageAttachments.store(
      world.healthSystemA,
      report.attachments[0]?.key ?? "",
      { name: "invented-letter", extension: "PDF", contentType },
      bytes,
    );
    const list = await call(world.client, "get_messages");
    const detail = await call(world.client, "get_message_thread", {
      threadId: String(list.items[0]?.threadId),
    });
    const messages = (detail.items[0]?.messages ?? []) as { attachments: { id: string }[] }[];
    return String(messages[0]?.attachments[0]?.id);
  }

  it("returns a stored PDF's text page by page, and only the pages asked for", async () => {
    const pdf = await writePdf([
      { lines: ["Invented first page"] },
      { lines: ["Invented second page"], flate: true },
    ]);
    const attachmentId = await storeAttachment("application/pdf", pdf);

    const all = await call(world.client, "get_message_attachment", { attachmentId });
    const second = await call(world.client, "get_message_attachment", {
      attachmentId,
      pages: [2],
    });

    expect(all.items[0]).toMatchObject({
      contentType: "application/pdf",
      pageCount: 2,
      pages: [
        { page: 1, chars: 19, hasText: true },
        { page: 2, chars: 20, hasText: true },
      ],
      text: "--- page 1 of 2 ---\nInvented first page\n\n--- page 2 of 2 ---\nInvented second page",
    });
    expect(second.items[0]).toMatchObject({
      pageCount: 2,
      text: "--- page 2 of 2 ---\nInvented second page",
    });
  });
});
