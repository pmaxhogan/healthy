/**
A test-side PDF writer: a minimal valid document of invented ASCII text, with a
real cross-reference table, optionally Flate-compressed content streams, a page
with no text at all (what a scan wrapped in a PDF looks like to a text reader)
and a Type 1 standard font. Nothing but synthetic strings.
*/

import { zlibEncode } from "./tiff-writer.ts";

export interface TestPdfPage {
  /** Lines of text, drawn top to bottom; empty for a page with no text layer. */
  lines: string[];
  /** Compress the content stream with Flate. */
  flate?: boolean;
}

const encoder = new TextEncoder();

function escapeText(text: string): string {
  return text
    .replaceAll("\\", String.raw`\\`)
    .replaceAll("(", String.raw`\(`)
    .replaceAll(")", String.raw`\)`);
}

function contentOf(lines: string[]): string {
  if (lines.length === 0) return "q Q";
  const drawn = lines.map(
    (line, index) => `${index === 0 ? "" : "0 -16 Td "}(${escapeText(line)}) Tj`,
  );
  return `BT /F1 12 Tf 72 700 Td ${drawn.join(" ")} ET`;
}

/** Serialise `pages` as one PDF 1.4 file. */
export async function writePdf(pages: TestPdfPage[]): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const add = (chunk: Uint8Array | string): void => {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (number: number, body: Uint8Array | string, stream?: Uint8Array): void => {
    offsets[number] = length;
    add(`${String(number)} 0 obj\n`);
    add(body);
    if (stream !== undefined) {
      add("\nstream\n");
      add(stream);
      add("\nendstream");
    }
    add("\nendobj\n");
  };

  add("%PDF-1.4\n");
  const kids = pages.map((_, index) => `${String(4 + index * 2)} 0 R`).join(" ");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Kids [${kids}] /Count ${String(pages.length)} >>`);
  object(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (const [index, page] of pages.entries()) {
    const pageNumber = 4 + index * 2;
    const content = encoder.encode(contentOf(page.lines));
    object(
      pageNumber,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${String(pageNumber + 1)} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
    if (page.flate === true) {
      const packed = await zlibEncode(content);
      object(pageNumber + 1, `<< /Filter /FlateDecode /Length ${String(packed.length)} >>`, packed);
    } else {
      object(pageNumber + 1, `<< /Length ${String(content.length)} >>`, content);
    }
  }
  const objectCount = 4 + pages.length * 2;
  const xref = length;
  add(`xref\n0 ${String(objectCount)}\n0000000000 65535 f \n`);
  for (let number = 1; number < objectCount; number++) {
    add(`${String(offsets[number] ?? 0).padStart(10, "0")} 00000 n \n`);
  }
  add(
    `trailer\n<< /Size ${String(objectCount)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`,
  );

  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The two-page document the tests use: one plain stream, one Flate, plus an optional blank third page. */
export async function examplePdf(options: { withBlankPage?: boolean } = {}): Promise<Uint8Array> {
  const pages: TestPdfPage[] = [
    { lines: ["Example page one"] },
    { lines: ["Example page two", "Second line of page two"], flate: true },
  ];
  if (options.withBlankPage === true) pages.push({ lines: [] });
  return writePdf(pages);
}
