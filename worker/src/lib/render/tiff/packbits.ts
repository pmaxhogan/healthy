/**
PackBits (compression 32773): a signed count byte, then either that many plus
one literal bytes (0..127), one byte repeated 1 - count times (-127..-1), or
nothing at all (-128). Decoded into a buffer of exactly the size the page
declares; a stream that would overrun it, or end before filling it, is refused.
`into`, when given, is reused from strip to strip: every byte of the first `expected` is written.
*/

import { RenderError } from "../errors.ts";

export function packBitsDecode(data: Uint8Array, expected: number, into?: Uint8Array): Uint8Array {
  const out = into === undefined ? new Uint8Array(expected) : into.subarray(0, expected);
  let written = 0;
  let input = 0;
  while (written < expected) {
    if (input >= data.length) {
      throw new RenderError(
        "corrupt",
        `PackBits data ends early (${String(written)} of ${String(expected)} bytes)`,
      );
    }
    const count = ((data[input++] ?? 0) << 24) >> 24;
    if (count >= 0) {
      const run = count + 1;
      if (written + run > expected || input + run > data.length) {
        throw new RenderError("corrupt", "PackBits literal run overruns the strip");
      }
      out.set(data.subarray(input, input + run), written);
      input += run;
      written += run;
    } else if (count !== -128) {
      const run = 1 - count;
      if (written + run > expected || input >= data.length) {
        throw new RenderError("corrupt", "PackBits repeat run overruns the strip");
      }
      out.fill(data[input++] ?? 0, written, written + run);
      written += run;
    }
  }
  return out;
}
