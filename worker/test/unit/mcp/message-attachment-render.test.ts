// `get_message_attachment` on a TIFF scan and a PDF: the page as an image, the text layer as text.
//
// What is pinned here:
//
//   - a TIFF page comes back as a PNG image content block beside the item, chosen by
//     `page` (default 1), sized by `maxEdge`, with `pageCount`, `page`, `width`, `height`
//     and `rendered`; a page past the end is an `invalid_page` error naming the count
//   - a PDF comes back as `text` (every page behind a marker line, or only the pages
//     named), with a `pages` summary; a page with no text layer and a password-protected
//     file say so with a stable `code`
//   - what a file is comes from its bytes, never from its reported type
//   - one policy: a rule on `image` withholds the rendered page and a rule on `text`
//     withholds a PDF's words (neither is even read), a Communication rule removes the item
//   - a file that cannot be read keeps its metadata, a code and a fixed note; the log
//     carries the code and nothing of the document
//   - text and PNG attachments answer exactly as they did before PDF and TIFF were read
//
// Every file below is synthetic.

import { beforeEach, describe, expect, it } from "vitest";

import { base64ToBytes } from "../../../src/lib/base64.ts";
import { buildRules } from "../../../src/policy/rules.ts";
import { ENCRYPTED_USER } from "../lib/render/inline-fixtures.ts";
import { writePdf } from "../lib/render/pdf-writer.ts";
import { decodePng } from "../lib/render/png-reader.ts";
import { grayPattern, writeTiff } from "../lib/render/tiff-writer.ts";

import {
  HEALTH_SYSTEM_A,
  HEALTH_SYSTEM_B,
  NOW,
  connectTools,
  fakeDeps,
  fakeState,
} from "./helpers.ts";

import type { Logger } from "../../../src/lib/log.ts";
import type { PortalMessageRecord } from "../../../src/mcp/deps.ts";
import type { PolicyRuleInput } from "../../../src/policy/rules.ts";
import type { FakeState } from "./helpers.ts";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

const rules = (...input: PolicyRuleInput[]) => buildRules(input);

