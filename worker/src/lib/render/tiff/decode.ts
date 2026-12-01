/**
Rendering one TIFF page to a PNG.

One page at a time, one strip at a time: the strip is decoded, its rows are
converted and fed to the area scaler, and the strip is dropped before the next
is read, so peak memory is the file itself, one decoded strip (a whole page for
the single-strip scans portals serve) and the small scaled output.
*/

import { RenderError } from "../errors.ts";
import { encodePng } from "../png.ts";
import { AreaScaler } from "../scale.ts";
import { inflateExact } from "../zlib.ts";

import { decodeCcitt } from "./ccitt.ts";
import { rowConverter } from "./convert.ts";
import { lzwDecode } from "./lzw.ts";
import { packBitsDecode } from "./packbits.ts";
import { readPage } from "./page.ts";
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

export const DEFAULT_MAX_EDGE = 1600;
const MIN_EDGE = 16;
const MAX_EDGE = 8192;

/** Reverse the bit order of every byte (FillOrder 2), into a copy. */
function reverseBits(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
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

/** One strip's rows as stored bytes (`rows * rowBytes`), fully decompressed. */
async function decodeStrip(file: TiffFile, info: PageInfo, strip: number): Promise<Uint8Array> {
  const rows = Math.min(info.rowsPerStrip, info.height - strip * info.rowsPerStrip);
  const expected = rows * info.rowBytes;
  const offset = info.stripOffsets[strip] ?? 0;
  const count = info.stripByteCounts[strip] ?? 0;
  if (offset + count > file.bytes.length) {
    throw new RenderError("corrupt", `TIFF strip ${String(strip)} runs past the end of the file`);
  }
  let compressed = file.bytes.subarray(offset, offset + count);
  const bitwise = info.compression === "none" || info.compression.startsWith("ccitt");
  if (bitwise && info.fillOrder === 2) compressed = reverseBits(compressed);

  let data: Uint8Array;
  switch (info.compression) {
    case "none": {
      if (count < expected)
        throw new RenderError("corrupt", `TIFF strip ${String(strip)} is shorter than its rows`);
      // A view of the caller's bytes: copied only if the predictor has to write into it.
      data = compressed.subarray(0, expected);
      if (info.predictor) data = Uint8Array.from(data);
      break;
    }
    case "lzw": {
      data = lzwDecode(compressed, expected);
      break;
    }
    case "packbits": {
      data = packBitsDecode(compressed, expected);
      break;
    }
    case "deflate": {
      data = await inflateExact(compressed, expected);
      break;
    }
    case "ccitt-rle":
    case "ccitt-g3":
    case "ccitt-g4": {
      const kind = ({ "ccitt-rle": "rle", "ccitt-g3": "g3", "ccitt-g4": "g4" } as const)[
        info.compression
      ];
      data = decodeCcitt(compressed, {
        width: info.width,
        rows,
        kind,
        twoDimensional: info.twoDimensional,
      });
      break;
    }
  }
  if (info.predictor) undoPredictor(data, info, rows);
  return data;
}

/** The size the page is scaled to: pixel aspect restored, longest side at most `maxEdge`. */
function targetSize(info: PageInfo, maxEdge: number): { width: number; height: number } {
  const logicalWidth = info.width;
  const logicalHeight = info.height * info.pixelAspect;
  const scale = Math.min(1, maxEdge / Math.max(logicalWidth, logicalHeight));
  return {
    width: Math.max(1, Math.round(logicalWidth * scale)),
    height: Math.max(1, Math.round(logicalHeight * scale)),
  };
}

/** Where pixel (x, y) of a `width` x `height` image lands under TIFF Orientation 2..8. */
function destination(
  orientation: number,
  x: number,
  y: number,
  width: number,
  height: number,
): [number, number] {
  switch (orientation) {
    case 2: {
      return [width - 1 - x, y];
    }
    case 3: {
      return [width - 1 - x, height - 1 - y];
    }
    case 4: {
      return [x, height - 1 - y];
    }
    case 5: {
      return [y, x];
    }
    case 6: {
      return [height - 1 - y, x];
    }
    case 7: {
      return [height - 1 - y, width - 1 - x];
    }
    default: {
      return [y, width - 1 - x];
    }
  }
}

/** Apply a TIFF Orientation (1..8) to a scaled image. */
function orient(image: ScaledImage, orientation: number): ScaledImage {
  if (orientation < 2 || orientation > 8) return image;
  const { width, height, channels, pixels } = image;
  const outWidth = orientation >= 5 ? height : width;
  const outHeight = orientation >= 5 ? width : height;
  const out = new Uint8Array(pixels.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [tx, ty] = destination(orientation, x, y, width, height);
      const from = (y * width + x) * channels;
      const to = (ty * outWidth + tx) * channels;
      for (let c = 0; c < channels; c++) out[to + c] = pixels[from + c] ?? 0;
    }
  }
  return { width: outWidth, height: outHeight, channels, pixels: out };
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
  const size = targetSize(info, maxEdge);
  const scaler = new AreaScaler(
    info.width,
    info.height,
    size.width,
    size.height,
    converter.channels,
  );
  const row = new Uint8Array(info.width * converter.channels);
  const strips = Math.ceil(info.height / info.rowsPerStrip);
  for (let strip = 0; strip < strips; strip++) {
    const data = await decodeStrip(file, info, strip);
    const rows = Math.min(info.rowsPerStrip, info.height - strip * info.rowsPerStrip);
    for (let r = 0; r < rows; r++) {
      converter.convert(data, r * info.rowBytes, row);
      scaler.push(row);
    }
  }
  const image = orient(scaler.finish(), info.orientation);
  const png = await encodePng({
    width: image.width,
    height: image.height,
    channels: image.channels === 1 ? 1 : 3,
    pixels: image.pixels,
  });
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
