/**
A test-side PNG reader, independent of the encoder under test: it checks the
signature and every chunk's CRC, inflates the IDAT data with the platform's
`DecompressionStream`, and undoes all five PNG filters, so a test can assert
the pixels a decoder produced rather than trusting its own encoder.
*/

export interface DecodedPng {
  width: number;
  height: number;
  /** 1 = gray, 3 = RGB. */
  channels: number;
  pixels: Uint8Array;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xff_ff_ff_ff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xff_ff_ff_ff) >>> 0;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.length);
  copy.set(data);
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Undo one scanline's filter in place. */
function unfilter(row: Uint8Array, previous: Uint8Array, filter: number, bpp: number): void {
  for (let x = 0; x < row.length; x++) {
    const left = x >= bpp ? (row[x - bpp] ?? 0) : 0;
    const up = previous[x] ?? 0;
    const upLeft = x >= bpp ? (previous[x - bpp] ?? 0) : 0;
    const predictor = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter] ?? 0;
    row[x] = ((row[x] ?? 0) + predictor) & 0xff;
  }
}

interface Header {
  width: number;
  height: number;
  channels: number;
}

function readHeader(view: DataView, body: Uint8Array, at: number): Header {
  if (body[8] !== 8 || body[10] !== 0 || body[11] !== 0 || body[12] !== 0) {
    throw new Error("not 8-bit non-interlaced");
  }
  return {
    width: view.getUint32(at + 8),
    height: view.getUint32(at + 12),
    channels: body[9] === 0 ? 1 : 3,
  };
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Every chunk's CRC checked; the header and the concatenated IDAT data. */
function readChunks(png: Uint8Array): { header: Header; idat: Uint8Array } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let header: Header | undefined;
  const idat: Uint8Array[] = [];
  let at = 8;
  while (at < png.length) {
    const length = view.getUint32(at);
    const typeBytes = png.subarray(at + 4, at + 8);
    const type = String.fromCodePoint(...typeBytes);
    const body = png.subarray(at + 8, at + 8 + length);
    if (view.getUint32(at + 8 + length) !== crc32(png.subarray(at + 4, at + 8 + length))) {
      throw new Error(`bad CRC in ${type}`);
    }
    if (type === "IEND") {
      if (header === undefined) throw new Error("no IHDR");
      return { header, idat: concat(idat) };
    }
    header = type === "IHDR" ? readHeader(view, body, at) : header;
    if (type === "IDAT") idat.push(body);
    at += 12 + length;
  }
  throw new Error("no IEND");
}

export async function decodePng(png: Uint8Array): Promise<DecodedPng> {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (signature.some((value, index) => png[index] !== value)) throw new Error("not a PNG");
  const { header, idat } = readChunks(png);
  const { width, height, channels } = header;
  const raw = await inflate(idat);
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) throw new Error("wrong amount of pixel data");
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const row = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const previous =
      y === 0 ? new Uint8Array(stride) : pixels.subarray((y - 1) * stride, y * stride);
    unfilter(row, previous, raw[y * (stride + 1)] ?? 0, channels);
    pixels.set(row, y * stride);
  }
  return { width, height, channels, pixels };
}
