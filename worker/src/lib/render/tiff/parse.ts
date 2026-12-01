/**
The structure of a classic TIFF: the header, the chain of IFDs (one per page)
and the typed values in an IFD's entries.

Every offset and count read here is checked against the file's length before it
is used, and the IFD chain is walked with a visited set, so a hostile file can
neither send the reader outside its bytes, nor loop it, nor make it allocate
for a count the file could not hold. BigTIFF (version 43) is recognised and
refused with a typed error rather than misread.
*/

import { RenderError } from "../errors.ts";

export interface TiffFile {
  bytes: Uint8Array;
  view: DataView;
  littleEndian: boolean;
}

export interface IfdEntry {
  type: number;
  count: number;
  /** Absolute offset of the entry's value bytes (inline or out of line). */
  at: number;
}

export type Ifd = ReadonlyMap<number, IfdEntry>;

const TYPE_SIZE: Readonly<Record<number, number>> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
  13: 4, // IFD
};

const corrupt = (why: string): RenderError => new RenderError("corrupt", `TIFF: ${why}`);

/** Parse the 8-byte header. Throws `unsupported_format` for bytes that are not a TIFF. */
export function openTiff(bytes: Uint8Array): TiffFile {
  if (bytes.length < 8) throw new RenderError("unsupported_format", "not a TIFF: too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const order = String.fromCodePoint(bytes[0] ?? 0, bytes[1] ?? 0);
  if (order !== "II" && order !== "MM") {
    throw new RenderError("unsupported_format", "not a TIFF: bad byte-order mark");
  }
  const littleEndian = order === "II";
  const version = view.getUint16(2, littleEndian);
  if (version === 43) {
    throw new RenderError("unsupported_feature", "BigTIFF (64-bit offsets) is not supported");
  }
  if (version !== 42) throw new RenderError("unsupported_format", "not a TIFF: bad version");
  return { bytes, view, littleEndian };
}

/** The offset of every IFD, in page order. Zero IFDs is a valid, empty file. */
export function listIfds(file: TiffFile): number[] {
  const { view, littleEndian, bytes } = file;
  const offsets: number[] = [];
  const seen = new Set<number>();
  let offset = view.getUint32(4, littleEndian);
  while (offset !== 0) {
    if (seen.has(offset)) throw corrupt("the IFD chain loops back on itself");
    if (offset < 8 || offset + 2 > bytes.length) throw corrupt("an IFD offset is outside the file");
    seen.add(offset);
    offsets.push(offset);
    const entries = view.getUint16(offset, littleEndian);
    const next = offset + 2 + entries * 12;
    if (next + 4 > bytes.length) throw corrupt("an IFD runs past the end of the file");
    offset = view.getUint32(next, littleEndian);
  }
  return offsets;
}

/** The entries of the IFD at `offset` (from `listIfds`, so already in range). */
export function readIfd(file: TiffFile, offset: number): Ifd {
  const { view, littleEndian, bytes } = file;
  const entries = new Map<number, IfdEntry>();
  const count = view.getUint16(offset, littleEndian);
  for (let index = 0; index < count; index++) {
    const base = offset + 2 + index * 12;
    const tag = view.getUint16(base, littleEndian);
    const type = view.getUint16(base + 2, littleEndian);
    const valueCount = view.getUint32(base + 4, littleEndian);
    const size = TYPE_SIZE[type];
    if (size === undefined) continue; // a type this reader does not know holds nothing it needs
    const total = size * valueCount;
    const at = total <= 4 ? base + 8 : view.getUint32(base + 8, littleEndian);
    // A tag whose value lies outside the file is dropped, not fatal: one that
    // the page needs then reads as missing, and one it does not need costs nothing.
    if (at + total > bytes.length) continue;
    entries.set(tag, { type, count: valueCount, at });
  }
  return entries;
}

/** One BYTE, SHORT or LONG at `at`. */
function integerAt(file: TiffFile, type: number, at: number): number {
  switch (type) {
    case 3: {
      return file.view.getUint16(at, file.littleEndian);
    }
    case 4: {
      return file.view.getUint32(at, file.littleEndian);
    }
    case 1: {
      return file.bytes[at] ?? 0;
    }
    default: {
      throw corrupt("an integer tag has a non-integer type");
    }
  }
}

/** Unsigned integer values of a BYTE, SHORT or LONG entry (at most `limit` of them). */
export function entryIntegers(
  file: TiffFile,
  entry: IfdEntry | undefined,
  limit: number,
): number[] {
  if (entry === undefined) return [];
  const size = TYPE_SIZE[entry.type] ?? 1;
  const out: number[] = [];
  for (let index = 0; index < Math.min(entry.count, limit); index++) {
    out.push(integerAt(file, entry.type, entry.at + index * size));
  }
  return out;
}

/** The first value of an integer entry. */
export function entryInteger(file: TiffFile, entry: IfdEntry | undefined): number | undefined {
  return entryIntegers(file, entry, 1)[0];
}

/** A RATIONAL entry's first value as a number, or undefined when absent or zero-denominator. */
export function entryRational(file: TiffFile, entry: IfdEntry | undefined): number | undefined {
  if (entry?.type !== 5 || entry.count < 1) return undefined;
  const numerator = file.view.getUint32(entry.at, file.littleEndian);
  const denominator = file.view.getUint32(entry.at + 4, file.littleEndian);
  return denominator === 0 ? undefined : numerator / denominator;
}
