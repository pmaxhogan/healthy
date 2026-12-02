/**
zlib in and out through the platform's `CompressionStream` / `DecompressionStream`
("deflate" is the zlib container, which is what both a PNG's IDAT and a TIFF's
Deflate compression (8 and 32946) are). Present in workerd and in Node, so the
same code runs under the unit suite and in the Worker, with nothing bundled.
*/

import { RenderError } from "./errors.ts";

/**
The bytes typed for a stream. A stream only ever reads them, so a view of the
caller's file is passed as it is: copying a strip's compressed bytes (up to the
file's size) only to satisfy a type would be a second copy of them in memory.
*/
function streamable(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) return bytes as Uint8Array<ArrayBuffer>;
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

/** Everything a stream yields, joined once. */
async function drain(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  return join(chunks, total);
}

/** The chunks as one buffer. */
export function join(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** The bytes as a one-chunk stream. */
function sourceOf(bytes: Uint8Array): ReadableStream<Uint8Array<ArrayBuffer>> {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(streamable(bytes));
      controller.close();
    },
  });
}

/** zlib-compress `bytes` (default level; the encoder in this module measures, it does not tune). */
export async function deflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  return drain(sourceOf(bytes).pipeThrough(new CompressionStream("deflate")));
}

/**
A zlib compressor fed in pieces: the caller writes bands as it makes them and
never holds the whole uncompressed input, only the compressed output (as chunks,
which `finish` returns unjoined so the caller can place them once).
*/
export interface Deflater {
  /** Feed the next piece; a piece is not modified or kept by this module after the call resolves. */
  write(piece: Uint8Array<ArrayBuffer>): Promise<void>;
  /** Close the input and return the compressed output as chunks, with their total length. */
  finish(): Promise<{ chunks: Uint8Array[]; length: number }>;
}

export function startDeflate(): Deflater {
  const transform = new CompressionStream("deflate");
  const writer = transform.writable.getWriter();
  const reader = transform.readable.getReader();
  // Read while writing: a transform whose output nobody reads stops accepting input.
  const collected = (async () => {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { chunks, length };
      chunks.push(value);
      length += value.length;
    }
  })();
  // A failure surfaces from `write` or `finish`; without this it would also be reported as unhandled.
  void (async () => {
    try {
      await collected;
    } catch {
      // Reported by `write` or `finish`.
    }
  })();
  return {
    async write(piece) {
      await writer.write(piece);
    },
    async finish() {
      await writer.close();
      return collected;
    },
  };
}

/**
Inflate `data` into exactly `expected` bytes.

The output buffer is allocated at the size the caller computed from the page's
own header, and a stream that tries to produce more is cancelled the moment it
does: a hostile strip that inflates a few kilobytes into gigabytes (a
decompression bomb) never gets to allocate more than the page is declared to
hold. Fewer bytes than declared is a truncated strip and is refused too: this
module never hands back a partly decoded page.
*/
export async function inflateExact(data: Uint8Array, expected: number): Promise<Uint8Array> {
  const out = new Uint8Array(expected);
  let used = 0;
  const reader = sourceOf(data).pipeThrough(new DecompressionStream("deflate")).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.length > expected) {
        throw new RenderError("corrupt", "deflate data inflates past the size the page declares");
      }
      out.set(value, used);
      used += value.length;
    }
  } catch (error) {
    if (error instanceof RenderError) throw error;
    // Some writers pad a stream; a decoder error after every declared byte
    // arrived loses nothing.
    if (used !== expected) {
      throw new RenderError("corrupt", "deflate data is not a valid zlib stream", {
        cause: error,
      });
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Cancelling a stream that already ended or errored has nothing to cancel.
    }
  }
  if (used !== expected) {
    throw new RenderError(
      "corrupt",
      `deflate data ends early (${String(used)} of ${String(expected)} bytes)`,
    );
  }
  return out;
}
