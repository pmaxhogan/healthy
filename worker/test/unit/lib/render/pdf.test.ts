import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { extractPdfText, isRenderError, pdfPageCount } from "../../../../src/lib/render/index.ts";

import { examplePdf, writePdf } from "./pdf-writer.ts";

const here = path.dirname(new URL(import.meta.url).pathname);
const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(path.join(here, "../../../fixtures/render", name)));

describe("extractPdfText", () => {
  it("reads every page of a text PDF, one with a Flate content stream", async () => {
    const result = await extractPdfText(await examplePdf());
    expect(result.pageCount).toBe(2);
    expect(result.reason).toBeUndefined();
    expect(result.pages.map((page) => page.index)).toEqual([0, 1]);
    expect(result.pages[0]).toMatchObject({ hasText: true });
    expect(result.pages[0]?.text).toContain("Example page one");
    expect(result.pages[1]?.text).toContain("Example page two");
    expect(result.pages[1]?.text).toContain("Second line of page two");
    // The two lines are separate lines of text.
    expect(result.pages[1]?.text.split("\n").length).toBeGreaterThanOrEqual(2);
  });

  it("reads only the pages asked for, by 0-based index", async () => {
    const result = await extractPdfText(await examplePdf(), { pages: [1] });
    expect(result.pageCount).toBe(2);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]).toMatchObject({ index: 1, hasText: true });
  });

  it("reports a page with no text layer, with a typed reason", async () => {
    const result = await extractPdfText(await examplePdf({ withBlankPage: true }));
    expect(result.pages[2]).toEqual({
      index: 2,
      text: "",
      hasText: false,
      reason: "no_text_layer",
    });
    expect(result.pages[0]?.hasText).toBe(true);
  });

  it("refuses a page index outside the document", async () => {
    const bytes = await examplePdf();
    for (const pages of [[2], [-1], [0.5]]) {
      await expect(extractPdfText(bytes, { pages })).rejects.toMatchObject({
        code: "page_out_of_range",
      });
    }
  });

  it("counts pages", async () => {
    expect(await pdfPageCount(await examplePdf({ withBlankPage: true }))).toBe(3);
  });

  it("reports a document that needs a password as encrypted, without throwing", async () => {
    const bytes = fixture("encrypted-user.pdf");
    expect(await extractPdfText(bytes)).toEqual({ pages: [], reason: "encrypted" });
    expect(await pdfPageCount(bytes)).toBeUndefined();
  });

  it("opens a document that only has an owner password (the empty user password opens it)", async () => {
    const result = await extractPdfText(fixture("encrypted-owner-only.pdf"));
    expect(result.reason).toBeUndefined();
    expect(result.pages[0]?.text).toContain("Example page one");
  });

  it("leaves the caller's bytes intact (the reader takes ownership of what it is given)", async () => {
    const bytes = await examplePdf();
    const before = bytes.length;
    await extractPdfText(bytes);
    expect(bytes).toHaveLength(before);
    const again = await extractPdfText(bytes);
    expect(again.pageCount).toBe(2);
  });

  it("types a damaged file instead of throwing a reader exception", async () => {
    const good = await writePdf([{ lines: ["Example"] }]);
    for (const bytes of [
      new Uint8Array(0),
      Uint8Array.from("%PDF-1.4\nnot really\n", (c) => c.codePointAt(0) ?? 0),
      good.subarray(0, 40),
    ]) {
      const attempt = extractPdfText(bytes);
      await expect(attempt).rejects.toSatisfy(isRenderError);
      await expect(attempt).rejects.toMatchObject({ code: "corrupt" });
    }
  });
});