interface Block {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

const world: { state: FakeState; client: Client; logs: [string, Record<string, unknown>][] } = {
  state: fakeState(),
  client: undefined as unknown as Client,
  logs: [],
};

/** What a logger does with a level these paths never use. */
const ignore = (): void => {
  // Only warnings are recorded.
};

/** A logger that keeps every warn line, which is the only level these paths use. */
function spyLog(): Logger {
  const log: Logger = {
    debug: ignore,
    info: ignore,
    warn: (event, fields) => {
      world.logs.push([event, fields ?? {}]);
    },
    error: ignore,
    time: async (_event, fn) => fn(),
    child: () => log,
  };
  return log;
}

beforeEach(async () => {
  world.logs = [];
  world.state = fakeState({
    messageSync: [
      {
        healthSystemId: HEALTH_SYSTEM_A,
        lastAttemptAt: NOW - 600,
        lastOkAt: NOW - 600,
        lastErrorCode: null,
        complete: true,
        gaps: [],
      },
    ],
  });
  world.client = await connectTools({ ...fakeDeps(world.state), log: spyLog() });
});

/** One message with one stored attachment of this reported type and these bytes. */
function storeFile(contentType: string, bytes: Uint8Array): void {
  const id = "att-1";
  const message: PortalMessageRecord = {
    threadId: "thread-1",
    messageId: "msg:thread-1:fp",
    fingerprint: "fp",
    thread: {
      subject: "Invented subject",
      folder: "conversations",
      external: false,
      practitioners: [{ name: "Nurse Example A" }],
    },
    message: {
      sent: "2026-03-01T10:00:00.000Z",
      role: "practitioner",
      body: "Invented text",
      attachments: [{ name: "invented-scan", extension: "X" }],
    },
    files: [{ id, status: "stored", contentType, size: bytes.length }],
    missing: false,
  };
  world.state.portalMessages.set(HEALTH_SYSTEM_A, [message]);
  world.state.attachmentContent.set(`${HEALTH_SYSTEM_A}:${id}`, bytes);
}

/** A grayscale, uncompressed TIFF page of this size. */
function tiffPage(width: number, height: number) {
  return {
    width,
    height,
    data: grayPattern(width, height),
    photometric: 1,
    samplesPerPixel: 1,
    bitsPerSample: 8,
  };
}

/** Three pages, each a different size, so a decoded PNG says which page it is. */
async function threePageTiff(): Promise<Uint8Array> {
  return writeTiff([tiffPage(40, 30), tiffPage(60, 20), tiffPage(20, 50)]);
}

interface Raw {
  content: Block[];
  isError?: boolean;
}

async function rawCall(args: Record<string, unknown>): Promise<Raw> {
  return (await world.client.callTool({
    name: "get_message_attachment",
    arguments: { attachmentId: "att-1", ...args },
  })) as Raw;
}

/** The answer's JSON envelope and every content block after it. */
async function answer(args: Record<string, unknown> = {}) {
  const raw = await rawCall(args);
  const envelope = JSON.parse(raw.content[0]?.text ?? "{}") as {
    items?: Record<string, unknown>[];
    warnings: string[];
    error?: string;
    detail?: string;
  };
  return { raw, envelope, item: envelope.items?.[0] ?? {}, blocks: raw.content.slice(1) };
}

describe("a TIFF scan", () => {
  it("returns page 2 as a PNG image block, with the page's own size", async () => {
    storeFile("image/tiff", await threePageTiff());

    const { raw, item, blocks } = await answer({ page: 2 });

    expect(raw.isError).toBeUndefined();
    expect(item).toMatchObject({
      kind: "message_attachment",
      id: "att-1",
      status: "stored",
      contentType: "image/tiff",
      pageCount: 3,
      page: 2,
      width: 60,
      height: 20,
      rendered: "png",
      image: { contentType: "image/png", returnedAs: "image content block" },
    });
    expect(item).not.toHaveProperty("note");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    const png = await decodePng(base64ToBytes(blocks[0]?.data ?? ""));
    expect([png.width, png.height]).toStrictEqual([60, 20]);
    expect(png.pixels).toStrictEqual(grayPattern(60, 20));
  });

  it("returns the first page when no page is asked for", async () => {
    storeFile("image/tiff", await threePageTiff());

    const { item, blocks } = await answer();

    expect(item).toMatchObject({ pageCount: 3, page: 1, width: 40, height: 30 });
    const png = await decodePng(base64ToBytes(blocks[0]?.data ?? ""));
    expect([png.width, png.height]).toStrictEqual([40, 30]);
  });

  it("scales a page down to maxEdge and never up", async () => {
    storeFile("image/tiff", await writeTiff([tiffPage(200, 100)]));

    const small = await answer({ maxEdge: 50 });
    const large = await answer({ maxEdge: 2048 });

    expect(small.item).toMatchObject({ width: 50, height: 25 });
    expect(large.item).toMatchObject({ width: 200, height: 100 });
  });

  it("reads a scan by its bytes, whatever type the portal reported", async () => {
    storeFile("application/pdf", await threePageTiff());

    const { item, blocks } = await answer({ page: 3 });

    expect(item).toMatchObject({ contentType: "application/pdf", pageCount: 3, page: 3 });
    expect(blocks).toHaveLength(1);
  });

  it("answers a page past the end with an invalid_page error that names the count", async () => {
    storeFile("image/tiff", await threePageTiff());

    const { raw, envelope } = await answer({ page: 4 });

    expect(raw.isError).toBe(true);
    expect(raw.content).toHaveLength(1);
    expect(envelope.error).toBe("invalid_page");
    expect(envelope.detail).toBe("page 4 of a 3-page TIFF");
  });

  it("does not say how many pages there are to a caller whose policy hides pageCount", async () => {
    storeFile("image/tiff", await threePageTiff());
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-count",
      scope_tool: "get_message_attachment",
      paths_json: JSON.stringify(["pageCount"]),
    });

    const { raw, envelope } = await answer({ page: 4 });

    expect(raw.isError).toBe(true);
    expect(envelope.error).toBe("invalid_page");
    expect(envelope.detail).toBe("page 4 does not exist in this TIFF");
    expect(raw.content[0]?.text).not.toContain("3-page");
  });

