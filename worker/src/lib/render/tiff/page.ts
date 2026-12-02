/**
What one TIFF page is: its geometry, sample layout, compression and strip table,
read from an IFD and checked against the limits this decoder works within.

This is where "refuse before allocating" lives. A scanned page of the kinds this
module exists for is at most a few thousand pixels a side (a 600 dpi A4 is
4960 x 7016), and a decoded strip is held whole in memory, so:

 - each side is at most 65,535 pixels and the page at most 100 million pixels
   (a 600 dpi A3 bilevel scan is 70 million);
 - the whole page decodes to at most 256 MiB (width x height x samples x bits):
   without that, a few megabytes of LZW could buy minutes of CPU in strips that
   each pass the next bound;
 - one strip that has to be decoded into a buffer of its own (anything compressed,
   or with a predictor, or whose bits must be reversed) is at most 25 MiB: a 2550 x 3300 RGB page (300 dpi letter)
   in a single strip is 24 MiB and fits (so does a 300 dpi A4, 24.9 MiB), a 600 dpi gray letter page in a single
   compressed strip (34 MB) does not and is refused rather than attempted, as is a
   single-strip RGBA page at 300 dpi. A page in many strips (what scanners write)
   has no such limit short of the one above. An uncompressed strip is read in place
   from the file and costs no memory of its own.

These bound what is decoded from untrusted bytes. They do not limit what is
stored: the stored file is whatever the portal served.
*/

import { RenderError } from "../errors.ts";

import { entryInteger, entryIntegers, entryRational } from "./parse.ts";

import type { Ifd, TiffFile } from "./parse.ts";

export const MAX_SIDE = 65_535;
export const MAX_PIXELS = 100_000_000;
export const MAX_DECODED_BYTES = 256 * 1024 * 1024;
export const MAX_STRIP_BYTES = 25 * 1024 * 1024;

export type CompressionName =
  "none" | "lzw" | "packbits" | "deflate" | "ccitt-rle" | "ccitt-g3" | "ccitt-g4";

const COMPRESSIONS: Readonly<Record<number, CompressionName>> = {
  1: "none",
  2: "ccitt-rle",
  3: "ccitt-g3",
  4: "ccitt-g4",
  5: "lzw",
  8: "deflate",
  32_946: "deflate",
  32_773: "packbits",
};

const COMPRESSION_LABELS: Readonly<Record<number, string>> = {
  6: "old-style JPEG",
  7: "JPEG",
  9: "JBIG (T.85)",
  10: "JBIG (T.43)",
  34_712: "JPEG 2000",
  34_925: "LZMA",
  50_000: "Zstandard",
  50_001: "WebP",
};

export interface PageInfo {
  width: number;
  height: number;
  bitsPerSample: number;
  samplesPerPixel: number;
  photometric: number;
  compression: CompressionName;
  fillOrder: number;
  rowsPerStrip: number;
  stripOffsets: number[];
  stripByteCounts: number[];
  predictor: boolean;
  /** T4Options bit 0 (CCITT Group 3: lines may be 2-D coded). */
  twoDimensional: boolean;
  colorMap: number[];
  /** First ExtraSamples value: 0 unspecified, 1 associated alpha, 2 unassociated alpha. */
  extraSample: number | undefined;
  orientation: number;
  /** Pixel height divided by pixel width, from XResolution / YResolution; 1 when absent or equal. */
  pixelAspect: number;
  littleEndian: boolean;
  /** Bytes in one stored row. */
  rowBytes: number;
}

const unsupported = (why: string): RenderError =>
  new RenderError("unsupported_feature", `TIFF: ${why}`);
const corrupt = (why: string): RenderError => new RenderError("corrupt", `TIFF: ${why}`);

const PHOTOMETRIC_NAMES: Readonly<Record<number, string>> = {
  4: "a transparency mask",
  5: "CMYK",
  6: "YCbCr",
  8: "CIELab",
};

function compressionOf(code: number): CompressionName {
  const name = COMPRESSIONS[code];
  if (name !== undefined) return name;
  const label = COMPRESSION_LABELS[code] ?? `code ${String(code)}`;
  throw new RenderError("unsupported_compression", `TIFF compression ${label} is not supported`);
}

/** Resolution ratios within 3% of square are taken as square (rounding in the tags). */
function aspectOf(file: TiffFile, ifd: Ifd): number {
  const x = entryRational(file, ifd.get(282));
  const y = entryRational(file, ifd.get(283));
  if (x === undefined || y === undefined || x <= 0 || y <= 0) return 1;
  const ratio = x / y;
  return Math.abs(ratio - 1) < 0.03 ? 1 : Math.min(5, Math.max(0.2, ratio));
}

