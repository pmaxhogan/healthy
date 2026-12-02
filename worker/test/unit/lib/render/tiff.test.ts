import { describe, expect, it } from "vitest";

import { renderTiffPage, tiffPageCount } from "../../../../src/lib/render/index.ts";
import { DEFAULT_MAX_EDGE } from "../../../../src/lib/render/limits.ts";

import { decodePng } from "./png-reader.ts";
import {
  bilevelPattern,
  grayPattern,
  long,
  packBits1,
  rational,
  rgbPattern,
  seeded,
  short,
  writeTiff,
} from "./tiff-writer.ts";

import type { TestCompression, TestPage } from "./tiff-writer.ts";

async function render(
  pages: TestPage[],
  index = 0,
  options: { maxEdge?: number; grayscale?: boolean } = {},
  bigEndian = false,
) {
  const bytes = await writeTiff(pages, { bigEndian });
  const rendered = await renderTiffPage(bytes, index, { maxEdge: 2048, ...options });
  return { rendered, decoded: await decodePng(rendered.png) };
}

const COMPRESSIONS: TestCompression[] = ["none", "packbits", "lzw", "deflate"];

describe("renderTiffPage: samples and compressions", () => {
  describe.each(COMPRESSIONS)("%s", (compression) => {
    it.each([false, true])(
      "8-bit RGB, little-endian=%s, strips of 7 rows, pixel for pixel",
      async (little) => {
        const data = rgbPattern(53, 30);
        const { decoded, rendered } = await render(
          [
            {
              width: 53,
              height: 30,
              data,
              photometric: 2,
              samplesPerPixel: 3,
              bitsPerSample: 8,
              compression,
              rowsPerStrip: 7,
            },
          ],
          0,
          {},
          !little,
        );
        expect(decoded.channels).toBe(3);
        expect(decoded.pixels).toEqual(data);
        expect(rendered).toMatchObject({ sourceWidth: 53, sourceHeight: 30, bitsPerSample: 8 });
      },
    );

    it("8-bit gray with horizontal differencing", async () => {
      const data = grayPattern(70, 45);
      const { decoded } = await render([
        {
          width: 70,
          height: 45,
          data,
          photometric: 1,
          bitsPerSample: 8,
          compression,
          predictor: true,
        },
      ]);
      expect(decoded.channels).toBe(1);
      expect(decoded.pixels).toEqual(data);
    });

    it("RGB with horizontal differencing, every sample differenced against its own channel", async () => {
      const data = rgbPattern(31, 17);
      const { decoded } = await render([
        {
          width: 31,
          height: 17,
          data,
          photometric: 2,
          samplesPerPixel: 3,
          bitsPerSample: 8,
          compression,
          predictor: true,
          rowsPerStrip: 5,
        },
      ]);
      expect(decoded.pixels).toEqual(data);
    });

    it.each([0, 1] as const)(
      "bilevel, photometric %i, a width that is not a multiple of 8",
      async (photometric) => {
        const black = bilevelPattern(61, 40);
        const packed = packBits1(black, 61, 40);
        const data = photometric === 0 ? packed : packed.map((byte) => ~byte & 0xff);
        const { decoded, rendered } = await render([
          {
            width: 61,
            height: 40,
            data,
            photometric,
            bitsPerSample: 1,
            compression,
            rowsPerStrip: 9,
          },
        ]);
        expect(decoded.pixels).toEqual(black.map((value) => (value === 1 ? 0 : 255)));
        expect(rendered.bitsPerSample).toBe(1);
      },
    );
  });

  it("names the compression it decoded", async () => {
    const names = { none: "none", packbits: "packbits", lzw: "lzw", deflate: "deflate" } as const;
    for (const compression of COMPRESSIONS) {
      const { rendered } = await render([
        {
          width: 8,
          height: 8,
          data: new Uint8Array(64).fill(7),
          photometric: 1,
          bitsPerSample: 8,
          compression,
        },
      ]);
      expect(rendered.compression).toBe(names[compression]);
    }
  });

  it("decodes LZW across table clears and every code width (a long, varied strip)", async () => {
    const next = seeded(99);
    const width = 300;
    const height = 200;
    // Runs and noise mixed, so the table fills past 4094 entries and clears more than once.
    const data = Uint8Array.from(
      { length: width * height },
      (_, index) => (index % 97 < 40 ? index >> 6 : next()) & 0xff,
    );
    const { decoded } = await render([
      {
        width,
        height,
        data,
        photometric: 1,
        bitsPerSample: 8,
        compression: "lzw",
        predictor: false,
      },
    ]);
    expect(decoded.pixels).toEqual(data);
  });

  it.each([2, 4])("%i-bit gray, both photometrics", async (bits) => {
    const width = 13;
    const height = 5;
    const levels = 1 << bits;
    const samples = Uint8Array.from({ length: width * height }, (_, index) => (index * 7) % levels);
    const rowBytes = Math.ceil((width * bits) / 8);
    const data = new Uint8Array(rowBytes * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const position = x * bits;
        data[y * rowBytes + (position >> 3)] =
          (data[y * rowBytes + (position >> 3)] ?? 0) |
          ((samples[y * width + x] ?? 0) << (8 - bits - (position & 7)));
      }
    }
    for (const photometric of [0, 1]) {
      const { decoded } = await render([{ width, height, data, photometric, bitsPerSample: bits }]);
      const expected = samples.map((value) => {
        const gray = Math.round((value * 255) / (levels - 1));
        return photometric === 0 ? 255 - gray : gray;
      });
      expect(decoded.pixels).toEqual(expected);
    }
  });

  it("expands an 8-bit palette to RGB, and a 4-bit palette to gray when asked", async () => {
    const width = 6;
    const height = 3;
    const map = Array.from({ length: 3 * 16 }, () => 0);
    for (let index = 0; index < 16; index++) {
      map[index] = index * 4096; // red 0..60
      map[16 + index] = (15 - index) * 4096; // green
      map[32 + index] = 65_535; // blue, full
    }
    const indices = Uint8Array.from({ length: width * height }, (_, index) => index % 16);
    const data = new Uint8Array(Math.ceil((width * 4) / 8) * height);
    const rowBytes = Math.ceil((width * 4) / 8);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = y * rowBytes + (x >> 1);
        data[at] = (data[at] ?? 0) | ((indices[y * width + x] ?? 0) << (x & 1 ? 0 : 4));
      }
    }
    const page: TestPage = {
      width,
      height,
      data,
      photometric: 3,
      bitsPerSample: 4,
      tags: [short(320, ...map)],
    };
    const colour = await render([page]);
    expect(colour.decoded.channels).toBe(3);
    const expectedColour = [...indices].flatMap((index) => [
      (index * 4096) >> 8,
      ((15 - index) * 4096) >> 8,
      255,
    ]);
    expect([...colour.decoded.pixels]).toEqual(expectedColour);
    const gray = await render([page], 0, { grayscale: true });
    expect(gray.decoded.channels).toBe(1);
    expect(gray.decoded.pixels).toHaveLength(width * height);
  });

  it("converts RGB to luma when grayscale is asked for", async () => {
    const data = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255);
    const { decoded } = await render(
      [{ width: 4, height: 1, data, photometric: 2, samplesPerPixel: 3, bitsPerSample: 8 }],
      0,
      { grayscale: true },
    );
    expect([...decoded.pixels]).toEqual([77, 150, 28, 255]);
  });

  it.each([false, true])(
    "keeps the high byte of 16-bit samples (bigEndian=%s)",
    async (bigEndian) => {
      const gray16 = (value: number): number[] =>
        bigEndian ? [value >> 8, value & 255] : [value & 255, value >> 8];
      const values = [0, 0x12_34, 0x80_ff, 0xff_ff];
      const data = Uint8Array.from(values.flatMap((value) => gray16(value)));
      const { decoded } = await render(
        [{ width: 4, height: 1, data, photometric: 1, bitsPerSample: 16 }],
        0,
        {},
        bigEndian,
      );
      expect([...decoded.pixels]).toEqual([0x00, 0x12, 0x80, 0xff]);
      const rgb = Uint8Array.from([0xff_00, 0x12_00, 0x34_00].flatMap((value) => gray16(value)));
      const colour = await render(
        [{ width: 1, height: 1, data: rgb, photometric: 2, samplesPerPixel: 3, bitsPerSample: 16 }],
        0,
        {},
        bigEndian,
      );
      expect([...colour.decoded.pixels]).toEqual([0xff, 0x12, 0x34]);
    },
  );

  it("composites alpha onto white: unassociated and associated, RGBA and gray + alpha", async () => {
    // Unassociated: opaque stays, transparent is white, half is the mix.
    const rgba = Uint8Array.of(10, 20, 30, 255, 10, 20, 30, 0, 0, 0, 0, 128);
    const unassociated = await render([
      {
        width: 3,
        height: 1,
        data: rgba,
        photometric: 2,
        samplesPerPixel: 4,
        bitsPerSample: 8,
        tags: [short(338, 2)],
      },
    ]);
    expect([...unassociated.decoded.pixels]).toEqual([10, 20, 30, 255, 255, 255, 127, 127, 127]);
    // Associated (premultiplied): colour + (255 - alpha).
    const associated = await render([
      {
        width: 2,
        height: 1,
        data: Uint8Array.of(10, 20, 30, 255, 0, 0, 0, 0),
        photometric: 2,
        samplesPerPixel: 4,
        bitsPerSample: 8,
        tags: [short(338, 1)],
      },
    ]);
    expect([...associated.decoded.pixels]).toEqual([10, 20, 30, 255, 255, 255]);
    const grayAlpha = await render([
      {
        width: 2,
        height: 1,
        data: Uint8Array.of(40, 255, 40, 0),
        photometric: 1,
        samplesPerPixel: 2,
        bitsPerSample: 8,
        tags: [short(338, 2)],
      },
    ]);
    expect([...grayAlpha.decoded.pixels]).toEqual([40, 255]);
    // An extra sample declared unspecified is ignored, not composited.
    const unspecified = await render([
      {
        width: 1,
        height: 1,
        data: Uint8Array.of(9, 8, 7, 0),
        photometric: 2,
        samplesPerPixel: 4,
        bitsPerSample: 8,
        tags: [short(338, 0)],
      },
    ]);
    expect([...unspecified.decoded.pixels]).toEqual([9, 8, 7]);
  });
});

