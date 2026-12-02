// What a render may cost. The Worker's isolate is about 128 MB and serves every MCP call,
// so the page that comes out is bounded (MAX_EDGE, MAX_OUTPUT_BYTES), a page that must be
// decoded in one piece is bounded (MAX_STRIP_BYTES), and the PNG is written a band at a
// time. The memory itself was measured with a real process (docs/mcp.md has the table);
// these tests hold the bounds that measurement rests on, with synthetic pages only.

import { describe, expect, it } from "vitest";

import { renderTiffPage } from "../../../../src/lib/render/index.ts";
import { DEFAULT_MAX_EDGE, MAX_EDGE, MAX_OUTPUT_BYTES } from "../../../../src/lib/render/limits.ts";
import { encodePng, encodePngRows } from "../../../../src/lib/render/png.ts";

import { decodePng } from "./png-reader.ts";
import { grayPattern, rgbPattern, seeded, short, writeTiff } from "./tiff-writer.ts";

import type { PngFilter } from "../../../../src/lib/render/png.ts";

/** An RGB page of one flat colour, compressed so the file stays small. */
function flatRgb(width: number, height: number, rowsPerStrip: number) {
  return {
    width,
    height,
    data: new Uint8Array(width * height * 3).fill(200),
    photometric: 2,
    samplesPerPixel: 3,
    bitsPerSample: 8,
    compression: "packbits" as const,
    rowsPerStrip,
  };
}

describe("the size of a rendered page", () => {
  it("refuses a maxEdge past MAX_EDGE and accepts MAX_EDGE itself", async () => {
    const bytes = await writeTiff([flatRgb(64, 64, 64)]);

    await expect(renderTiffPage(bytes, 0, { maxEdge: MAX_EDGE + 1 })).rejects.toMatchObject({
      code: "bad_option",
    });
    await expect(renderTiffPage(bytes, 0, { maxEdge: MAX_EDGE })).resolves.toMatchObject({
      width: 64,
    });
  });

  it("brings a colour page that would pass the output budget down to fit it, aspect kept", async () => {
    // 3000 x 2000 RGB, many strips: at 2048 wide it would be 2048 x 1365 x 3 = 8.4 MB.
    const bytes = await writeTiff([flatRgb(3000, 2000, 50)]);

    const fitted = await renderTiffPage(bytes, 0, { maxEdge: MAX_EDGE });

    expect(fitted.width * fitted.height * 3).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(fitted.width).toBeLessThan(2048);
    expect(fitted.width / fitted.height).toBeCloseTo(1.5, 1);
    // The default size is inside the budget, so it is exactly what was asked for.
    const normal = await renderTiffPage(bytes, 0);
    expect(normal).toMatchObject({ width: DEFAULT_MAX_EDGE, height: 1067 });
  });

  it("keeps a gray page at the full MAX_EDGE, its output being a third of a colour one", async () => {
    // 8192 x 8192 bilevel in one strip: 8 MB decoded, 1 KB or so on disk, 4 MB as a page.
    const bytes = await writeTiff([
      {
        width: 8192,
        height: 8192,
        data: new Uint8Array(1024 * 8192),
        photometric: 0,
        bitsPerSample: 1,
        compression: "packbits",
        rowsPerStrip: 8192,
      },
    ]);

    const rendered = await renderTiffPage(bytes, 0, { maxEdge: MAX_EDGE });

    expect(rendered).toMatchObject({ width: 2048, height: 2048 });
    const decoded = await decodePng(rendered.png);
    expect(decoded.pixels.every((value) => value === 255)).toBe(true);
  });
});