/** The tag's first integer, or `fallback` when the tag is absent. */
function tagOr(file: TiffFile, ifd: Ifd, tag: number, fallback: number): number {
  return entryInteger(file, ifd.get(tag)) ?? fallback;
}

function integersOf(file: TiffFile, ifd: Ifd, tag: number, limit: number): number[] {
  return entryIntegers(file, ifd.get(tag), limit);
}

function checkLayout(info: Omit<PageInfo, "rowBytes">): void {
  const { bitsPerSample: bits, samplesPerPixel: samples, photometric, compression } = info;
  const name = PHOTOMETRIC_NAMES[photometric];
  if (name !== undefined) throw unsupported(`photometric interpretation ${name} is not supported`);
  if (photometric > 3) {
    throw unsupported(`photometric interpretation ${String(photometric)} is not supported`);
  }
  if (compression.startsWith("ccitt") && (bits !== 1 || samples !== 1)) {
    throw corrupt("CCITT data must be one 1-bit sample per pixel");
  }
  if (![1, 2, 4, 8, 16].includes(bits)) {
    throw unsupported(`${String(bits)} bits per sample is not supported`);
  }
  checkSamples(info);
  if (info.predictor && (bits !== 8 || compression.startsWith("ccitt"))) {
    throw unsupported("horizontal differencing is supported for 8-bit samples only");
  }
  const bitwise = ["none", "ccitt-rle", "ccitt-g3", "ccitt-g4"].includes(compression);
  if (!bitwise && info.fillOrder === 2) {
    throw unsupported("FillOrder 2 is supported for uncompressed and CCITT data only");
  }
}

/** The photometric / samples / depth combinations this decoder converts. */
function checkSamples(info: Omit<PageInfo, "rowBytes">): void {
  const { bitsPerSample: bits, samplesPerPixel: samples, photometric } = info;
  if (samples === 1) {
    if (photometric === 3 && bits > 8) throw corrupt("a palette image with more than 8 bits");
    if (photometric === 2) throw corrupt("an RGB image with one sample per pixel");
    return;
  }
  if (bits < 8) throw unsupported("several samples per pixel at fewer than 8 bits");
  if (photometric === 3) throw corrupt("a palette image with several samples per pixel");
  if (photometric === 2 && samples < 3) throw corrupt("an RGB image with fewer than 3 samples");
}

/** Strip offsets and byte counts, one per strip. */
function readStrips(
  file: TiffFile,
  ifd: Ifd,
  stripCount: number,
  compression: CompressionName,
): { offsets: number[]; counts: number[] } {
  const offsets = integersOf(file, ifd, 273, stripCount);
  if (offsets.length < stripCount) throw corrupt("fewer strip offsets than strips");
  const counts = integersOf(file, ifd, 279, stripCount);
  if (counts.length >= stripCount) return { offsets, counts };
  // A single uncompressed strip with no byte count is a known writer bug; the rest of the file is the strip.
  const only = offsets[0];
  if (stripCount === 1 && only !== undefined && compression === "none") {
    return { offsets, counts: [file.bytes.length - only] };
  }
  throw corrupt("fewer strip byte counts than strips");
}

/** Refuse a page too big to decode, before anything is allocated for it. */
function checkSize(width: number, height: number): void {
  if (width < 1 || height < 1) throw corrupt("an image with no pixels");
  if (width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS) return;
  const size = `${String(width)} x ${String(height)}`;
  throw new RenderError(
    "too_large",
    `TIFF page of ${size} pixels is past the decoding limit (${String(MAX_SIDE)} per side, ${String(MAX_PIXELS)} pixels)`,
  );
}

/**
Refuse a page whose whole decoded size is past the bound, before anything else is
read from the file: the page as a whole, not one strip, is what costs CPU.
*/
function checkDecodedSize(
  width: number,
  height: number,
  samplesPerPixel: number,
  bitsPerSample: number,
): void {
  const decodedBytes = Math.ceil((width * samplesPerPixel * bitsPerSample) / 8) * height;
  if (decodedBytes > MAX_DECODED_BYTES) {
    throw new RenderError(
      "too_large",
      `a TIFF page of ${String(decodedBytes)} decoded bytes is past the decoding limit (${String(MAX_DECODED_BYTES)})`,
    );
  }
}

