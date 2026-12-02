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

import { startDeflate } from "./zlib.ts";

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

/**
One scanline, filtered, into `out` (after its filter byte at `out[at - 1]`).
`previous` is the scanline above, or null on the first row.
*/
function filterLine(
  line: Uint8Array,
  previous: Uint8Array | null,
  filter: PngFilter,
  channels: number,
  out: Uint8Array,
  at: number,
): void {
  const stride = line.length;
  out[at - 1] = FILTER_BYTE[filter];
  if (filter === "none") {
    out.set(line, at);
    return;
  }
  // `up` subtracts the byte above (nothing on the first row), `sub` the byte one pixel left.
  for (let x = 0; x < stride; x++) {
    let other = 0;
    if (filter === "up") other = previous === null ? 0 : (previous[x] ?? 0);
    else if (x >= channels) other = line[x - channels] ?? 0;
    out[at + x] = ((line[x] ?? 0) - other) & 0xff;
  }
}

/** The crc32 of `bytes`, continued from `crc` (start with 0xffffffff, finish with `finishCrc`). */
function crcUpdate(crc: number, bytes: Uint8Array): number {
  let c = crc;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return c;
}

function finishCrc(crc: number): number {
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

/** A small chunk, whole. */
function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let index = 0; index < 4; index++) out[4 + index] = type.codePointAt(index) ?? 0;
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out, 4, 8 + body.length));
  return out;
}

/** Bytes of filtered scanlines handed to the compressor at a time. */
const BAND_BYTES = 256 * 1024;

/**
Encode an image of 8-bit gray or RGB scanlines as a PNG, one band of rows at a time.

`row(y, into)` writes scanline `y` (`width * channels` bytes) into `into`. Nothing
holds the whole image here: a band of filtered rows goes to the compressor and is
dropped, so beyond the caller's own pixels the memory is the compressed output,
twice at the very end (the compressor's chunks, then the finished file).
*/
export async function encodePngRows(
  width: number,
  height: number,
  channels: 1 | 3,
  row: (y: number, into: Uint8Array) => void,
  filter: PngFilter = "sub",
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new RangeError("a PNG needs a positive integer width and height");
  }
  const stride = width * channels;
  let line: Uint8Array = new Uint8Array(stride);
  let previous: Uint8Array | null = null;
  const deflater = startDeflate();
  const rowsPerBand = Math.max(1, Math.floor(BAND_BYTES / (stride + 1)));
  for (let top = 0; top < height; top += rowsPerBand) {
    const rows = Math.min(rowsPerBand, height - top);
    // A fresh buffer per band: the compressor may still be reading the last one.
    const band = new Uint8Array(rows * (stride + 1));
    for (let r = 0; r < rows; r++) {
      row(top + r, line);
      filterLine(line, previous, filter, channels, band, r * (stride + 1) + 1);
      // The line just filtered is the next one's `previous`; the older one is free to overwrite.
      const free: Uint8Array = previous ?? new Uint8Array(stride);
      previous = line;
      line = free;
    }
    await deflater.write(band);
  }
  const { chunks, length } = await deflater.finish();

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bit depth
  header[9] = channels === 1 ? 0 : 2; // colour type: grayscale, truecolour
  // compression, filter method and interlace stay 0
  const ihdr = chunk("IHDR", header);
  const iend = chunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(SIGNATURE.length + ihdr.length + 12 + length + iend.length);
  let at = 0;
  out.set(SIGNATURE, at);
  at += SIGNATURE.length;
  out.set(ihdr, at);
  at += ihdr.length;
  // The IDAT chunk, its data placed straight from the compressor's chunks.
  const idat = at;
  new DataView(out.buffer).setUint32(at, length);
  for (let index = 0; index < 4; index++) out[at + 4 + index] = "IDAT".codePointAt(index) ?? 0;
  at += 8;
  for (const piece of chunks) {
    out.set(piece, at);
    at += piece.length;
  }
  const crc = finishCrc(crcUpdate(0xff_ff_ff_ff, out.subarray(idat + 4, at)));
  new DataView(out.buffer).setUint32(at, crc);
  at += 4;
  out.set(iend, at);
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
  const stride = width * channels;
  return encodePngRows(
    width,
    height,
    channels,
    (y, into) => {
      into.set(pixels.subarray(y * stride, (y + 1) * stride));
    },
    filter,
  );
}
