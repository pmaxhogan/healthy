/**
CCITT fax decoding for TIFF: Group 3 one-dimensional (compression 3 without the
2-D flag, T.4), Group 3 two-dimensional (compression 3 with T4Options bit 0),
Group 4 (compression 4, T.6) and the bare run-length variant (compression 2,
"Modified Huffman": 1-D, byte-aligned rows, no EOL).

Input is MSB-first bits (the caller reverses a FillOrder 2 strip first). Output
is the page as packed 1-bit rows in which a *black* pixel is a 1 bit, which is
what Photometric WhiteIsZero (0) calls the data; the caller inverts for
BlackIsZero. A row that does not add up to the page width, a code that is in no
table, data that ends before the declared rows, and the 2-D "extension" codes
(uncompressed mode) are all refused with a typed error: a fax decoder that
guesses produces a plausible page with the wrong pixels.

A row is carried as its list of changing elements (the positions where the
colour flips, starting from white), which is the form the 2-D codes are defined
on: a vertical code is "the changing element on the reference line, give or
take three".
*/

import { RenderError } from "../errors.ts";

type CcittKind = "rle" | "g3" | "g4";

export interface CcittParams {
  width: number;
  rows: number;
  kind: CcittKind;
  /** T4Options bit 0: lines may be coded against the line above (G3 only). */
  twoDimensional: boolean;
}

// ITU-T T.4 tables 2 and 3: the code for each run length, as a bit string.
const WHITE_TERMINATING = (
  "00110101 000111 0111 1000 1011 1100 1110 1111 10011 10100 00111 01000 001000 000011 " +
  "110100 110101 101010 101011 0100111 0001100 0001000 0010111 0000011 0000100 0101000 " +
  "0101011 0010011 0100100 0011000 00000010 00000011 00011010 00011011 00010010 " +
  "00010011 00010100 00010101 00010110 00010111 00101000 00101001 00101010 00101011 " +
  "00101100 00101101 00000100 00000101 00001010 00001011 01010010 01010011 01010100 " +
  "01010101 00100100 00100101 01011000 01011001 01011010 01011011 01001010 01001011 " +
  "00110010 00110011 00110100"
).split(" ");
const WHITE_MAKEUP = (
  "11011 10010 010111 0110111 00110110 00110111 01100100 01100101 01101000 01100111 " +
  "011001100 011001101 011010010 011010011 011010100 011010101 011010110 011010111 " +
  "011011000 011011001 011011010 011011011 010011000 010011001 010011010 011000 " +
  "010011011"
).split(" ");
const BLACK_TERMINATING = (
  "0000110111 010 11 10 011 0011 0010 00011 000101 000100 0000100 0000101 0000111 " +
  "00000100 00000111 000011000 0000010111 0000011000 0000001000 00001100111 " +
  "00001101000 00001101100 00000110111 00000101000 00000010111 00000011000 " +
  "000011001010 000011001011 000011001100 000011001101 000001101000 000001101001 " +
  "000001101010 000001101011 000011010010 000011010011 000011010100 000011010101 " +
  "000011010110 000011010111 000001101100 000001101101 000011011010 000011011011 " +
  "000001010100 000001010101 000001010110 000001010111 000001100100 000001100101 " +
  "000001010010 000001010011 000000100100 000000110111 000000111000 000000100111 " +
  "000000101000 000001011000 000001011001 000000101011 000000101100 000001011010 " +
  "000001100110 000001100111"
).split(" ");
const BLACK_MAKEUP = (
  "0000001111 000011001000 000011001001 000001011011 000000110011 000000110100 " +
  "000000110101 0000001101100 0000001101101 0000001001010 0000001001011 0000001001100 " +
  "0000001001101 0000001110010 0000001110011 0000001110100 0000001110101 0000001110110 " +
  "0000001110111 0000001010010 0000001010011 0000001010100 0000001010101 0000001011010 " +
  "0000001011011 0000001100100 0000001100101"
).split(" ");
// Run lengths 1792..2560, shared by both colours.
const EXTENDED_MAKEUP = (
  "00000001000 00000001100 00000001101 000000010010 000000010011 000000010100 " +
  "000000010101 000000010110 000000010111 000000011100 000000011101 000000011110 " +
  "000000011111"
).split(" ");

/** The longest code in any table. */
const LOOKUP_BITS = 13;

/** `run << 4 | codeLength` for every 13-bit prefix; 0 means "no code starts like this". */
function buildLookup(terminating: string[], makeup: string[]): Uint16Array {
  const table = new Uint16Array(1 << LOOKUP_BITS);
  const add = (code: string, run: number): void => {
    const length = code.length;
    const base = Number.parseInt(code, 2) << (LOOKUP_BITS - length);
    for (let fill = 0; fill < 1 << (LOOKUP_BITS - length); fill++) {
      if (table[base + fill] !== 0) throw new Error("CCITT code tables overlap");
      table[base + fill] = (run << 4) | length;
    }
  };
  for (const [run, code] of terminating.entries()) add(code, run);
  for (const [index, code] of makeup.entries()) add(code, (index + 1) * 64);
  for (const [index, code] of EXTENDED_MAKEUP.entries()) add(code, 1792 + index * 64);
  return table;
}

