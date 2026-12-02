import { describe, expect, it } from "vitest";

import { base64ToBytes } from "../../../src/lib/base64.ts";
import {
  extractPdfText,
  inspectDocument,
  isRenderError,
  pdfPageCount,
  renderTiffPage,
  tiffPageCount,
} from "../../../src/lib/render/index.ts";
import {
  ENCRYPTED_OWNER_ONLY,
  ENCRYPTED_USER,
  PATTERN_G3_2D,
  RGB_LZW_PREDICTOR,
  RUNS_G4,
} from "../../unit/lib/render/inline-fixtures.ts";
import { examplePdf } from "../../unit/lib/render/pdf-writer.ts";
import { decodePng } from "../../unit/lib/render/png-reader.ts";
import {
  bilevelPattern,
  packBits1,
  rgbPattern,
  writeTiff,
} from "../../unit/lib/render/tiff-writer.ts";

// The render module inside real workerd: the same code the Worker bundles, with the
// platform's CompressionStream, DecompressionStream and a dynamically imported PDF reader.

/** An RGB page in Deflate strips of eight rows. */
const deflatePage = (width: number, height: number) => ({
  width,
  height,
  data: rgbPattern(width, height),
  photometric: 2,
  samplesPerPixel: 3,
  bitsPerSample: 8,
  compression: "deflate" as const,
  rowsPerStrip: 8,
});

/** The pixels of one page of `bytes`, rendered at its own size. */
async function pixelsOf(bytes: Uint8Array, index: number): Promise<Uint8Array> {
  const rendered = await renderTiffPage(bytes, index, { maxEdge: 2048 });
  const decoded = await decodePng(rendered.png);
  return decoded.pixels;
}

describe("document rendering in workerd", () => {
  it("renders a TIFF page to a PNG, pixel for pixel", async () => {
    const data = rgbPattern(53, 30);
    const bytes = await writeTiff([
      {
        width: 53,
        height: 30,
        data,
        photometric: 2,
        samplesPerPixel: 3,
        bitsPerSample: 8,
        compression: "lzw",
        predictor: true,
        rowsPerStrip: 8,
      },
    ]);
    expect(inspectDocument(bytes, "image/tiff")).toEqual({ kind: "tiff", pageCount: 1 });
    const rendered = await renderTiffPage(bytes, 0);
    const decoded = await decodePng(rendered.png);
    expect(decoded.pixels).toEqual(data);
  });

  it.each([
    ["libtiff Group 4 (every run length)", RUNS_G4],
    ["libtiff Group 3 two-dimensional", PATTERN_G3_2D],
    ["libtiff LZW with a predictor", RGB_LZW_PREDICTOR],
  ])("decodes %s", async (_name, base64) => {
    const bytes = base64ToBytes(base64);
    expect(tiffPageCount(bytes)).toBe(1);
    const rendered = await renderTiffPage(bytes, 0, { maxEdge: 2048 });
    const decoded = await decodePng(rendered.png);
    // The page as it came out: its own size, or MAX_EDGE for a page wider than that.
    expect(decoded).toMatchObject({ width: rendered.width, height: rendered.height });
    expect(rendered.width).toBe(Math.min(rendered.sourceWidth, 2048));
    expect(decoded.pixels.some((value) => value !== decoded.pixels[0])).toBe(true);
  });

  it("renders a full 200 dpi letter-size bilevel page quickly and downscaled", async () => {
    const width = 1700;
    const height = 2200;
    const black = new Uint8Array(width * height);
    const small = bilevelPattern(425, 550);
    for (let y = 0; y < 550; y++)
      for (let x = 0; x < 425; x++)
        if (small[y * 425 + x] === 1)
          black.fill(1, y * 4 * width + x * 4, y * 4 * width + x * 4 + 4);
    const bytes = await writeTiff([
      {
        width,
        height,
        data: packBits1(black, width, height),
        photometric: 0,
        bitsPerSample: 1,
        compression: "lzw",
      },
    ]);
    const started = performance.now();
    const rendered = await renderTiffPage(bytes, 0);
    const elapsed = performance.now() - started;
    expect(rendered).toMatchObject({
      width: 1236,
      height: 1600,
      sourceWidth: 1700,
      sourceHeight: 2200,
    });
    expect(rendered.png.length).toBeLessThan(400_000);
    expect(elapsed).toBeLessThan(10_000);
  });

  it("types the failures", async () => {
    const bytes = await writeTiff([
      { width: 4, height: 4, data: new Uint8Array(16), photometric: 1, bitsPerSample: 8 },
    ]);
    await expect(renderTiffPage(bytes, 3)).rejects.toMatchObject({ code: "page_out_of_range" });
    await expect(renderTiffPage(bytes.subarray(0, 12), 0)).rejects.toSatisfy(isRenderError);
  });

  it("reads a many-strip Deflate TIFF through workerd's DecompressionStream without detaching it", async () => {
    // Each strip's compressed bytes go to the stream as a view of the file itself, with no
    // copy: if the platform took ownership of (detached or transferred) that buffer, every
    // strip after the first, and every later render from the same bytes, would read nothing.
    const first = deflatePage(53, 30);
    const second = deflatePage(40, 21);
    const bytes = await writeTiff([first, second]);
    const before = Uint8Array.from(bytes);

    expect(await pixelsOf(bytes, 0)).toEqual(first.data);
    // The caller's buffer is as it was: not detached, not emptied, not changed.
    expect(bytes.buffer.byteLength).toBe(before.length);
    expect(bytes).toHaveLength(before.length);
    expect(bytes).toEqual(before);

    expect(await pixelsOf(bytes, 1)).toEqual(second.data);
    expect(await pixelsOf(bytes, 0)).toEqual(first.data);
    expect(bytes).toEqual(before);
  });

  it("extracts PDF text through the dynamically imported reader", async () => {
    const bytes = await examplePdf({ withBlankPage: true });
    expect(inspectDocument(bytes)).toEqual({ kind: "pdf" });
    expect(await pdfPageCount(bytes)).toBe(3);
    const result = await extractPdfText(bytes);
    expect(result.pages[0]?.text).toContain("Example page one");
    expect(result.pages[1]?.text).toContain("Example page two");
    expect(result.pages[2]).toMatchObject({ hasText: false, reason: "no_text_layer" });
  });

  it("reports an encrypted PDF without throwing, and opens an owner-password-only one", async () => {
    expect(await extractPdfText(base64ToBytes(ENCRYPTED_USER))).toEqual({
      pages: [],
      reason: "encrypted",
    });
    const owner = await extractPdfText(base64ToBytes(ENCRYPTED_OWNER_ONLY));
    expect(owner.pages[0]?.text).toContain("Example page one");
  });

  it("types a damaged PDF", async () => {
    await expect(extractPdfText(new Uint8Array(0))).rejects.toMatchObject({ code: "corrupt" });
  });
});
