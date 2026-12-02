/**
Rendering one TIFF page to a PNG.

One page at a time, one strip at a time: the strip is decoded, its rows are
converted and fed to the area scaler, and the strip is dropped before the next
is read, so peak memory is the file itself, one decoded strip (a whole page for
the single-strip scans portals serve) and the small scaled output.
*/

import { RenderError } from "../errors.ts";
import { DEFAULT_MAX_EDGE, MAX_EDGE, MAX_OUTPUT_BYTES, MIN_EDGE } from "../limits.ts";
import { encodePngRows } from "../png.ts";
import { AreaScaler } from "../scale.ts";
import { inflateExact } from "../zlib.ts";

import { decodeCcitt } from "./ccitt.ts";
import { rowConverter } from "./convert.ts";
import { lzwDecode } from "./lzw.ts";
import { packBitsDecode } from "./packbits.ts";
import { needsStripBuffer, readPage } from "./page.ts";
import { listIfds, openTiff, readIfd } from "./parse.ts";

import type { ScaledImage } from "../scale.ts";
import type { CompressionName, PageInfo } from "./page.ts";
import type { TiffFile } from "./parse.ts";

export interface TiffRenderOptions {
  /** Longest side of the PNG, in pixels (default 1600). A page smaller than this is never enlarged. */
  maxEdge?: number;
  /** Render RGB and palette pages as 8-bit gray (a smaller PNG, enough to read text). */
  grayscale?: boolean;
}

export interface RenderedTiffPage {
  png: Uint8Array;
  /** The PNG's size. */
  width: number;
  height: number;
  /** The stored page's size in pixels, before scaling, aspect correction and orientation. */
  sourceWidth: number;
  sourceHeight: number;
  bitsPerSample: number;
  compression: CompressionName;
}

/** Reverse the bit order of every byte (FillOrder 2), into `out` or a copy. */
function reverseBits(
  bytes: Uint8Array,
  out: Uint8Array = new Uint8Array(bytes.length),
): Uint8Array {
  for (const [index, value] of bytes.entries()) {
    let v = value;
    v = ((v & 0xf0) >> 4) | ((v & 0x0f) << 4);
    v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
    out[index] = ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
  }
  return out;
}

/** Number of pages (IFDs). A TIFF with an empty chain has zero. */
export function tiffPageCount(bytes: Uint8Array): number {
  return listIfds(openTiff(bytes)).length;
}

/** Undo horizontal differencing in place, row by row (8-bit samples). */
function undoPredictor(data: Uint8Array, info: PageInfo, rows: number): void {
  const { rowBytes, samplesPerPixel: samples } = info;
  for (let row = 0; row < rows; row++) {
    const base = row * rowBytes;
    for (let index = samples; index < rowBytes; index++) {
      data[base + index] = ((data[base + index] ?? 0) + (data[base + index - samples] ?? 0)) & 0xff;
    }
  }
}

/**
One strip's rows as stored bytes (`rows * rowBytes`), fully decompressed. `scratch`
(`rowBytes * rowsPerStrip` bytes, one buffer for the whole page) is where a strip that
needs a buffer is decoded: the caller is done with one strip before asking for the
next, so one buffer serves them all instead of one allocation per strip.
*/
async function decodeStrip(
  file: TiffFile,
  info: PageInfo,
  strip: number,
  scratch: Uint8Array,
): Promise<Uint8Array> {
  const rows = Math.min(info.rowsPerStrip, info.height - strip * info.rowsPerStrip);
  const expected = rows * info.rowBytes;
  const offset = info.stripOffsets[strip] ?? 0;
  const count = info.stripByteCounts[strip] ?? 0;
  if (offset + count > file.bytes.length) {
    throw new RenderError("corrupt", `TIFF strip ${String(strip)} runs past the end of the file`);
  }
  let compressed = file.bytes.subarray(offset, offset + count);
  if (info.compression.startsWith("ccitt") && info.fillOrder === 2) {
    compressed = reverseBits(compressed);
  }

  let data: Uint8Array;
  switch (info.compression) {
    case "none": {
      if (count < expected)
        throw new RenderError("corrupt", `TIFF strip ${String(strip)} is shorter than its rows`);
      const stored = compressed.subarray(0, expected);
      if (needsStripBuffer(info)) {
        // Bits reversed, or a predictor to undo, row by row into the strip buffer.
        data = scratch.subarray(0, expected);
        if (info.fillOrder === 2) reverseBits(stored, data);
        else data.set(stored);
      } else {
        // A view of the caller's bytes: nothing is copied.
        data = stored;
      }
      break;
    }
    case "lzw": {
      data = lzwDecode(compressed, expected, scratch);
      break;
    }
    case "packbits": {
      data = packBitsDecode(compressed, expected, scratch);
      break;
    }
    case "deflate": {
      data = await inflateExact(compressed, expected, scratch);
      break;
    }
    case "ccitt-rle":
    case "ccitt-g3":
    case "ccitt-g4": {
      const kind = ({ "ccitt-rle": "rle", "ccitt-g3": "g3", "ccitt-g4": "g4" } as const)[
        info.compression
      ];
      data = decodeCcitt(
        compressed,
        { width: info.width, rows, kind, twoDimensional: info.twoDimensional },
        scratch,
      );
      break;
    }
  }
  if (info.predictor) undoPredictor(data, info, rows);
  return data;
}