  it("does not look at the page asked for when the policy hides the image", async () => {
    storeFile("image/tiff", await threePageTiff());
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-img",
      scope_tool: "get_message_attachment",
      paths_json: JSON.stringify(["image", "pageCount"]),
    });

    const { raw, item } = await answer({ page: 9 });

    // An answer, not an error: neither the count nor whether the page exists leaves.
    expect(raw.isError).toBeUndefined();
    expect(item).not.toHaveProperty("pageCount");
    expect(raw.content[0]?.text).not.toContain("3-page");
    expect(raw.content[0]?.text).not.toContain("invalid_page");
  });

  it("rejects a page below 1 and a maxEdge outside the library's bounds", async () => {
    storeFile("image/tiff", await threePageTiff());

    for (const args of [{ page: 0 }, { page: 1.5 }, { maxEdge: 15 }, { maxEdge: 2049 }]) {
      const raw = await rawCall(args);
      expect(raw.isError, JSON.stringify(args)).toBe(true);
      expect(raw.content.map((block) => block.type)).toStrictEqual(["text"]);
    }
  });

  it("ignores the PDF argument, and says so", async () => {
    storeFile("image/tiff", await threePageTiff());

    const { envelope, blocks } = await answer({ pages: [1] });

    expect(envelope.warnings).toContain("argument_ignored:pages");
    expect(blocks).toHaveLength(1);
  });

  it("withholds the page, unrendered, when a rule hides the item's image", async () => {
    storeFile("image/tiff", await threePageTiff());
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-img",
      scope_tool: "get_message_attachment",
      paths_json: JSON.stringify(["image"]),
    });

    const { item, envelope, blocks } = await answer({ page: 2 });

    expect(blocks).toStrictEqual([]);
    expect(item).toMatchObject({ pageCount: 3, page: 2 });
    expect(item).not.toHaveProperty("image");
    expect(item).not.toHaveProperty("width");
    expect(item).not.toHaveProperty("rendered");
    expect(envelope.warnings.some((warning) => warning.endsWith(".image"))).toBe(true);
  });

  it("is not withheld by a rule on text, which is another field", async () => {
    storeFile("image/tiff", await threePageTiff());
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-txt",
      scope_tool: "get_message_attachment",
      paths_json: JSON.stringify(["text"]),
    });

    const { blocks } = await answer();

    expect(blocks).toHaveLength(1);
  });

  it("finds nothing under a Communication rule", async () => {
    storeFile("image/tiff", await threePageTiff());
    world.state.rules = rules({ rule_type: "resource", target: "Communication" });

    const { envelope, blocks } = await answer();

    expect(envelope.items).toStrictEqual([]);
    expect(blocks).toStrictEqual([]);
  });

  it("keeps the metadata and gives a code, a fixed note and a log line of codes only, for a damaged file", async () => {
    const good = await threePageTiff();
    // Cut inside the first page's data: still a TIFF by its header, no longer a readable one.
    storeFile("image/tiff", good.slice(0, 120));

    const { raw, item, envelope, blocks } = await answer();

    expect(raw.isError).toBeUndefined();
    expect(blocks).toStrictEqual([]);
    expect(item).toMatchObject({
      status: "stored",
      contentType: "image/tiff",
      name: "invented-scan",
    });
    expect(item.code).toMatch(/^document_/u);
    expect(typeof item.note).toBe("string");
    expect(item).not.toHaveProperty("image");
    expect(envelope.warnings).toContain(item.code);
    expect(world.logs).toStrictEqual([
      ["mcp.document_render_failed", { tool: "get_message_attachment", code: item.code }],
    ]);
  });
});

/** A two-page PDF of invented words. */
const two = async () =>
  writePdf([{ lines: ["Invented first page"] }, { lines: ["Invented second page"], flate: true }]);

