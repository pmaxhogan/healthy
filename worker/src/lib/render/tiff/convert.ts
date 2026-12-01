/**
Stored rows to 8-bit pixels: gray (one channel) or RGB (three).

Every layout this decoder reads funnels through here, so the scaler and the PNG
encoder only ever see two shapes. Bilevel, 2- and 4-bit gray and 8/16-bit gray
become one channel; palette and RGB become three (or one with `grayscale`);
16-bit samples keep their high byte; an alpha channel is composited onto white
(a scan with transparency is meant to be read on paper).
*/

import type { PageInfo } from "./page.ts";

export interface RowConverter {
  channels: 1 | 3;
  /** Convert the stored row starting at `src[base]` into `width * channels` bytes of `out`. */
  convert(src: Uint8Array, base: number, out: Uint8Array): void;
}

/** Luma, in integer arithmetic (77 + 151 + 28 = 256). */
function luma(red: number, green: number, blue: number): number {
  return (red * 77 + green * 151 + blue * 28 + 128) >> 8;
}

/** Sub-byte samples (1, 2 or 4 bits): bilevel, low-depth gray and palette indices. */
function packedConverter(info: PageInfo, grayscale: boolean): RowConverter {
  const { width, bitsPerSample: bits, photometric } = info;
  const levels = 1 << bits;
  const mask = levels - 1;
  if (photometric === 3) {
    const map = info.colorMap;
    const colour = (index: number): [number, number, number] => [
      (map[index] ?? 0) >> 8,
      (map[levels + index] ?? 0) >> 8,
      (map[2 * levels + index] ?? 0) >> 8,
    ];
    const table = Array.from({ length: levels }, (_, index) => colour(index));
    const channels = grayscale ? 1 : 3;
    return {
      channels,
      convert(src, base, out) {
        for (let x = 0; x < width; x++) {
          const position = x * bits;
          const value = ((src[base + (position >> 3)] ?? 0) >> (8 - bits - (position & 7))) & mask;
          const [red, green, blue] = table[value] ?? [0, 0, 0];
          if (grayscale) {
            out[x] = luma(red, green, blue);
          } else {
            out[x * 3] = red;
            out[x * 3 + 1] = green;
            out[x * 3 + 2] = blue;
          }
        }
      },
    };
  }
  // 0 = WhiteIsZero (zero is white), 1 = BlackIsZero.
  const table = Uint8Array.from({ length: levels }, (_, value) => {
    const gray = Math.round((value * 255) / mask);
    return photometric === 0 ? 255 - gray : gray;
  });
  return {
    channels: 1,
    convert(src, base, out) {
      for (let x = 0; x < width; x++) {
        const position = x * bits;
        const value = ((src[base + (position >> 3)] ?? 0) >> (8 - bits - (position & 7))) & mask;
        out[x] = table[value] ?? 0;
      }
    },
  };
}

/** One byte of a stored row. */
function sample(src: Uint8Array, at: number): number {
  return src[at] ?? 0;
}

/** 8- and 16-bit samples, any number per pixel: gray, gray + alpha, RGB, RGB + alpha. */
function byteConverter(info: PageInfo, grayscale: boolean): RowConverter {
  const { width, samplesPerPixel: samples, photometric } = info;
  const bytes = info.bitsPerSample / 8;
  const stride = samples * bytes;
  // The most significant byte of a sample, whichever way the file stores it.
  const high = bytes === 2 && info.littleEndian ? 1 : 0;
  const colour = photometric === 2;
  const colourSamples = colour ? 3 : 1;
  const hasAlpha = (info.extraSample === 1 || info.extraSample === 2) && samples > colourSamples;
  const premultiplied = info.extraSample === 1;
  const invert = photometric === 0;
  const channels = colour && !grayscale ? 3 : 1;

  const onWhite = (value: number, alpha: number): number => {
    if (!hasAlpha || alpha === 255) return value;
    return premultiplied
      ? Math.min(255, value + 255 - alpha)
      : Math.floor((value * alpha + 255 * (255 - alpha) + 127) / 255);
  };
  return {
    channels,
    convert(src, base, out) {
      for (let x = 0; x < width; x++) {
        const at = base + x * stride + high;
        const alpha = hasAlpha ? sample(src, at + colourSamples * bytes) : 255;
        if (colour) {
          const red = onWhite(sample(src, at), alpha);
          const green = onWhite(sample(src, at + bytes), alpha);
          const blue = onWhite(sample(src, at + 2 * bytes), alpha);
          if (grayscale) {
            out[x] = luma(red, green, blue);
          } else {
            out[x * 3] = red;
            out[x * 3 + 1] = green;
            out[x * 3 + 2] = blue;
          }
        } else {
          const gray = sample(src, at);
          out[x] = onWhite(invert ? 255 - gray : gray, alpha);
        }
      }
    },
  };
}

export function rowConverter(info: PageInfo, grayscale: boolean): RowConverter {
  return info.bitsPerSample < 8 || info.photometric === 3
    ? packedConverter(info, grayscale)
    : byteConverter(info, grayscale);
}