describe("pages that are legitimate at the strip bound", () => {
  it.each([
    ["300 dpi US letter", 2550, 3300, 1236, 1600],
    ["300 dpi A4", 2480, 3508, 1131, 1600],
  ])("%s as one RGB strip renders at the default size", async (_name, width, height, w, h) => {
    const bytes = await writeTiff([flatRgb(width, height, height)]);

    const rendered = await renderTiffPage(bytes, 0);

    expect(rendered).toMatchObject({ width: w, height: h, sourceWidth: width });
  });

  it("200 dpi US letter RGB as one LZW strip renders at the default size", async () => {
    const bytes = await writeTiff([
      {
        width: 1700,
        height: 2200,
        data: rgbPattern(1700, 2200),
        photometric: 2,
        samplesPerPixel: 3,
        bitsPerSample: 8,
        compression: "lzw",
        predictor: true,
        rowsPerStrip: 2200,
      },
    ]);

    expect(await renderTiffPage(bytes, 0)).toMatchObject({ width: 1236, height: 1600 });
  });

  it("the same page in many strips is not limited by the strip bound", async () => {
    // 600 dpi US letter gray is 34 MB decoded: refused as one compressed strip, fine in 64-row strips.
    const bytes = await writeTiff([
      {
        width: 5100,
        height: 6600,
        data: new Uint8Array(5100 * 6600).fill(230),
        photometric: 1,
        bitsPerSample: 8,
        compression: "packbits",
        rowsPerStrip: 64,
      },
    ]);

    expect(await renderTiffPage(bytes, 0)).toMatchObject({ width: 1236, height: 1600 });
  });
});

/** A row source that is never asked. */
function noRow(): void {
  // Nothing to fill.
}

describe("one strip buffer serves every strip", () => {
  it.each(["none", "packbits", "lzw", "deflate"] as const)(
    "%s strips decode pixel for pixel, and the file is left as it was",
    async (compression) => {
      // 41 rows in strips of 6: seven strips, the last one shorter, through one buffer.
      const data = rgbPattern(97, 41);
      const bytes = await writeTiff([
        {
          width: 97,
          height: 41,
          data,
          photometric: 2,
          samplesPerPixel: 3,
          bitsPerSample: 8,
          compression,
          predictor: compression === "lzw" || compression === "deflate",
          rowsPerStrip: 6,
        },
      ]);
      const before = Uint8Array.from(bytes);

      const rendered = await renderTiffPage(bytes, 0);
      const decoded = await decodePng(rendered.png);

      expect(decoded.pixels).toEqual(data);
      expect(bytes).toEqual(before);
    },
  );

  it("an uncompressed strip with bits to reverse is copied once, into that buffer, not into the file", async () => {
    const data = grayPattern(40, 30);
    const reversed = data.map((value) => {
      let v = value;
      v = ((v & 0xf0) >> 4) | ((v & 0x0f) << 4);
      v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
      return ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
    });
    const bytes = await writeTiff([
      {
        width: 40,
        height: 30,
        data: reversed,
        photometric: 1,
        bitsPerSample: 8,
        rowsPerStrip: 7,
        tags: [short(266, 2)],
      },
    ]);
    const before = Uint8Array.from(bytes);

    const rendered = await renderTiffPage(bytes, 0);
    const decoded = await decodePng(rendered.png);

    expect(decoded.pixels).toEqual(data);
    expect(bytes).toEqual(before);
  });
});

describe("the PNG is written a band at a time", () => {
  const filters: PngFilter[] = ["none", "sub", "up"];

  it.each(filters)("an image of many bands round-trips with the %s filter", async (filter) => {
    // 1000 x 700 RGB is 2.1 MB of scanlines: eight bands of 256 KiB.
    const next = seeded(11);
    const pixels = Uint8Array.from(
      { length: 1000 * 700 * 3 },
      (_, index) => (index % 5 === 0 ? next() : index >> 3) & 0xff,
    );

    const decoded = await decodePng(
      await encodePng({ width: 1000, height: 700, channels: 3, pixels }, filter),
    );

    expect(decoded.pixels).toEqual(pixels);
  });

  it("asks for each row once, in order, and never holds the image", async () => {
    const asked: number[] = [];
    const png = await encodePngRows(40, 600, 1, (y, into) => {
      asked.push(y);
      into.set(grayPattern(40, 1).map((value) => (value + y) & 0xff));
    });

    expect(asked).toEqual(Array.from({ length: 600 }, (_, y) => y));
    const decoded = await decodePng(png);
    expect(decoded).toMatchObject({ width: 40, height: 600 });
    expect(decoded.pixels[40 * 599]).toBe((grayPattern(40, 1)[0]! + 599) & 0xff);
  });

  it("refuses an image with no size", async () => {
    await expect(encodePngRows(0, 10, 1, noRow)).rejects.toThrow(RangeError);
  });
});
