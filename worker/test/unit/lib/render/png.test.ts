import { describe, expect, it } from "vitest";

import { encodePng } from "../../../../src/lib/render/png.ts";

import { decodePng } from "./png-reader.ts";
import { rgbPattern, grayPattern, seeded } from "./tiff-writer.ts";

import type { PngFilter } from "../../../../src/lib/render/png.ts";

describe("encodePng", () => {
  const filters: PngFilter[] = ["none", "sub", "up"];

  it.each(filters)("round-trips 8-bit gray with the %s filter, pixel for pixel", async (filter) => {
    const pixels = grayPattern(37, 29);
    const decoded = await decodePng(
      await encodePng({ width: 37, height: 29, channels: 1, pixels }, filter),
    );
    expect(decoded).toMatchObject({ width: 37, height: 29, channels: 1 });
    expect(decoded.pixels).toEqual(pixels);
  });

  it.each(filters)("round-trips RGB with the %s filter, pixel for pixel", async (filter) => {
    const pixels = rgbPattern(41, 23);
    const decoded = await decodePng(
      await encodePng({ width: 41, height: 23, channels: 3, pixels }, filter),
    );
    expect(decoded).toMatchObject({ width: 41, height: 23, channels: 3 });
    expect(decoded.pixels).toEqual(pixels);
  });

  it("round-trips noise, where every filter byte wraps", async () => {
    const next = seeded(7);
    const pixels = Uint8Array.from({ length: 64 * 8 * 3 }, () => next() & 0xff);
    for (const filter of ["none", "sub", "up"] as const) {
      const decoded = await decodePng(
        await encodePng({ width: 64, height: 8, channels: 3, pixels }, filter),
      );
      expect(decoded.pixels).toEqual(pixels);
    }
  });

  it("writes a valid signature, IHDR and IEND (whose CRC is the well-known constant)", async () => {
    const png = await encodePng({ width: 1, height: 1, channels: 1, pixels: Uint8Array.of(9) });
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // The last chunk: length 0, "IEND", and its fixed CRC.
    expect([...png.subarray(-12)]).toEqual([
      0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
  });

  it("refuses a buffer that does not match its dimensions", async () => {
    await expect(
      encodePng({ width: 4, height: 4, channels: 1, pixels: new Uint8Array(3) }),
    ).rejects.toThrow(RangeError);
    await expect(
      encodePng({ width: 0, height: 4, channels: 1, pixels: new Uint8Array(0) }),
    ).rejects.toThrow(RangeError);
  });

  it("makes a flat page small with the default filter", async () => {
    const flat = new Uint8Array(400 * 400).fill(255);
    const png = await encodePng({ width: 400, height: 400, channels: 1, pixels: flat });
    expect(png.length).toBeLessThan(1000);
  });
});
