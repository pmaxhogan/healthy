/**
A PNG encoder for 8-bit gray and RGB pixels: signature, IHDR, one IDAT, IEND.

Written here rather than bought because it is forty lines and the Worker has no
canvas. The filter is chosen once for the whole image, not per row: an adaptive
filter tries all five on every scanline, which is the CPU a tool running under a Worker's budget cannot
spend. Measured on real scans (a 1237 x 1600 colour photo-scan, a 1236 x 1600
bilevel page and a second colour page) `sub` (each byte minus the pixel to its
left) was the smallest in total (1950 KiB against 1958 for `up` and 2062 for
`none`) and cheaper than `up`, so it is the default. Scanner noise leaves little
for any filter to find; the other two stay so the choice can be re-measured.
*/

import { deflateZlib } from "./zlib.ts";

export type PngFilter = "none" | "sub" | "up";

export interface PngInput {
  width: number;
  height: number;
  /** 1 = 8-bit gray, 3 = 8-bit RGB. */
  channels: 1 | 3;
  /** `width * channels * height` bytes, row-major, no filter bytes. */
  pixels: Uint8Array;
}

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xff_ff_ff_ff;
  for (let index = start; index < end; index++) {
    c = (CRC_TABLE[(c ^ (bytes[index] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xff_ff_ff_ff) >>> 0;
}

const FILTER_BYTE: Record<PngFilter, number> = { none: 0, sub: 1, up: 2 };

/** One scanline, filtered, into `raw` at `dst` (after its filter byte). */
function filterRow(
  input: PngInput,
  filter: PngFilter,
  y: number,
  raw: Uint8Array,
  dst: number,
): void {
  const { width, channels, pixels } = input;
  const stride = width * channels;
  const src = y * stride;
  if (filter === "none") {
    raw.set(pixels.subarray(src, src + stride), dst);
    return;
  }
  // `up` subtracts the byte above (nothing on the first row), `sub` the byte one pixel left.
  const back = filter === "up" ? stride : channels;
  for (let x = 0; x < stride; x++) {
    const reference = filter === "up" ? y > 0 : x >= channels;
    const other = reference ? (pixels[src + x - back] ?? 0) : 0;
    raw[dst + x] = ((pixels[src + x] ?? 0) - other) & 0xff;
  }
}

/** Scanlines with their leading filter byte, ready for zlib. */
function filtered(input: PngInput, filter: PngFilter): Uint8Array {
  const { width, height, channels } = input;
  const stride = width * channels;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = FILTER_BYTE[filter];
    filterRow(input, filter, y, raw, y * (stride + 1) + 1);
  }
  return raw;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let index = 0; index < 4; index++) out[4 + index] = type.codePointAt(index) ?? 0;
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out, 4, 8 + body.length));
  return out;
}

/** Encode 8-bit gray or RGB pixels as a PNG. */
export async function encodePng(input: PngInput, filter: PngFilter = "sub"): Promise<Uint8Array> {
  const { width, height, channels, pixels } = input;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new RangeError("a PNG needs a positive integer width and height");
  }
  if (pixels.length !== width * height * channels) {
    throw new RangeError("pixel buffer does not match width * height * channels");
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bit depth
  header[9] = channels === 1 ? 0 : 2; // colour type: grayscale, truecolour
  // compression, filter method and interlace stay 0
  const data = await deflateZlib(filtered(input, filter));
  const parts = [
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", data),
    chunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