const flatPage = (value: number, width = 4, height = 3): TestPage => ({
  width,
  height,
  data: new Uint8Array(width * height).fill(value),
  photometric: 1,
  bitsPerSample: 8,
});

describe("renderTiffPage: pages and geometry", () => {
  it("renders the page asked for through the helper", async () => {
    const { decoded } = await render([flatPage(10), flatPage(20, 5, 2)], 1);
    expect(decoded).toMatchObject({ width: 5, height: 2 });
  });

  it("counts pages and renders each by index, in both byte orders", async () => {
    for (const bigEndian of [false, true]) {
      const bytes = await writeTiff([flatPage(10), flatPage(20, 5, 2), flatPage(30)], {
        bigEndian,
      });
      expect(tiffPageCount(bytes)).toBe(3);
      const secondPage = await renderTiffPage(bytes, 1);
      const second = await decodePng(secondPage.png);
      expect(second).toMatchObject({ width: 5, height: 2 });
      expect(new Set(second.pixels)).toEqual(new Set([20]));
      const thirdPage = await renderTiffPage(bytes, 2);
      const third = await decodePng(thirdPage.png);
      expect(new Set(third.pixels)).toEqual(new Set([30]));
    }
  });

  it("refuses a page past the end with a typed error", async () => {
    const bytes = await writeTiff([flatPage(1)]);
    await expect(renderTiffPage(bytes, 1)).rejects.toMatchObject({ code: "page_out_of_range" });
    await expect(renderTiffPage(bytes, -1)).rejects.toMatchObject({ code: "page_out_of_range" });
    await expect(renderTiffPage(bytes, 0.5)).rejects.toMatchObject({ code: "page_out_of_range" });
  });

  it("shrinks a 200 dpi letter page to the longest side asked for, keeping its aspect, never enlarging", async () => {
    const width = 1700;
    const height = 2200;
    const bytes = await writeTiff([
      {
        width,
        height,
        data: new Uint8Array(((width + 7) >> 3) * height),
        photometric: 0,
        bitsPerSample: 1,
        compression: "packbits",
      },
    ]);
    const normal = await renderTiffPage(bytes, 0);
    expect(Math.max(normal.width, normal.height)).toBe(DEFAULT_MAX_EDGE);
    expect(normal).toMatchObject({
      width: 1236,
      height: 1600,
      sourceWidth: 1700,
      sourceHeight: 2200,
    });
    const small = await renderTiffPage(bytes, 0, { maxEdge: 800 });
    expect(small).toMatchObject({ width: 618, height: 800 });
    const large = await renderTiffPage(bytes, 0, { maxEdge: 2048 });
    expect(large).toMatchObject({ width: 1583, height: 2048 });
    // A page smaller than the edge asked for is never enlarged.
    const tiny = await writeTiff([
      {
        width: 100,
        height: 140,
        data: new Uint8Array(13 * 140),
        photometric: 0,
        bitsPerSample: 1,
      },
    ]);
    expect(await renderTiffPage(tiny, 0, { maxEdge: 2048 })).toMatchObject({
      width: 100,
      height: 140,
    });
  });

  it("shrinks a page of text-like bars so every bar survives as a dark stroke", async () => {
    const width = 400;
    const height = 200;
    const black = new Uint8Array(width * height);
    for (let y = 20; y < 180; y += 10) black.fill(1, y * width + 20, y * width + 380); // one-pixel rules
    const bytes = await writeTiff([
      { width, height, data: packBits1(black, width, height), photometric: 0, bitsPerSample: 1 },
    ]);
    const { png } = await renderTiffPage(bytes, 0, { maxEdge: 100 });
    const small = await decodePng(png);
    expect(small).toMatchObject({ width: 100, height: 50 });
    // 4:1 shrink: a one-pixel rule becomes a quarter-dark row (191), where nearest-neighbour keeps or drops it entirely.
    const darkRows = new Set<number>();
    for (let y = 0; y < small.height; y++) {
      if ((small.pixels[y * small.width + 50] ?? 255) < 255) darkRows.add(y);
    }
    expect(darkRows.size).toBe(16);
  });

  it("restores the pixel aspect of a fax-resolution scan (204 x 98 dpi)", async () => {
    const width = 100;
    const height = 40;
    const bytes = await writeTiff([
      {
        width,
        height,
        data: new Uint8Array(13 * height),
        photometric: 0,
        bitsPerSample: 1,
        tags: [rational(282, 204), rational(283, 98), short(296, 2)],
      },
    ]);
    const rendered = await renderTiffPage(bytes, 0, { maxEdge: 2048 });
    expect(rendered).toMatchObject({ width: 100, height: 83, sourceWidth: 100, sourceHeight: 40 });
    // The same page with equal resolutions stays as stored.
    const square = await writeTiff([
      {
        width,
        height,
        data: new Uint8Array(13 * height),
        photometric: 0,
        bitsPerSample: 1,
        tags: [rational(282, 200), rational(283, 200)],
      },
    ]);
    expect(await renderTiffPage(square, 0, { maxEdge: 2048 })).toMatchObject({
      width: 100,
      height: 40,
    });
  });

  it("applies Orientation to a lopsided picture", async () => {
    // 3 x 2, values 1..6 row-major:  1 2 3 / 4 5 6.
    const data = Uint8Array.of(1, 2, 3, 4, 5, 6);
    const expected: Record<number, { width: number; height: number; pixels: number[] }> = {
      1: { width: 3, height: 2, pixels: [1, 2, 3, 4, 5, 6] },
      2: { width: 3, height: 2, pixels: [3, 2, 1, 6, 5, 4] },
      3: { width: 3, height: 2, pixels: [6, 5, 4, 3, 2, 1] },
      4: { width: 3, height: 2, pixels: [4, 5, 6, 1, 2, 3] },
      5: { width: 2, height: 3, pixels: [1, 4, 2, 5, 3, 6] },
      6: { width: 2, height: 3, pixels: [4, 1, 5, 2, 6, 3] },
      7: { width: 2, height: 3, pixels: [6, 3, 5, 2, 4, 1] },
      8: { width: 2, height: 3, pixels: [3, 6, 2, 5, 1, 4] },
    };
    for (const [orientation, want] of Object.entries(expected)) {
      const { decoded } = await render([
        {
          width: 3,
          height: 2,
          data,
          photometric: 1,
          bitsPerSample: 8,
          tags: [short(274, Number(orientation))],
        },
      ]);
      expect(
        { width: decoded.width, height: decoded.height, pixels: [...decoded.pixels] },
        `orientation ${orientation}`,
      ).toEqual(want);
    }
  });

  it("refuses an out-of-range maxEdge", async () => {
    const bytes = await writeTiff([flatPage(1)]);
    for (const maxEdge of [0, 8, 9000, 1.5, NaN]) {
      await expect(renderTiffPage(bytes, 0, { maxEdge })).rejects.toMatchObject({
        code: "bad_option",
      });
    }
  });

  it("ignores tags it does not know", async () => {
    const bytes = await writeTiff([
      {
        width: 4,
        height: 2,
        data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
        photometric: 1,
        bitsPerSample: 8,
        tags: [long(40_000, 1)],
      },
    ]);
    const rendered = await renderTiffPage(bytes, 0);
    const decoded = await decodePng(rendered.png);
    expect([...decoded.pixels]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});
