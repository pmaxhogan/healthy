import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { isRenderError, renderTiffPage, tiffPageCount } from "../../../../src/lib/render/index.ts";
import {
  MAX_DECODED_BYTES,
  MAX_PIXELS,
  MAX_SIDE,
  MAX_STRIP_BYTES,
} from "../../../../src/lib/render/tiff/page.ts";

import {
  grayPattern,
  long,
  patchTag,
  seeded,
  short,
  writeTiff,
  zlibEncode,
} from "./tiff-writer.ts";

import type { TestPage } from "./tiff-writer.ts";

const here = path.dirname(new URL(import.meta.url).pathname);
const fixture = (id: string): Uint8Array =>
  new Uint8Array(readFileSync(path.join(here, "../../../fixtures/render", `${id}.tif`)));

const gray = (width: number, height: number, extra: Partial<TestPage> = {}): TestPage => ({
  width,
  height,
  data: grayPattern(width, height),
  photometric: 1,
  bitsPerSample: 8,
  ...extra,
});

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (isRenderError(error)) return error.code;
    throw error;
  }
  return "no error";
}

describe("TIFF structure", () => {
  it("refuses bytes that are not a TIFF", async () => {
    for (const bytes of [
      new Uint8Array(0),
      Uint8Array.of(1, 2, 3),
      new Uint8Array(64),
      Uint8Array.from("%PDF-1.4 hello", (c) => c.codePointAt(0) ?? 0),
    ]) {
      expect(await codeOf(renderTiffPage(bytes, 0))).toBe("unsupported_format");
      expect(() => tiffPageCount(bytes)).toThrow(/not a TIFF/);
    }
  });

  it("names BigTIFF as unsupported, not as garbage", async () => {
    const big = Uint8Array.of(0x49, 0x49, 0x2b, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    expect(await codeOf(renderTiffPage(big, 0))).toBe("unsupported_feature");
  });

  it("counts zero pages in a header with no IFD, and refuses to render one", async () => {
    const empty = Uint8Array.of(0x49, 0x49, 42, 0, 0, 0, 0, 0);
    expect(tiffPageCount(empty)).toBe(0);
    expect(await codeOf(renderTiffPage(empty, 0))).toBe("page_out_of_range");
  });

  it("refuses an IFD chain that loops, however short", async () => {
    const bytes = await writeTiff([gray(4, 4), gray(4, 4)]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const first = view.getUint32(4, true);
    // Point the first IFD's "next" back at itself.
    view.setUint32(first + 2 + view.getUint16(first, true) * 12, first, true);
    expect(() => tiffPageCount(bytes)).toThrow(/loops/);
    expect(await codeOf(renderTiffPage(bytes, 0))).toBe("corrupt");
    // The same loop through the second page.
    const two = await writeTiff([gray(4, 4), gray(4, 4)]);
    const v2 = new DataView(two.buffer, two.byteOffset, two.byteLength);
    const second = v2.getUint32(
      v2.getUint32(4, true) + 2 + v2.getUint16(v2.getUint32(4, true), true) * 12,
      true,
    );
    v2.setUint32(second + 2 + v2.getUint16(second, true) * 12, v2.getUint32(4, true), true);
    expect(await codeOf(renderTiffPage(two, 1))).toBe("corrupt");
  });

  it("refuses a first IFD outside the file, and an IFD that runs past the end", async () => {
    const bytes = await writeTiff([gray(4, 4)]);
    const outside = Uint8Array.from(bytes);
    new DataView(outside.buffer).setUint32(4, outside.length + 100, true);
    expect(await codeOf(renderTiffPage(outside, 0))).toBe("corrupt");
    const view = new DataView(bytes.buffer);
    const cut = bytes.subarray(0, view.getUint32(4, true) + 20);
    expect(await codeOf(renderTiffPage(cut, 0))).toBe("corrupt");
  });

  it("refuses a file cut off inside the pixel data, for every compression", async () => {
    for (const compression of ["none", "packbits", "lzw", "deflate"] as const) {
      const bytes = await writeTiff([gray(60, 60, { compression })]);
      // Strip data sits right after the 8-byte header, so cutting the file there loses the IFD too;
      // instead shrink the declared byte count to a half and keep the file whole.
      const view = new DataView(bytes.buffer);
      const ifd = view.getUint32(4, true);
      for (let index = 0; index < view.getUint16(ifd, true); index++) {
        const base = ifd + 2 + index * 12;
        if (view.getUint16(base, true) === 279)
          view.setUint32(base + 8, Math.max(1, view.getUint32(base + 8, true) >> 1), true);
      }
      expect(await codeOf(renderTiffPage(bytes, 0)), compression).toBe("corrupt");
    }
  });

  it("refuses a strip that points outside the file", async () => {
    const bytes = await writeTiff([gray(8, 8)]);
    patchTag(bytes, 273, bytes.length + 10);
    expect(await codeOf(renderTiffPage(bytes, 0))).toBe("corrupt");
  });
});

/** An 8 x 8 RGB page whose declared size and strip are patched to `width` x `height` in one strip. */
async function declared(
  width: number,
  height: number,
  compression: "none" | "packbits",
  tags: TestPage["tags"] = [],
) {
  const bytes = await writeTiff([
    {
      width: 8,
      height: 8,
      data: new Uint8Array(192),
      photometric: 2,
      samplesPerPixel: 3,
      bitsPerSample: 8,
      compression,
      tags,
    },
  ]);
  patchTag(bytes, 256, width);
  patchTag(bytes, 257, height);
  patchTag(bytes, 278, height);
  return bytes;
}

describe("TIFF size bounds (refused before anything is allocated)", () => {
  it.each([
    ["a width past the side limit", MAX_SIDE + 1, 10],
    ["both sides absurd", 0xff_ff_ff_ff, 0xff_ff_ff_ff],
    ["more pixels than the page limit", 10_001, 10_000],
  ])("refuses %s", async (_name, width, height) => {
    const bytes = await writeTiff([gray(8, 8)]);
    patchTag(bytes, 256, width);
    patchTag(bytes, 257, height);
    const started = performance.now();
    expect(await codeOf(renderTiffPage(bytes, 0))).toBe("too_large");
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("refuses a compressed single strip that would decode to more than 25 MiB", async () => {
    // 3300 x 3300 RGB in one strip is 32 MB; 5000 x 5000 is 75 MB.
    expect(3300 * 3300 * 3).toBeGreaterThan(MAX_STRIP_BYTES);
    for (const side of [3300, 5000]) {
      const started = performance.now();
      const bytes = await declared(side, side, "packbits");
      expect(await codeOf(renderTiffPage(bytes, 0))).toBe("too_large");
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it("does not apply the strip bound to an uncompressed strip, which is read in place", async () => {
    // 4000 x 4000 RGB is 48 MB of file in real life; here the bytes are missing, so it fails on that,
    // not on the strip bound.
    const bytes = await declared(4000, 4000, "none");
    expect(await codeOf(renderTiffPage(bytes, 0))).not.toBe("too_large");
  });

  it("does count an uncompressed strip whose bits must be reversed (FillOrder 2): that is copied", async () => {
    const bytes = await declared(4000, 4000, "none", [short(266, 2)]);

    expect(await codeOf(renderTiffPage(bytes, 0))).toBe("too_large");
  });

  it("refuses a page that would decode to more than 256 MiB in all, whatever its strips", async () => {
    // 10000 x 10000 RGB is 300 MB (under the 100 M pixel bound, in strips that each pass).
    expect(10_000 * 10_000 * 3).toBeGreaterThan(MAX_DECODED_BYTES);
    const bytes = await declared(10_000, 10_000, "none");
    patchTag(bytes, 278, 100);
    const started = performance.now();
    expect(await codeOf(renderTiffPage(bytes, 0))).toBe("too_large");
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("accepts a page exactly at the pixel bound when the strip is bilevel and small", async () => {
    // 10000 x 10000 bilevel is 12.5 MB: inside the bounds, so it fails later, on its missing strip bytes.
    const bytes = await writeTiff([gray(8, 8)]);
    expect(10_000 * 10_000).toBe(MAX_PIXELS);
    patchTag(bytes, 256, 10_000);
    patchTag(bytes, 257, 10_000);
    expect(await codeOf(renderTiffPage(bytes, 0))).not.toBe("too_large");
  });

  it("refuses a page whose strip table is far smaller than its height", async () => {
    const bytes = await writeTiff([gray(8, 8)]);
    patchTag(bytes, 257, 60_000);
    patchTag(bytes, 278, 1);
    expect(await codeOf(renderTiffPage(bytes, 0))).toBe("corrupt");
  });
});

describe("decompression bombs", () => {
  it("stops a deflate strip that inflates far past the declared page", async () => {
    const bomb = await zlibEncode(new Uint8Array(20_000_000));
    expect(bomb.length).toBeLessThan(40_000);
    // A deflate page of 8 x 8 whose one strip is replaced by the bomb, appended to the file.
    const base = await writeTiff([
      { ...gray(8, 8), data: new Uint8Array(64), compression: "deflate" },
    ]);
    const patched = new Uint8Array(base.length + bomb.length);
    patched.set(base);
    patched.set(bomb, base.length);
    patchTag(patched, 273, base.length);
    patchTag(patched, 279, bomb.length);
    expect(await codeOf(renderTiffPage(patched, 0))).toBe("corrupt");
  });

  it("refuses LZW and PackBits that decode to more or less than the page holds", async () => {
    for (const compression of ["lzw", "packbits"] as const) {
      const big = await writeTiff([gray(40, 40, { compression, data: new Uint8Array(1600) })]);
      // Same strip bytes, but the page now claims 8 x 8 = 64 bytes: the stream decodes to 1600.
      patchTag(big, 256, 8);
      patchTag(big, 257, 8);
      expect(await codeOf(renderTiffPage(big, 0)), compression).toBe("corrupt");
      const small = await writeTiff([gray(8, 8, { compression, data: new Uint8Array(64) })]);
      patchTag(small, 256, 40);
      patchTag(small, 257, 40);
      expect(await codeOf(renderTiffPage(small, 0)), compression).toBe("corrupt");
    }
  });

  it("refuses old-style LZW with a typed error", async () => {
    const bytes = await writeTiff([gray(8, 8, { compression: "lzw" })]);
    // The writer lays the one strip right after the 8-byte header; old-style LZW starts 00 01.
    bytes[8] = 0x00;
    bytes[9] = 0x01;
    expect(await codeOf(renderTiffPage(bytes, 0))).toBe("unsupported_compression");
  });
});

describe("TIFF features it names instead of misreading", () => {
  const cases: [string, TestPage, string][] = [
    ["tiles", gray(8, 8, { tags: [long(322, 8), long(323, 8)] }), "unsupported_feature"],
    ["CMYK", gray(8, 8, { photometric: 5 }), "unsupported_feature"],
    ["YCbCr", gray(8, 8, { photometric: 6 }), "unsupported_feature"],
    ["JPEG-in-TIFF", gray(8, 8, { tags: [short(259, 7)] }), "unsupported_compression"],
    ["JBIG", gray(8, 8, { tags: [short(259, 9)] }), "unsupported_compression"],
    ["floating-point samples", gray(8, 8, { tags: [short(339, 3)] }), "unsupported_feature"],
    ["a predictor it does not know", gray(8, 8, { tags: [short(317, 3)] }), "unsupported_feature"],
    [
      "planar RGB",
      {
        width: 8,
        height: 8,
        data: new Uint8Array(192),
        photometric: 2,
        samplesPerPixel: 3,
        bitsPerSample: 8,
        tags: [short(284, 2)],
      },
      "unsupported_feature",
    ],
    [
      "a palette with no ColorMap",
      { width: 8, height: 8, data: new Uint8Array(64), photometric: 3, bitsPerSample: 8 },
      "corrupt",
    ],
  ];
  it.each(cases)("%s", async (_name, page, code) => {
    const bytes = await writeTiff([page]);
    // The tag a writer test adds can collide with one writeTiff already wrote; the later one wins in the reader.
    expect(await codeOf(renderTiffPage(bytes, 0))).toBe(code);
  });
});

/** "image" for a rendered page, else the typed error's code; a raw exception is reported as such. */
async function outcomeOf(bytes: Uint8Array): Promise<string> {
  try {
    const rendered = await renderTiffPage(bytes, 0);
    // Whatever it returns must be a whole image.
    return rendered.width * rendered.height > 0 && rendered.png.length > 8
      ? "image"
      : "empty image";
  } catch (error) {
    return isRenderError(error) ? error.code : `raw exception: ${String(error)}`;
  }
}

describe("damaged input never escapes as a raw exception", () => {
  const allowed = [
    "image",
    "corrupt",
    "unsupported_format",
    "unsupported_feature",
    "unsupported_compression",
    "too_large",
    "page_out_of_range",
  ];
  it.each([
    "runs-g4",
    "pattern-g3-2d",
    "rgb-lzw-predictor",
    "rgb-zip",
    "rgb-packbits",
    "noise-g3-1d",
  ])("%s, with bytes flipped, truncated and extended", async (id) => {
    const original = fixture(id);
    const next = seeded(id.length * 7919);
    const outcomes = new Set<string>();
    for (let round = 0; round < 150; round++) {
      const copy = Uint8Array.from(original);
      const flips = 1 + (next() % 6);
      for (let flip = 0; flip < flips; flip++) copy[next() % copy.length] = next() & 0xff;
      const bytes = round % 5 === 0 ? copy.subarray(0, next() % copy.length) : copy;
      outcomes.add(await outcomeOf(bytes));
    }
    for (const outcome of outcomes) expect(allowed).toContain(outcome);
  });
});