const tables: { runs?: [Uint16Array, Uint16Array] } = {};

/** White and black run lookups, built on first use. */
function runTables(): [Uint16Array, Uint16Array] {
  tables.runs ??= [
    buildLookup(WHITE_TERMINATING, WHITE_MAKEUP),
    buildLookup(BLACK_TERMINATING, BLACK_MAKEUP),
  ];
  return tables.runs;
}

const corrupt = (why: string): RenderError => new RenderError("corrupt", `CCITT data: ${why}`);

/** Two-dimensional codes. `vertical` is the offset from b1 for the V codes. */
type Mode = "pass" | "horizontal" | "vertical" | "eol" | "extension";

interface ModeCode {
  mode: Mode;
  length: number;
  vertical: number;
}

const PASS: ModeCode = { mode: "pass", length: 4, vertical: 0 };
const HORIZONTAL: ModeCode = { mode: "horizontal", length: 3, vertical: 0 };
const EOL_OR_BAD: ModeCode = { mode: "eol", length: 0, vertical: 0 };
const EXTENSION: ModeCode = { mode: "extension", length: 0, vertical: 0 };

function vertical(length: number, offset: number): ModeCode {
  return { mode: "vertical", length, vertical: offset };
}

const V0 = vertical(1, 0);
const VR1 = vertical(3, 1);
const VL1 = vertical(3, -1);
const VR2 = vertical(6, 2);
const VL2 = vertical(6, -2);
const VR3 = vertical(7, 3);
const VL3 = vertical(7, -3);

/** The mode a 7-bit prefix starts with. */
function modeOf(prefix: number): ModeCode {
  if (prefix & 0x40) return V0;
  const top = prefix >> 4;
  if (top === 3) return VR1;
  if (top === 2) return VL1;
  if (top === 1) return HORIZONTAL;
  if (prefix >> 3 === 1) return PASS;
  if (prefix >> 1 === 3) return VR2;
  if (prefix >> 1 === 2) return VL2;
  if (prefix === 3) return VR3;
  if (prefix === 2) return VL3;
  return prefix === 1 ? EXTENSION : EOL_OR_BAD;
}

class BitReader {
  private readonly data: Uint8Array;
  position = 0;
  readonly end: number;

  constructor(data: Uint8Array) {
    this.data = data;
    this.end = data.length * 8;
  }

  private bitAt(position: number): number {
    return ((this.data[position >> 3] ?? 0) >> (7 - (position & 7))) & 1;
  }

  /** The next `count` (1..16) bits, zero-padded past the end; does not advance. */
  peek(count: number): number {
    const byte = this.position >> 3;
    const word =
      ((this.data[byte] ?? 0) << 16) |
      ((this.data[byte + 1] ?? 0) << 8) |
      (this.data[byte + 2] ?? 0);
    return (word >>> (24 - (this.position & 7) - count)) & ((1 << count) - 1);
  }

  align(): void {
    this.position = (this.position + 7) & ~7;
  }

  /**
  Consume an end-of-line code (11 or more zeros, then a one), including any
  fill zeros before it. Leaves the position alone and returns false when the
  next bits are not one.
  */
  skipEol(): boolean {
    let cursor = this.position;
    while (cursor < this.end && this.bitAt(cursor) === 0) cursor++;
    if (cursor >= this.end || cursor - this.position < 11) return false;
    this.position = cursor + 1;
    return true;
  }
}

/** Where a 2-D line stands: the last coded pixel boundary, the colour there, and the line so far. */
interface LineState {
  a0: number;
  color: number;
  /** Index into the reference line to start looking for b1 from. */
  hint: number;
  count: number;
}

class FaxDecoder {
  private readonly reader: BitReader;
  private readonly width: number;
  private readonly runs: [Uint16Array, Uint16Array];
  // Changing elements of the line being decoded and of the one above it, each
  // followed by three `width` sentinels so "the next changing element" always exists.
  private reference: Int32Array;
  private current: Int32Array;
  private referenceCount = 0;

  constructor(data: Uint8Array, width: number) {
    this.reader = new BitReader(data);
    this.width = width;
    this.runs = runTables();
    this.reference = new Int32Array(width + 8).fill(width);
    this.current = new Int32Array(width + 8);
  }

  private lineG3(hadEol: boolean, twoDimensional: boolean): number {
    if (!twoDimensional) return this.line1D();
    if (!hadEol) throw corrupt("a two-dimensional line has no end-of-line code before it");
    // The tag bit after an EOL: 1 = this line is 1-D, 0 = coded against the line above.
    const oneDimensional = this.reader.peek(1) === 1;
    this.reader.position += 1;
    return oneDimensional ? this.line1D() : this.line2D();
  }

  private readRun(color: number): number {
    const { reader, width } = this;
    const table = this.runs[color] ?? this.runs[0];
    let total = 0;
    for (;;) {
      if (reader.position >= reader.end) throw corrupt("data ends in the middle of a row");
      const entry = table[reader.peek(LOOKUP_BITS)] ?? 0;
      if (entry === 0) throw corrupt("a run code is in no table");
      reader.position += entry & 15;
      const run = entry >> 4;
      total += run;
      if (total > width) throw corrupt("a run is longer than the row");
      if (run < 64) return total;
    }
  }

