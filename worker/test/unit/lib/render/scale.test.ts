import { describe, expect, it } from "vitest";

import { AreaScaler } from "../../../../src/lib/render/scale.ts";

import { seeded } from "./tiff-writer.ts";

function scale(
  pixels: Uint8Array,
  [srcWidth, srcHeight]: [number, number],
  [width, height]: [number, number],
  channels: number,
): Uint8Array {
  const scaler = new AreaScaler(srcWidth, srcHeight, width, height, channels);
  const stride = srcWidth * channels;
  for (let y = 0; y < srcHeight; y++) scaler.push(pixels.subarray(y * stride, (y + 1) * stride));
  return scaler.finish().pixels;
}

/** The exact coverage-weighted mean, computed the slow way, pixel by pixel. */
function reference(
  pixels: Uint8Array,
  [srcWidth, srcHeight]: [number, number],
  [width, height]: [number, number],
  channels: number,
): number[] {
  const out: number[] = [];
  for (let dy = 0; dy < height; dy++) {
    for (let dx = 0; dx < width; dx++) {
      for (let c = 0; c < channels; c++) {
        const x0 = (dx * srcWidth) / width;
        const x1 = ((dx + 1) * srcWidth) / width;
        const y0 = (dy * srcHeight) / height;
        const y1 = ((dy + 1) * srcHeight) / height;
        let total = 0;
        for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++) {
          for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
            const weight =
              (Math.min(x1, sx + 1) - Math.max(x0, sx)) * (Math.min(y1, sy + 1) - Math.max(y0, sy));
            total += weight * (pixels[(sy * srcWidth + sx) * channels + c] ?? 0);
          }
        }
        out.push(Math.round(total / ((x1 - x0) * (y1 - y0))));
      }
    }
  }
  return out;
}

describe("AreaScaler", () => {
  it("copies an image the size it already is", () => {
    const next = seeded(3);
    const pixels = Uint8Array.from({ length: 9 * 7 * 3 }, () => next() & 0xff);
    expect(scale(pixels, [9, 7], [9, 7], 3)).toEqual(pixels);
  });

  it("averages a 2 x 2 block exactly when halving", () => {
    const pixels = Uint8Array.of(0, 100, 10, 20, 200, 0, 30, 40, 5, 5, 7, 7, 5, 5, 9, 9);
    expect([...scale(pixels, [4, 4], [2, 2], 1)]).toEqual([75, 25, 5, 8]);
  });

  it("keeps a thin dark stroke visible where nearest-neighbour would drop it", () => {
    // A 1-pixel black line on white, shrunk 3x: the stroke becomes a 2/3-white row, not lost.
    const width = 9;
    const pixels = new Uint8Array(width * 9).fill(255);
    pixels.fill(0, 4 * width, 5 * width);
    const out = scale(pixels, [9, 9], [3, 3], 1);
    expect([...out.subarray(3, 6)]).toEqual([170, 170, 170]);
  });

  it.each([
    [
      [100, 80],
      [37, 29],
    ],
    [
      [61, 17],
      [60, 16],
    ],
    [
      [10, 10],
      [7, 13],
    ],
    [
      [5, 3],
      [5, 8],
    ],
    [
      [200, 3],
      [3, 200],
    ],
  ] as const)("matches the exact area average, %j to %j, on gray and RGB noise", (from, to) => {
    for (const channels of [1, 3]) {
      const next = seeded(from[0] * 31 + to[0]);
      const pixels = Uint8Array.from({ length: from[0] * from[1] * channels }, () => next() & 0xff);
      const got = scale(pixels, [from[0], from[1]], [to[0], to[1]], channels);
      const want = reference(pixels, [from[0], from[1]], [to[0], to[1]], channels);
      expect(got).toHaveLength(want.length);
      for (const [index, value] of want.entries()) {
        expect(Math.abs((got[index] ?? 0) - value), `index ${String(index)}`).toBeLessThanOrEqual(
          1,
        );
      }
    }
  });

  it("leaves a constant image constant at awkward ratios", () => {
    for (const [w, h, dw, dh] of [
      [1700, 2200, 1241, 1600],
      [1728, 1145, 1160, 1600],
      [3, 3, 2, 2],
    ] as const) {
      const out = scale(new Uint8Array(w * h).fill(201), [w, h], [dw, dh], 1);
      expect(new Set(out)).toEqual(new Set([201]));
    }
  });

  it("refuses too many or too few rows", () => {
    const scaler = new AreaScaler(2, 2, 1, 1, 1);
    scaler.push(Uint8Array.of(1, 2));
    expect(() => scaler.finish()).toThrow(RangeError);
    scaler.push(Uint8Array.of(1, 2));
    expect(() => {
      scaler.push(Uint8Array.of(1, 2));
    }).toThrow(RangeError);
  });
});