/**
The size the page is scaled to: pixel aspect restored, longest side at most
`maxEdge`, and the scaled page (`width * height * channels` bytes) within
`MAX_OUTPUT_BYTES`. A page that would be larger than that is made smaller to fit,
all sides by the same factor; it is never refused for it.
*/
function targetSize(
  info: PageInfo,
  maxEdge: number,
  channels: number,
): { width: number; height: number } {
  const logicalWidth = info.width;
  const logicalHeight = info.height * info.pixelAspect;
  let scale = Math.min(1, maxEdge / Math.max(logicalWidth, logicalHeight));
  const bytes = logicalWidth * scale * logicalHeight * scale * channels;
  if (bytes > MAX_OUTPUT_BYTES) scale *= Math.sqrt(MAX_OUTPUT_BYTES / bytes);
  let width = Math.max(1, Math.round(logicalWidth * scale));
  let height = Math.max(1, Math.round(logicalHeight * scale));
  // Rounding up can overshoot by a row or a column; step down until it fits.
  while (width * height * channels > MAX_OUTPUT_BYTES && (width > 1 || height > 1)) {
    if (width >= height) width--;
    else height--;
  }
  return { width, height };
}

/**
Where output pixel (tx, ty) of an oriented image comes from in the scaled
(`width` x `height`) image, under TIFF Orientation 2..8: the inverse of the
orientation's own mapping. Reading the oriented rows this way, as the PNG is
written, is what avoids a second copy of the whole page.
*/
function source(
  orientation: number,
  tx: number,
  ty: number,
  width: number,
  height: number,
): [number, number] {
  switch (orientation) {
    case 2: {
      return [width - 1 - tx, ty];
    }
    case 3: {
      return [width - 1 - tx, height - 1 - ty];
    }
    case 4: {
      return [tx, height - 1 - ty];
    }
    case 5: {
      return [ty, tx];
    }
    case 6: {
      return [ty, height - 1 - tx];
    }
    case 7: {
      return [width - 1 - ty, height - 1 - tx];
    }
    default: {
      return [width - 1 - ty, tx];
    }
  }
}

/** The scaled page as the PNG will see it: its size after Orientation, and a way to read each row. */
function oriented(
  image: ScaledImage,
  orientation: number,
): { width: number; height: number; row: (y: number, into: Uint8Array) => void } {
  const { width, height, channels, pixels } = image;
  if (orientation < 2 || orientation > 8) {
    const stride = width * channels;
    return {
      width,
      height,
      row: (y, into) => {
        into.set(pixels.subarray(y * stride, (y + 1) * stride));
      },
    };
  }
  const outWidth = orientation >= 5 ? height : width;
  const outHeight = orientation >= 5 ? width : height;
  return {
    width: outWidth,
    height: outHeight,
    row: (ty, into) => {
      for (let tx = 0; tx < outWidth; tx++) {
        const [x, y] = source(orientation, tx, ty, width, height);
        const from = (y * width + x) * channels;
        for (let c = 0; c < channels; c++) into[tx * channels + c] = pixels[from + c] ?? 0;
      }
    },
  };
}

/**
Render page `pageIndex` (0-based) as a PNG no larger than `maxEdge` on its
longest side. Throws a typed `RenderError`; never returns a partly decoded page.
*/
export async function renderTiffPage(
  bytes: Uint8Array,
  pageIndex: number,
  options: TiffRenderOptions = {},
): Promise<RenderedTiffPage> {
  const maxEdge = options.maxEdge ?? DEFAULT_MAX_EDGE;
  if (!Number.isSafeInteger(maxEdge) || maxEdge < MIN_EDGE || maxEdge > MAX_EDGE) {
    throw new RenderError(
      "bad_option",
      `maxEdge must be an integer from ${String(MIN_EDGE)} to ${String(MAX_EDGE)}`,
    );
  }
  const file = openTiff(bytes);
  const ifds = listIfds(file);
  const ifd = Number.isSafeInteger(pageIndex) ? ifds[pageIndex] : undefined;
  if (ifd === undefined) {
    throw new RenderError(
      "page_out_of_range",
      `page ${String(pageIndex)} of a ${String(ifds.length)}-page TIFF`,
    );
  }
  const info = readPage(file, readIfd(file, ifd));
  const converter = rowConverter(info, options.grayscale === true);
  // Sized, and bounded, before the first byte of output is allocated.
  const size = targetSize(info, maxEdge, converter.channels);
  const scaler = new AreaScaler(
    info.width,
    info.height,
    size.width,
    size.height,
    converter.channels,
  );
  const row = new Uint8Array(info.width * converter.channels);
  const strips = Math.ceil(info.height / info.rowsPerStrip);
  // One buffer for every strip that is decoded rather than read in place.
  const scratch = new Uint8Array(needsStripBuffer(info) ? info.rowBytes * info.rowsPerStrip : 0);
  for (let strip = 0; strip < strips; strip++) {
    const data = await decodeStrip(file, info, strip, scratch);
    const rows = Math.min(info.rowsPerStrip, info.height - strip * info.rowsPerStrip);
    for (let r = 0; r < rows; r++) {
      converter.convert(data, r * info.rowBytes, row);
      scaler.push(row);
    }
  }
  const image = oriented(scaler.finish(), info.orientation);
  const png = await encodePngRows(image.width, image.height, converter.channels, image.row);
  return {
    png,
    width: image.width,
    height: image.height,
    sourceWidth: info.width,
    sourceHeight: info.height,
    bitsPerSample: info.bitsPerSample,
    compression: info.compression,
  };
}