/**
True when a strip is decoded in a buffer of its own: anything compressed, a predictor to
undo, or bits to reverse (FillOrder 2). An uncompressed strip with none of those is a
view of the file and has no buffer of its own.
*/
export function needsStripBuffer(
  info: Pick<PageInfo, "compression" | "predictor" | "fillOrder">,
): boolean {
  return info.compression !== "none" || info.predictor || info.fillOrder === 2;
}

/** Refuse a strip too big to decode into a buffer of its own; a strip read in place has none to protect. */
function checkStrip(
  stripBytes: number,
  info: Pick<PageInfo, "compression" | "predictor" | "fillOrder">,
): void {
  if (needsStripBuffer(info) && stripBytes > MAX_STRIP_BYTES) {
    throw new RenderError(
      "too_large",
      `a TIFF strip of ${String(stripBytes)} bytes is past the decoding limit (${String(MAX_STRIP_BYTES)})`,
    );
  }
}

/** Read and validate one IFD as a page. Throws a typed `RenderError`; never returns a half-valid page. */
export function readPage(file: TiffFile, ifd: Ifd): PageInfo {
  if (ifd.has(322) || ifd.has(324))
    throw unsupported("tiled images are not supported (strips only)");
  const need = (tag: number, name: string): number => {
    const value = entryInteger(file, ifd.get(tag));
    if (value === undefined) throw corrupt(`missing ${name}`);
    return value;
  };
  const width = need(256, "ImageWidth");
  const height = need(257, "ImageLength");
  checkSize(width, height);
  const samplesPerPixel = tagOr(file, ifd, 277, 1);
  if (samplesPerPixel < 1 || samplesPerPixel > 16) throw corrupt("an implausible SamplesPerPixel");
  const bitsList = integersOf(file, ifd, 258, 16);
  const bitsPerSample = bitsList[0] ?? 1;
  if (bitsList.some((bits) => bits !== bitsPerSample)) {
    throw unsupported("samples of different widths are not supported");
  }
  checkDecodedSize(width, height, samplesPerPixel, bitsPerSample);
  if (tagOr(file, ifd, 284, 1) === 2 && samplesPerPixel > 1) {
    throw unsupported("planar (separate-plane) data is not supported");
  }
  if (integersOf(file, ifd, 339, 16).some((format) => format !== 1)) {
    throw unsupported("signed, floating-point and untyped samples are not supported");
  }
  const compression = compressionOf(tagOr(file, ifd, 259, 1));
  const predictorValue = tagOr(file, ifd, 317, 1);
  if (predictorValue !== 1 && predictorValue !== 2) {
    throw unsupported(`predictor ${String(predictorValue)} is not supported`);
  }
  // T4Options (292) and T6Options (293) bit 1: uncompressed-mode extensions.
  const t4 = tagOr(file, ifd, 292, 0);
  const uncompressedMode = (compression === "ccitt-g3" ? t4 : tagOr(file, ifd, 293, 0)) & 2;
  if (uncompressedMode !== 0 && compression.startsWith("ccitt-g")) {
    throw new RenderError("unsupported_compression", "CCITT uncompressed mode is not supported");
  }
  const rowsPerStrip = Math.min(height, Math.max(1, tagOr(file, ifd, 278, height)));
  const strips = readStrips(file, ifd, Math.ceil(height / rowsPerStrip), compression);
  const partial = {
    width,
    height,
    bitsPerSample,
    samplesPerPixel,
    photometric: need(262, "PhotometricInterpretation"),
    compression,
    fillOrder: tagOr(file, ifd, 266, 1),
    rowsPerStrip,
    stripOffsets: strips.offsets,
    stripByteCounts: strips.counts,
    predictor: predictorValue === 2,
    twoDimensional: (t4 & 1) === 1,
    colorMap: integersOf(file, ifd, 320, 3 * 256),
    extraSample: integersOf(file, ifd, 338, 1)[0],
    orientation: tagOr(file, ifd, 274, 1),
    pixelAspect: aspectOf(file, ifd),
    littleEndian: file.littleEndian,
  };
  checkLayout(partial);
  if (partial.photometric === 3 && partial.colorMap.length < 3 << bitsPerSample) {
    throw corrupt("a palette image without a full ColorMap");
  }
  const rowBytes = Math.ceil((width * samplesPerPixel * bitsPerSample) / 8);
  checkStrip(rowBytes * rowsPerStrip, partial);
  return { ...partial, rowBytes };
}
