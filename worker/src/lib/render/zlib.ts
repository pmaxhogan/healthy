/**
zlib in and out through the platform's `CompressionStream` / `DecompressionStream`
("deflate" is the zlib container, which is what both a PNG's IDAT and a TIFF's
Deflate compression (8 and 32946) are). Present in workerd and in Node, so the
same code runs under the unit suite and in the Worker, with nothing bundled.
*/

import { RenderError } from "./errors.ts";

/** A private, ArrayBuffer-backed copy: the stream types want exactly that, and a view may be a slice of a larger file. */
function owned(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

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
      controller.enqueue(owned(bytes));
      controller.close();
    },
  });
}

/** zlib-compress `bytes` (default level; the encoder in this module measures, it does not tune). */
export async function deflateZlib(bytes: Uint8Array): Promise<Uint8Array> {
  return drain(sourceOf(bytes).pipeThrough(new CompressionStream("deflate")));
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
