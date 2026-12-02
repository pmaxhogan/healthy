/**
What a document's bytes are, by their magic numbers.

The content type a portal reported is a hint and nothing more (a scan served as
`application/pdf` that is a TIFF is routine), so `kind` comes from the bytes
alone. Synchronous and dependency-free on purpose: it runs on every attachment
and must not drag a PDF reader or a TIFF decoder into the path that only wants
to know which one to call. A PDF's page count is not read here; `pdfPageCount`
asks the PDF reader, which is the one place that can answer it correctly.
*/

import { listIfds, openTiff } from "./tiff/parse.ts";

export type DocumentKind = "tiff" | "pdf" | "png" | "jpeg" | "gif" | "webp" | "unknown";

export interface DocumentInspection {
  kind: DocumentKind;
  /** Pages, for a TIFF whose structure could be read. */
  pageCount?: number;
  /** Set when a content-type hint was given and names a different known kind than the bytes do. */
  hintMismatch?: true;
}

const HINT_KINDS: Readonly<Record<string, DocumentKind>> = {
  "application/pdf": "pdf",
  "image/tiff": "tiff",
  "image/tif": "tiff",
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function startsWith(bytes: Uint8Array, signature: readonly number[], at = 0): boolean {
  return signature.every((value, index) => bytes[at + index] === value);
}

/** PDF readers accept junk before the header, within the first kilobyte. */
function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length - 4, 1024);
  for (let index = 0; index <= limit; index++) {
    if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d], index)) return true;
  }
  return false;
}

function kindOf(bytes: Uint8Array): DocumentKind {
  // Classic TIFF, and BigTIFF: recognised so a caller can say "unsupported", not "unknown".
  if (
    startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) ||
    startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a]) ||
    startsWith(bytes, [0x49, 0x49, 0x2b, 0x00]) ||
    startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2b])
  ) {
    return "tiff";
  }
  if (hasPdfHeader(bytes)) return "pdf";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39)) {
    return "gif";
  }
  return startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
    ? "webp"
    : "unknown";
}

export function inspectDocument(bytes: Uint8Array, contentTypeHint = ""): DocumentInspection {
  const kind = kindOf(bytes);
  const result: DocumentInspection = { kind };
  if (kind === "tiff") {
    try {
      result.pageCount = listIfds(openTiff(bytes)).length;
    } catch {
      // A damaged or BigTIFF structure: still a TIFF, with no page count to offer.
    }
  }
  const hinted = HINT_KINDS[contentTypeHint.split(";", 1)[0]?.trim().toLowerCase() ?? ""];
  if (hinted !== undefined && hinted !== kind) result.hintMismatch = true;
  return result;
}