describe("a PDF", () => {
  it("returns the text of every page behind a marker line, with a summary per page", async () => {
    storeFile("application/pdf", await two());

    const { raw, item, blocks } = await answer();

    expect(raw.isError).toBeUndefined();
    expect(blocks).toStrictEqual([]);
    expect(item.text).toBe(
      "--- page 1 of 2 ---\nInvented first page\n\n--- page 2 of 2 ---\nInvented second page",
    );
    expect(item).toMatchObject({
      kind: "message_attachment",
      contentType: "application/pdf",
      pageCount: 2,
      chars: (item.text as string).length,
      pages: [
        { page: 1, chars: 19, hasText: true },
        { page: 2, chars: 20, hasText: true },
      ],
    });
    expect(item).not.toHaveProperty("note");
    expect(item).not.toHaveProperty("code");
  });

  it("returns only the pages asked for, once each and in page order", async () => {
    storeFile("application/pdf", await two());

    const { item } = await answer({ pages: [2, 2] });

    expect(item.text).toBe("--- page 2 of 2 ---\nInvented second page");
    expect(item).toMatchObject({ pageCount: 2, pages: [{ page: 2, hasText: true }] });
  });

  it("answers a page past the end with an invalid_page error that names the count", async () => {
    storeFile("application/pdf", await two());

    const { raw, envelope } = await answer({ pages: [1, 3] });

    expect(raw.isError).toBe(true);
    expect(envelope.error).toBe("invalid_page");
    expect(envelope.detail).toBe("page 3 of a 2-page PDF");
  });

  it("does not say how many pages a PDF has to a caller whose policy hides pageCount", async () => {
    storeFile("application/pdf", await two());
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-count",
      scope_tool: "get_message_attachment",
      paths_json: JSON.stringify(["pageCount"]),
    });

    const { raw, envelope } = await answer({ pages: [9] });

    expect(raw.isError).toBe(true);
    expect(envelope.detail).toBe("page 9 does not exist in this PDF");
  });

  it("marks a page with no text layer, and leaves the item's code off while another has text", async () => {
    storeFile("application/pdf", await writePdf([{ lines: ["Invented words"] }, { lines: [] }]));

    const { item } = await answer();

    expect(item.pages).toStrictEqual([
      { page: 1, chars: 14, hasText: true },
      { page: 2, chars: 0, hasText: false, code: "no_text_layer" },
    ]);
    expect(item).not.toHaveProperty("code");
  });

  it("says there is no text layer at all when no page has one", async () => {
    storeFile("application/pdf", await writePdf([{ lines: [] }, { lines: [] }]));

    const { item } = await answer();

    expect(item).toMatchObject({ code: "no_text_layer", text: "", chars: 0, pageCount: 2 });
    expect(item.pages).toStrictEqual([
      { page: 1, chars: 0, hasText: false, code: "no_text_layer" },
      { page: 2, chars: 0, hasText: false, code: "no_text_layer" },
    ]);
    expect(typeof item.note).toBe("string");
  });

  it("says a password-protected PDF is encrypted and returns no text", async () => {
    storeFile("application/pdf", base64ToBytes(ENCRYPTED_USER));

    const { item } = await answer();

    expect(item).toMatchObject({ code: "encrypted", status: "stored" });
    expect(item).not.toHaveProperty("text");
    expect(item).not.toHaveProperty("pages");
    expect(typeof item.note).toBe("string");
  });

  it("reads a PDF served under another type, and ignores the TIFF arguments with a warning", async () => {
    storeFile("application/octet-stream", await two());

    const { item, envelope } = await answer({ page: 2, maxEdge: 100 });

    expect(item).toMatchObject({ pageCount: 2 });
    expect(envelope.warnings).toStrictEqual(
      expect.arrayContaining(["argument_ignored:page", "argument_ignored:maxEdge"]),
    );
  });

  it("is withheld, unread, by a rule on text, and not by a rule on image", async () => {
    storeFile("application/pdf", await two());
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-txt",
      scope_tool: "get_message_attachment",
      paths_json: JSON.stringify(["text"]),
    });

    const hidden = await answer();
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-img",
      scope_tool: "get_message_attachment",
      paths_json: JSON.stringify(["image"]),
    });
    const shown = await answer();

    expect(hidden.raw.content[0]?.text).not.toContain("first page");
    expect(hidden.item).not.toHaveProperty("text");
    expect(hidden.item).not.toHaveProperty("pages");
    expect(hidden.envelope.warnings.some((warning) => warning.endsWith(".text"))).toBe(true);
    expect(shown.item.text).toContain("Invented first page");
  });

  it("is not returned when a rule hides the pages' own fields", async () => {
    storeFile("application/pdf", await two());
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-pages",
      scope_tool: "get_message_attachment",
      paths_json: JSON.stringify(["pages"]),
    });

    const { item } = await answer();

    expect(item).not.toHaveProperty("pages");
  });

  it("keeps the metadata and gives a code for a file that is not a readable PDF", async () => {
    storeFile("application/pdf", new TextEncoder().encode("%PDF-1.4\nthis is not a pdf"));

    const { raw, item, envelope } = await answer();

    expect(raw.isError).toBeUndefined();
    expect(item).toMatchObject({ status: "stored", code: "document_corrupt" });
    expect(item).not.toHaveProperty("text");
    expect(envelope.warnings).toContain("document_corrupt");
    expect(world.logs).toStrictEqual([
      ["mcp.document_render_failed", { tool: "get_message_attachment", code: "document_corrupt" }],
    ]);
  });
});

