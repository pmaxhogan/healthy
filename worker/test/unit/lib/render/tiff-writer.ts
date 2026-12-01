/**
A test-side TIFF writer, and the patterns the tests draw with it.

Synthetic by construction: every page here is a gradient, a checkerboard, a few
bars or seeded noise, never the content of a real document. The writer is
deliberately independent of the decoder under test (it shares no code with it),
and runs in plain Node (the unit suite) and in workerd (the integration suite),
so it uses `CompressionStream` and typed arrays only.
*/

export type TestCompression = "none" | "packbits" | "lzw" | "deflate";

export interface ExtraTag {
  tag: number;
  /** 3 = SHORT, 4 = LONG, 5 = RATIONAL (values come as numerator, denominator pairs). */
  type: 3 | 4 | 5;
  values: number[];
}

export interface TestPage {
  width: number;
  height: number;
  /** Stored sample bytes, rows packed to whole bytes, in the order the file lays them out. */
  data: Uint8Array;
  samplesPerPixel?: number;
  bitsPerSample?: number;
  /** 0 WhiteIsZero, 1 BlackIsZero, 2 RGB, 3 palette. */
  photometric: number;
  compression?: TestCompression;
  /** Horizontal differencing (Predictor 2); the writer differences `data` itself. */
  predictor?: boolean;
  rowsPerStrip?: number;
  tags?: ExtraTag[];
}

export interface WriteOptions {
  bigEndian?: boolean;
}

const COMPRESSION_CODE: Record<TestCompression, number> = {
  none: 1,
  lzw: 5,
  deflate: 8,
  packbits: 32_773,
};

/** How many times `data[index]` repeats from `index`, up to `limit`. */
function repeatsAt(data: Uint8Array, index: number, limit: number): number {
  let run = 1;
  while (index + run < data.length && data[index + run] === data[index] && run < limit) run++;
  return run;
}

/** PackBits: repeats of three or more as a repeat run, the rest as literals. */
function packBitsEncode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let index = 0;
  while (index < data.length) {
    const run = repeatsAt(data, index, 128);
    if (run >= 3) {
      out.push(257 - run, data[index] ?? 0);
      index += run;
      continue;
    }
    const start = index;
    index += run;
    while (index < data.length && index - start < 128 && repeatsAt(data, index, 3) < 3) index++;
    out.push(index - start - 1, ...data.subarray(start, index));
  }
  return Uint8Array.from(out);
}

/** MSB-first code writer with TIFF's early-change width rule. */
class CodeWriter {
  private accumulator = 0;
  private bits = 0;
  private width = 9;
  readonly bytes: number[] = [];

  put(code: number): void {
    this.accumulator = (this.accumulator << this.width) | code;
    this.bits += this.width;
    while (this.bits >= 8) {
      this.bytes.push((this.accumulator >>> (this.bits - 8)) & 0xff);
      this.bits -= 8;
    }
    this.accumulator &= (1 << this.bits) - 1;
  }

  /** Widen for the codes after the table reached `next` entries. */
  widen(next: number): void {
    if (next > 511 && this.width === 9) this.width = 10;
    else if (next > 1023 && this.width === 10) this.width = 11;
    else if (next > 2047 && this.width === 11) this.width = 12;
  }

  resetWidth(): void {
    this.width = 9;
  }

  finish(): Uint8Array {
    if (this.bits > 0) this.bytes.push((this.accumulator << (8 - this.bits)) & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

/** TIFF LZW, MSB-first with early change, clearing the table before it fills. */
function lzwEncode(data: Uint8Array): Uint8Array {
  const writer = new CodeWriter();
  let table = new Map<number, number>();
  let next = 258;
  writer.put(256);
  let prefix = -1;
  for (const byte of data) {
    const found = prefix === -1 ? undefined : table.get(prefix * 256 + byte);
    if (prefix === -1 || found !== undefined) {
      prefix = found ?? byte;
      continue;
    }
    writer.put(prefix);
    table.set(prefix * 256 + byte, next);
    next++;
    if (next === 4094) {
      writer.put(256);
      table = new Map();
      next = 258;
      writer.resetWidth();
    } else {
      writer.widen(next);
    }
    prefix = byte;
  }
  if (prefix !== -1) {
    writer.put(prefix);
    next++;
    writer.widen(next);
  }
  writer.put(257);
  return writer.finish();
}

export async function zlibEncode(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.length);
  copy.set(data);
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  }).pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Horizontal differencing, in place on one row, for 8-bit samples. */
function difference(row: Uint8Array, samples: number): void {
  for (let index = row.length - 1; index >= samples; index--) {
    row[index] = ((row[index] ?? 0) - (row[index - samples] ?? 0)) & 0xff;
  }
}

async function encodeStrip(page: TestPage, strip: Uint8Array): Promise<Uint8Array> {
  switch (page.compression ?? "none") {
    case "packbits": {
      return packBitsEncode(strip);
    }
    case "lzw": {
      return lzwEncode(strip);
    }
    case "deflate": {
      return zlibEncode(strip);
    }
    default: {
      return strip;
    }
  }
}

interface Entry {
  tag: number;
  type: number;
  values: number[];
}

/** Where each piece of the file goes: bytes are placed at 2-aligned offsets after the header. */
class Layout {
  readonly placed: { at: number; bytes: Uint8Array }[] = [];
  size = 8;

