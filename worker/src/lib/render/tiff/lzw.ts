/**
TIFF LZW (compression 5), the MSB-first variant every current writer emits.

Codes start 9 bits wide and widen one code *early* (when the next free table
index reaches 511, 1023, 2047), 256 clears the table and 257 ends the data.
Each strip is its own stream. The table is three flat arrays (parent code,
last byte, first byte, length), and a code's string is written straight into
the output from its end, so there is no stack and no per-code allocation.

The output is a buffer of exactly the size the page's header promises, and a
stream that would write past it is refused, so a hostile strip cannot expand
into memory the page was not declared to need.

The older LSB-first "compat" LZW (a stream that begins with the bytes
00 01, never 80 00) is refused with a typed error instead of being decoded as
garbage.
*/

import { RenderError } from "../errors.ts";

const CLEAR = 256;
const EOI = 257;
const FIRST_FREE = 258;
const TABLE_SIZE = 4096;

/** The string table: each entry is its parent code plus one byte, with its first byte and length cached. */
class CodeTable {
  private readonly parent = new Uint16Array(TABLE_SIZE);
  private readonly last = new Uint8Array(TABLE_SIZE);
  private readonly first = new Uint8Array(TABLE_SIZE);
  private readonly length = new Uint16Array(TABLE_SIZE);
  next = FIRST_FREE;
  width = 9;

  constructor() {
    for (let code = 0; code < 256; code++) {
      this.last[code] = code;
      this.first[code] = code;
      this.length[code] = 1;
    }
  }

  reset(): void {
    this.next = FIRST_FREE;
    this.width = 9;
  }

  /** Whether `code` can be decoded now: a known entry, or the one about to be added. */
  accepts(code: number): boolean {
    return code < this.next || (code === this.next && this.next < TABLE_SIZE);
  }

  /**
  Add the entry the code `code` completes: the previous string plus the first
  byte of the current one (for the one code not yet in the table, that is the
  previous string's own first byte), then widen the codes one entry early.
  */
  add(previous: number, code: number): void {
    if (this.next < TABLE_SIZE) {
      const firstOfPrevious = this.first[previous] ?? 0;
      this.parent[this.next] = previous;
      this.last[this.next] = code === this.next ? firstOfPrevious : (this.first[code] ?? 0);
      this.first[this.next] = firstOfPrevious;
      this.length[this.next] = (this.length[previous] ?? 0) + 1;
      this.next++;
    }
    if (this.next >= 511 && this.width === 9) this.width = 10;
    else if (this.next >= 1023 && this.width === 10) this.width = 11;
    else if (this.next >= 2047 && this.width === 11) this.width = 12;
  }

  /** Write `code`'s string into `out` at `at`; returns its length. */
  write(code: number, out: Uint8Array, at: number): number {
    const size = this.length[code] ?? 0;
    if (at + size > out.length) {
      throw new RenderError("corrupt", "LZW data decodes past the size the page declares");
    }
    let cursor = code;
    for (let index = size - 1; index >= 0; index--) {
      out[at + index] = this.last[cursor] ?? 0;
      cursor = this.parent[cursor] ?? 0;
    }
    return size;
  }
}

/** MSB-first variable-width code reader. */
class CodeReader {
  private readonly data: Uint8Array;
  private input = 0;
  private bits = 0;
  private accumulator = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  /** The next `width`-bit code, or -1 when the data has run out. */
  read(width: number): number {
    while (this.bits < width) {
      if (this.input >= this.data.length) return -1;
      this.accumulator = ((this.accumulator << 8) | (this.data[this.input++] ?? 0)) >>> 0;
      this.bits += 8;
    }
    const code = (this.accumulator >>> (this.bits - width)) & ((1 << width) - 1);
    this.bits -= width;
    this.accumulator &= (1 << this.bits) - 1;
    return code;
  }
}

/** Decode one non-control code into `out` at `at`; returns the bytes written. */
function expand(
  table: CodeTable,
  code: number,
  previous: number,
  out: Uint8Array,
  at: number,
): number {
  if (previous === -1) {
    if (code >= CLEAR) throw new RenderError("corrupt", "LZW stream starts with a table code");
    return table.write(code, out, at);
  }
  if (!table.accepts(code)) {
    throw new RenderError("corrupt", "LZW code refers to a table entry that does not exist");
  }
  table.add(previous, code);
  return table.write(code, out, at);
}

function endedEarly(written: number, expected: number): RenderError {
  return new RenderError(
    "corrupt",
    `LZW data ends early (${String(written)} of ${String(expected)} bytes)`,
  );
}

/**
Decode into `into` (at least `expected` bytes, reused from strip to strip: every byte
of the first `expected` is written or the strip is refused) or into a new buffer.
*/
export function lzwDecode(data: Uint8Array, expected: number, into?: Uint8Array): Uint8Array {
  if (data.length >= 2 && data[0] === 0 && ((data[1] ?? 0) & 1) === 1) {
    throw new RenderError(
      "unsupported_compression",
      "old-style (LSB-first) LZW is not supported; this strip is not MSB-first LZW",
    );
  }
  const out = into === undefined ? new Uint8Array(expected) : into.subarray(0, expected);
  const table = new CodeTable();
  const reader = new CodeReader(data);
  let written = 0;
  let previous = -1;
  while (written < expected) {
    const code = reader.read(table.width);
    if (code === EOI) break;
    if (code === -1) throw endedEarly(written, expected);
    if (code === CLEAR) {
      table.reset();
      previous = -1;
    } else {
      written += expand(table, code, previous, out, written);
      previous = code;
    }
  }
  if (written !== expected) throw endedEarly(written, expected);
  return out;
}