describe("the files it already served", () => {
  it("answers a text file exactly as before, and ignores the render arguments with a warning", async () => {
    storeFile("text/html; charset=utf-8", new TextEncoder().encode("<p>Invented &amp; text</p>"));

    const { item, envelope, blocks } = await answer();

    expect(blocks).toStrictEqual([]);
    expect(item).toStrictEqual({
      resourceType: "Communication",
      kind: "message_attachment",
      id: "att-1",
      messageId: item.messageId,
      threadId: "thread-1",
      subject: "Invented subject",
      sent: "2026-03-01T10:00:00.000Z",
      name: "invented-scan",
      extension: "X",
      status: "stored",
      contentType: "text/html; charset=utf-8",
      size: 26,
      source: item.source,
      healthSystem: item.healthSystem,
      healthSystemId: HEALTH_SYSTEM_A,
      chars: 15,
      text: "Invented & text",
      ...(item.firstParty !== undefined && { firstParty: item.firstParty }),
    });
    expect(envelope.warnings).not.toContain("document_corrupt");
    const ignoredToo = await answer({ page: 2 });
    expect(ignoredToo.envelope.warnings).toContain("argument_ignored:page");
  });

  it("answers a PNG exactly as before: the item with an image descriptor, and the image block", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]);
    storeFile("image/png", png);

    const { item, blocks } = await answer();

    expect(item).toMatchObject({
      status: "stored",
      contentType: "image/png",
      image: { contentType: "image/png", returnedAs: "image content block" },
    });
    expect(item).not.toHaveProperty("pageCount");
    expect(item).not.toHaveProperty("note");
    expect(blocks).toStrictEqual([{ type: "image", data: "iVBORwkJ", mimeType: "image/png" }]);
  });

  it("answers bytes that are neither with the note it always gave", async () => {
    storeFile("application/octet-stream", new Uint8Array(100));

    const { item, envelope, blocks } = await answer();

    expect(blocks).toStrictEqual([]);
    expect(item.note).toContain("cannot be returned");
    expect(item).not.toHaveProperty("code");
    expect(envelope.warnings).not.toContain("document_corrupt");
  });

  it("does not touch another health system's file of the same id", async () => {
    storeFile("image/tiff", await threePageTiff());
    world.state.attachmentContent.set(`${HEALTH_SYSTEM_B}:att-1`, new Uint8Array(10));

    const { item } = await answer();

    expect(item).toMatchObject({ pageCount: 3 });
  });
});