  reserve(length: number): number {
    const at = this.size;
    this.size += length + (length & 1);
    return at;
  }

  place(bytes: Uint8Array): number {
    const at = this.reserve(bytes.length);
    this.placed.push({ at, bytes });
    return at;
  }
}

/** Encode and place a page's strips; the strip table that describes them. */
async function placeStrips(page: TestPage, layout: Layout) {
  const samples = page.samplesPerPixel ?? 1;
  const rowBytes = Math.ceil((page.width * samples * (page.bitsPerSample ?? 1)) / 8);
  const rowsPerStrip = page.rowsPerStrip ?? page.height;
  const offsets: number[] = [];
  const counts: number[] = [];
  for (let row = 0; row < page.height; row += rowsPerStrip) {
    const rows = Math.min(rowsPerStrip, page.height - row);
    const strip = page.data.slice(row * rowBytes, (row + rows) * rowBytes);
    if (page.predictor === true) {
      for (let r = 0; r < rows; r++) {
        difference(strip.subarray(r * rowBytes, (r + 1) * rowBytes), samples);
      }
    }
    const encoded = await encodeStrip(page, strip);
    offsets.push(layout.place(encoded));
    counts.push(encoded.length);
  }
  return { offsets, counts, rowsPerStrip };
}

function entriesOf(page: TestPage, strips: Awaited<ReturnType<typeof placeStrips>>): Entry[] {
  const samples = page.samplesPerPixel ?? 1;
  const entries: Entry[] = [
    { tag: 256, type: 4, values: [page.width] },
    { tag: 257, type: 4, values: [page.height] },
    { tag: 258, type: 3, values: Array.from({ length: samples }, () => page.bitsPerSample ?? 1) },
    { tag: 259, type: 3, values: [COMPRESSION_CODE[page.compression ?? "none"]] },
    { tag: 262, type: 3, values: [page.photometric] },
    { tag: 273, type: 4, values: strips.offsets },
    { tag: 277, type: 3, values: [samples] },
    { tag: 278, type: 4, values: [strips.rowsPerStrip] },
    { tag: 279, type: 4, values: strips.counts },
    ...(page.predictor === true ? [{ tag: 317, type: 3, values: [2] }] : []),
    ...(page.tags ?? []),
  ];
  // `toSorted` is ES2023 and the workerd test tsconfig is ES2022; `entries` is a fresh array, so sorting it in place is safe.
  // eslint-disable-next-line unicorn/no-array-sort -- see above
  return entries.sort((a, b) => a.tag - b.tag);
}

const VALUE_BYTES: Record<number, number> = { 3: 2, 4: 4, 5: 4 };

/** One entry's value bytes and its count (a RATIONAL is two values). */
function valueOf(entry: Entry, little: boolean): { value: Uint8Array; count: number } {
  const value = new Uint8Array(entry.values.length * (VALUE_BYTES[entry.type] ?? 4));
  const view = new DataView(value.buffer);
  for (const [index, number_] of entry.values.entries()) {
    if (entry.type === 3) view.setUint16(index * 2, number_, little);
    else view.setUint32(index * 4, number_, little);
  }
  return { value, count: entry.type === 5 ? entry.values.length / 2 : entry.values.length };
}

/** Place a page's out-of-line values and reserve its IFD; `build(next)` writes it once `next` is known. */
function planIfd(entries: Entry[], layout: Layout, little: boolean) {
  const items = entries.map((entry) => ({ entry, ...valueOf(entry, little) }));
  const external = items.map((item) => (item.value.length > 4 ? layout.place(item.value) : -1));
  const at = layout.reserve(2 + entries.length * 12 + 4);
  const build = (next: number): Uint8Array => {
    const out = new Uint8Array(2 + entries.length * 12 + 4);
    const view = new DataView(out.buffer);
    view.setUint16(0, entries.length, little);
    for (const [index, item] of items.entries()) {
      const base = 2 + index * 12;
      view.setUint16(base, item.entry.tag, little);
      view.setUint16(base + 2, item.entry.type, little);
      view.setUint32(base + 4, item.count, little);
      const outside = external[index] ?? -1;
      if (outside >= 0) view.setUint32(base + 8, outside, little);
      else out.set(item.value, base + 8);
    }
    view.setUint32(2 + entries.length * 12, next, little);
    return out;
  };
  return { at, build };
}

/** Serialise `pages` as one classic TIFF. */
export async function writeTiff(
  pages: TestPage[],
  options: WriteOptions = {},
): Promise<Uint8Array> {
  const little = options.bigEndian !== true;
  const layout = new Layout();
  const ifds: ReturnType<typeof planIfd>[] = [];
  for (const page of pages) {
    const strips = await placeStrips(page, layout);
    ifds.push(planIfd(entriesOf(page, strips), layout, little));
  }
  const file = new Uint8Array(layout.size);
  const view = new DataView(file.buffer);
  file.set(little ? [0x49, 0x49] : [0x4d, 0x4d], 0);
  view.setUint16(2, 42, little);
  view.setUint32(4, ifds[0]?.at ?? 0, little);
  for (const { at, bytes } of layout.placed) file.set(bytes, at);
  for (const [index, ifd] of ifds.entries()) file.set(ifd.build(ifds[index + 1]?.at ?? 0), ifd.at);
  return file;
}

// ---- patterns ---------------------------------------------------------------------------------

/** A deterministic pseudo-random byte stream (xorshift32), so "noise" fixtures never change. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
}

/** Gray gradient across, with a darker band per 16 rows so rows differ. */
export function grayPattern(width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++)
      out[y * width + x] = (Math.floor((x * 255) / Math.max(1, width - 1)) + (y >> 4) * 16) & 0xff;
  }
  return out;
}