  /** One-dimensional line: alternating runs, white first, until the row is full. */
  private line1D(): number {
    let count = 0;
    let position = 0;
    let color = 0;
    while (position < this.width) {
      position += this.readRun(color);
      this.current[count++] = position;
      color ^= 1;
    }
    return count;
  }

  /** Two-dimensional line, coded against the reference line. */
  private line2D(): number {
    const state: LineState = { a0: -1, color: 0, hint: 0, count: 0 };
    while (state.a0 < this.width) this.step(state);
    return state.count;
  }

  private push(state: LineState, position: number): void {
    if (
      position > this.width ||
      position < Math.max(state.a0, 0) ||
      state.count >= this.width + 4
    ) {
      throw corrupt("a code puts a changing element outside the row");
    }
    this.current[state.count++] = position;
  }

  /** Read one 2-D code and apply it. */
  private step(state: LineState): void {
    const { reader, width } = this;
    if (reader.position >= reader.end) throw corrupt("data ends in the middle of a row");
    const code = modeOf(reader.peek(7));
    if (code.mode === "eol") throw corrupt("an end-of-line code where the row is not finished");
    if (code.mode === "extension") {
      throw new RenderError(
        "unsupported_compression",
        "CCITT uncompressed-mode codes are not supported",
      );
    }
    reader.position += code.length;
    const b1Index = this.findB1(state);
    if (code.mode === "pass") {
      state.a0 = this.reference[b1Index + 1] ?? width;
    } else if (code.mode === "horizontal") {
      const start = Math.max(state.a0, 0);
      const first = this.readRun(state.color);
      const second = this.readRun(state.color ^ 1);
      if (start + first + second > width) throw corrupt("a horizontal code runs past the row");
      this.push(state, start + first);
      this.push(state, start + first + second);
      state.a0 = start + first + second;
    } else {
      const a1 = (this.reference[b1Index] ?? width) + code.vertical;
      this.push(state, a1);
      state.a0 = a1;
      state.color ^= 1;
    }
  }

  /**
  Index of b1: the first changing element right of a0 that turns away from the
  current colour (even index = to black, odd = to white); b2 is the next one.
  */
  private findB1(state: LineState): number {
    const { reference, referenceCount } = this;
    let index = Math.min(state.hint, referenceCount);
    while (index > 0 && (reference[index - 1] ?? 0) > state.a0) index--;
    while (index < referenceCount && (reference[index] ?? 0) <= state.a0) index++;
    if ((index & 1) !== state.color) index++;
    state.hint = index;
    return index;
  }

  /** Decode one line (by `kind`), paint it into `out` at `base`, and make it the reference line. */
  line(params: CcittParams, out: Uint8Array, base: number): void {
    const { reader } = this;
    let count: number;
    if (params.kind === "g4") {
      count = this.line2D();
    } else {
      if (params.kind === "rle") reader.align();
      count = this.lineG3(reader.skipEol(), params.kind === "g3" && params.twoDimensional);
    }
    if (reader.position > reader.end) throw corrupt("data ends in the middle of a row");
    // Paint: even-index entries start a black run, odd-index entries end it.
    for (let index = 0; index < count; index += 2) {
      const from = this.current[index] ?? this.width;
      const to = index + 1 < count ? (this.current[index + 1] ?? this.width) : this.width;
      fillBits(out, base, from, to);
    }
    const finished = this.current;
    this.current = this.reference;
    this.reference = finished;
    this.referenceCount = count;
    this.reference.fill(this.width, count, count + 3);
  }
}

/** Decode `rows` rows of `width` pixels; the result is packed 1-bit rows, black = 1. */
export function decodeCcitt(data: Uint8Array, params: CcittParams, into?: Uint8Array): Uint8Array {
  const rowBytes = (params.width + 7) >> 3;
  // Black runs are set into an all-white page, so a reused buffer starts cleared.
  const out =
    into === undefined
      ? new Uint8Array(rowBytes * params.rows)
      : into.subarray(0, rowBytes * params.rows).fill(0);
  const decoder = new FaxDecoder(data, params.width);
  for (let y = 0; y < params.rows; y++) decoder.line(params, out, y * rowBytes);
  return out;
}

/** Set pixels `from` (inclusive) to `to` (exclusive) of the packed row starting at byte `base`. */
function fillBits(out: Uint8Array, base: number, from: number, to: number): void {
  let position = from;
  while (position < to && (position & 7) !== 0) {
    out[base + (position >> 3)] = (out[base + (position >> 3)] ?? 0) | (0x80 >> (position & 7));
    position++;
  }
  while (position + 8 <= to) {
    out[base + (position >> 3)] = 0xff;
    position += 8;
  }
  while (position < to) {
    out[base + (position >> 3)] = (out[base + (position >> 3)] ?? 0) | (0x80 >> (position & 7));
    position++;
  }
}
