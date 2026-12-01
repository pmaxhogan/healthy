import { describe, expect, it } from "vitest";

import { inspectDocument } from "../../../../src/lib/render/index.ts";

import { examplePdf } from "./pdf-writer.ts";
import { grayPattern, writeTiff } from "./tiff-writer.ts";

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.codePointAt(0) ?? 0);

describe("inspectDocument", () => {
  it("names a TIFF by its magic bytes, in both byte orders, and counts its pages", async () => {
    const page = { width: 4, height: 4, data: grayPattern(4, 4), photometric: 1, bitsPerSample: 8 };
    for (const bigEndian of [false, true]) {
      const bytes = await writeTiff([page, page, page], { bigEndian });
      expect(inspectDocument(bytes)).toEqual({ kind: "tiff", pageCount: 3 });
    }
  });

  it("names a TIFF whose structure is damaged without a page count", async () => {
    const page = { width: 4, height: 4, data: grayPattern(4, 4), photometric: 1, bitsPerSample: 8 };
    const bytes = await writeTiff([page]);
    expect(inspectDocument(bytes.subarray(0, 12))).toEqual({ kind: "tiff" });
    // BigTIFF is recognised, and has no page count here.
    const big = Uint8Array.of(0x4d, 0x4d, 0x00, 0x2b, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    expect(inspectDocument(big)).toEqual({ kind: "tiff" });
  });

  it("names a PDF, including one with junk before the header", async () => {
    const pdf = await examplePdf();
    expect(inspectDocument(pdf)).toEqual({ kind: "pdf" });
    const shifted = new Uint8Array(pdf.length + 20);
    shifted.set(pdf, 20);
    expect(inspectDocument(shifted)).toEqual({ kind: "pdf" });
    // Not a PDF: the marker is far past the first kilobyte.
    const late = new Uint8Array(3000);
    late.set(pdf.subarray(0, 100), 2000);
    expect(inspectDocument(late).kind).toBe("unknown");
  });

  it.each([
    ["png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]],
    ["jpeg", [0xff, 0xd8, 0xff, 0xe0, 0, 0]],
    ["gif", [...ascii("GIF89a"), 1, 0]],
    ["gif", [...ascii("GIF87a"), 1, 0]],
    ["webp", [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8 ")]],
  ] as const)("names %s", (kind, bytes) => {
    expect(inspectDocument(Uint8Array.from(bytes))).toEqual({ kind });
  });

  it.each([
    ["empty", new Uint8Array(0)],
    ["text", ascii("just some words")],
    ["a WAV file", Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WAVEfmt ")])],
    ["a truncated signature", Uint8Array.of(0x89, 0x50)],
  ])("calls %s unknown", (_name, bytes) => {
    expect(inspectDocument(bytes)).toEqual({ kind: "unknown" });
  });

  it("never trusts the content type: the bytes decide, and a disagreeing hint is flagged", async () => {
    const pdf = await examplePdf();
    expect(inspectDocument(pdf, "image/tiff")).toEqual({ kind: "pdf", hintMismatch: true });
    expect(inspectDocument(pdf, "application/pdf; charset=binary")).toEqual({ kind: "pdf" });
    expect(inspectDocument(ascii("not a document"), "application/pdf")).toEqual({
      kind: "unknown",
      hintMismatch: true,
    });
    expect(inspectDocument(ascii("not a document"), "text/plain")).toEqual({ kind: "unknown" });
  });
});