/** RGB: red across, green down, blue a checkerboard of 8-pixel squares. */
export function rgbPattern(width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const base = (y * width + x) * 3;
      out[base] = Math.floor((x * 255) / Math.max(1, width - 1));
      out[base + 1] = Math.floor((y * 255) / Math.max(1, height - 1));
      out[base + 2] = (((x >> 3) + (y >> 3)) & 1) * 200 + 20;
    }
  }
  return out;
}

/**
Bilevel pixels as 0/1 per pixel (1 = black): a one-pixel frame, a checkerboard
of 4-pixel squares in the upper left, and a few glyph-like vertical and
horizontal bars of different thicknesses, so both axes and every run length
class are present.
*/
export function bilevelPattern(width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const set = (x: number, y: number): void => {
    if (x >= 0 && x < width && y >= 0 && y < height) out[y * width + x] = 1;
  };
  drawFrame(set, width, height);
  drawChecker(set, width, height);
  drawBars(set, height);
  for (let x = 10; x < Math.max(10, width - 10); x++) {
    set(x, Math.floor(height / 2) + 20);
    if (x % 3 !== 0) set(x, Math.floor(height / 2) + 24);
  }
  return out;
}

type Plot = (x: number, y: number) => void;

function drawFrame(set: Plot, width: number, height: number): void {
  for (let x = 0; x < width; x++) {
    set(x, 0);
    set(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    set(0, y);
    set(width - 1, y);
  }
}

function drawChecker(set: Plot, width: number, height: number): void {
  for (let y = 2; y < Math.min(height, 22); y++) {
    for (let x = 2; x < Math.min(width, 22); x++) if (((x >> 2) + (y >> 2)) & 1) set(x, y);
  }
}

/** Vertical bars one to eight pixels thick across the middle third. */
function drawBars(set: Plot, height: number): void {
  const bars = [
    [30, 1],
    [36, 2],
    [44, 3],
    [54, 5],
    [68, 8],
  ] as const;
  for (let y = Math.floor(height / 3); y < Math.floor((2 * height) / 3); y++) {
    for (const [from, thickness] of bars) {
      for (let t = 0; t < thickness; t++) set(from + t, y);
    }
  }
}

/** Pack 0/1 pixels (1 = black) as 1-bit rows: for WhiteIsZero data black is the 1 bit. */
export function packBits1(pixels: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = (width + 7) >> 3;
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[y * width + x] === 1)
        out[y * rowBytes + (x >> 3)] = (out[y * rowBytes + (x >> 3)] ?? 0) | (0x80 >> (x & 7));
    }
  }
  return out;
}

/** The little-endian TIFF tag for a RATIONAL: numerator, denominator. */
export function rational(tag: number, numerator: number, denominator = 1): ExtraTag {
  return { tag, type: 5, values: [numerator, denominator] };
}

export function short(tag: number, ...values: number[]): ExtraTag {
  return { tag, type: 3, values };
}

export function long(tag: number, ...values: number[]): ExtraTag {
  return { tag, type: 4, values };
}

/** Overwrite the inline value of `tag` in the first IFD of a TIFF written by `writeTiff` (SHORT or LONG). */
export function patchTag(bytes: Uint8Array, tag: number, value: number): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = bytes[0] === 0x49;
  const ifd = view.getUint32(4, little);
  const count = view.getUint16(ifd, little);
  for (let index = 0; index < count; index++) {
    const base = ifd + 2 + index * 12;
    if (view.getUint16(base, little) !== tag) continue;
    if (view.getUint16(base + 2, little) === 3) view.setUint16(base + 8, value, little);
    else view.setUint32(base + 8, value, little);
    return;
  }
  throw new Error(`tag ${String(tag)} not in the first IFD`);
}
