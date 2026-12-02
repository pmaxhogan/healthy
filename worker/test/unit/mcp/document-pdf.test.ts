// A PDF read for the document tools, and what a failed render is called.

import { describe, expect, it } from "vitest";

import { RenderError } from "../../../src/lib/render/errors.ts";
import { readPdfText } from "../../../src/mcp/document-pdf.ts";
import { RENDER_NOTES, renderToolCode } from "../../../src/mcp/render-errors.ts";
import { ENCRYPTED_USER } from "../lib/render/inline-fixtures.ts";
import { writePdf } from "../lib/render/pdf-writer.ts";

import type { RenderErrorCode } from "../../../src/lib/render/errors.ts";

describe("readPdfText", () => {
  it("puts every page behind a marker line and summarises each", async () => {
    const bytes = await writePdf([
      { lines: ["Invented one", "Invented two"] },
      { lines: ["Third"] },
    ]);

    const read = await readPdfText(bytes);

    expect(read).toStrictEqual({
      pageCount: 2,
      pages: [
        { page: 1, chars: 25, hasText: true },
        { page: 2, chars: 5, hasText: true },
      ],
      text: "--- page 1 of 2 ---\nInvented one\nInvented two\n\n--- page 2 of 2 ---\nThird",
    });
  });

  it("reads the pages named, 1-based, and keeps the document's page count in the markers", async () => {
    const bytes = await writePdf([{ lines: ["A"] }, { lines: ["B"] }, { lines: ["C"] }]);

    const read = await readPdfText(bytes, [3, 1]);

    expect(read.pageCount).toBe(3);
    expect(read.text).toBe("--- page 3 of 3 ---\nC\n\n--- page 1 of 3 ---\nA");
  });

  it("keeps a page with no text in the summary and says when none has any", async () => {
    const mixed = await readPdfText(await writePdf([{ lines: ["Words"] }, { lines: [] }]));
    const empty = await readPdfText(await writePdf([{ lines: [] }]));

    expect(mixed.pages[1]).toStrictEqual({
      page: 2,
      chars: 0,
      hasText: false,
      code: "no_text_layer",
    });
    expect(mixed.code).toBeUndefined();
    expect(empty).toMatchObject({ text: "", code: "no_text_layer", pageCount: 1 });
  });

  it("answers an encrypted document with a code and no pages", async () => {
    const bytes = Uint8Array.from(
      atob(ENCRYPTED_USER),
      (character) => character.codePointAt(0) ?? 0,
    );

    expect(await readPdfText(bytes)).toStrictEqual({ pages: [], text: "", code: "encrypted" });
  });

  it("throws the library's typed error for a page past the end and for a damaged file", async () => {
    const bytes = await writePdf([{ lines: ["A"] }]);

    await expect(readPdfText(bytes, [2])).rejects.toMatchObject({ code: "page_out_of_range" });
    await expect(readPdfText(new TextEncoder().encode("%PDF-1.4 nope"))).rejects.toBeInstanceOf(
      RenderError,
    );
  });
});

describe("renderToolCode", () => {
  it("maps every library code to one stable tool code, and an unknown error to a render failure", () => {
    const expected: Record<RenderErrorCode, string> = {
      unsupported_format: "document_unsupported_format",
      unsupported_compression: "document_unsupported_format",
      unsupported_feature: "document_unsupported_format",
      corrupt: "document_corrupt",
      too_large: "document_too_large",
      page_out_of_range: "invalid_page",
      bad_option: "document_render_failed",
      internal: "document_render_failed",
    };
    for (const [code, tool] of Object.entries(expected)) {
      expect(renderToolCode(new RenderError(code as RenderErrorCode, "x")), code).toBe(tool);
    }
    expect(renderToolCode(new Error("boom"))).toBe("document_render_failed");
    expect(renderToolCode("not an error")).toBe("document_render_failed");
  });

  it("has a fixed sentence for every code, none of it from the library", () => {
    for (const note of Object.values(RENDER_NOTES)) {
      expect(note.length).toBeGreaterThan(10);
      // ASCII: one UTF-8 byte per character.
      expect(new TextEncoder().encode(note)).toHaveLength(note.length);
    }
  });
});
