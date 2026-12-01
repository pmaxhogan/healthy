/**
Text out of a PDF's text layer, through `unpdf` (a serverless build of PDF.js:
no worker thread, no canvas, no `eval`, runs in workerd).

The reader is loaded on first use with a dynamic import, so the Worker's cold
start, and every request that never touches a PDF, do not pay to evaluate it.

Only text is extracted. Turning a PDF page into an image needs a rasteriser, and
a Worker has no canvas: that would take either a WebAssembly PDF renderer
(PDFium or MuPDF compiled to wasm, several MB each and a render CPU budget of
their own) or Cloudflare Browser Rendering, neither of which this module takes
on. A page with no text layer (a scan wrapped in a PDF) is reported as such, so
the caller can say that its content cannot be read here.
*/

import { RenderError } from "./errors.ts";

import type { PDFDocumentProxy } from "unpdf/pdfjs";

export type PdfPageReason = "no_text_layer";
export type PdfDocumentReason = "encrypted";

export interface PdfPageText {
  /** 0-based page index. */
  index: number;
  text: string;
  hasText: boolean;
  /** Why `hasText` is false. */
  reason?: PdfPageReason;
}

export interface PdfTextResult {
  /** Pages in the document, when it could be opened. */
  pageCount?: number;
  pages: PdfPageText[];
  /** Set instead of `pages` when the document cannot be read at all. */
  reason?: PdfDocumentReason;
}

export interface PdfTextOptions {
  /** 0-based page indexes to read; default every page. */
  pages?: number[];
}

type Unpdf = typeof import("unpdf");

/** The reader, imported on first use; the runtime caches the module after that. */
async function loadReader(): Promise<Unpdf> {
  try {
    return await import("unpdf");
  } catch (error) {
    throw new RenderError("internal", "the PDF reader could not be loaded", { cause: error });
  }
}

/** Named by class, as the reader reports them: a password failure is not a damaged file. */
function failureOf(error: unknown): RenderError {
  const name = error instanceof Error ? error.name : "";
  if (["InvalidPDFException", "FormatError", "MissingPDFException"].includes(name)) {
    return new RenderError("corrupt", `PDF: the file is not a readable PDF (${name})`, {
      cause: error,
    });
  }
  return new RenderError("internal", `PDF: the reader failed (${name || "unknown error"})`, {
    cause: error,
  });
}

function isPasswordFailure(error: unknown): boolean {
  return error instanceof Error && error.name === "PasswordException";
}

/**
Open the document. The reader takes ownership of the buffer it is given, so it
gets a copy and the caller's bytes stay usable.
*/
async function open(bytes: Uint8Array): Promise<PDFDocumentProxy | "encrypted"> {
  const unpdf = await loadReader();
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  try {
    return await unpdf.getDocumentProxy(copy);
  } catch (error) {
    if (isPasswordFailure(error)) return "encrypted";
    throw failureOf(error);
  }
}

async function close(document: PDFDocumentProxy): Promise<void> {
  try {
    await document.loadingTask.destroy();
  } catch {
    // Nothing useful to do if the reader's own teardown fails.
  }
}

/** Number of pages, or undefined for a document that needs a password. */
export async function pdfPageCount(bytes: Uint8Array): Promise<number | undefined> {
  const document = await open(bytes);
  if (document === "encrypted") return undefined;
  try {
    return document.numPages;
  } finally {
    await close(document);
  }
}

async function pageText(document: PDFDocumentProxy, index: number): Promise<PdfPageText> {
  try {
    const page = await document.getPage(index + 1);
    const content = await page.getTextContent();
    let text = "";
    for (const item of content.items) {
      if ("str" in item) text += item.str + (item.hasEOL ? "\n" : "");
    }
    const hasText = text.trim().length > 0;
    return hasText
      ? { index, text, hasText }
      : { index, text: "", hasText: false, reason: "no_text_layer" };
  } catch (error) {
    throw failureOf(error);
  }
}

/** Text of the requested pages (default all), in page order. */
export async function extractPdfText(
  bytes: Uint8Array,
  options: PdfTextOptions = {},
): Promise<PdfTextResult> {
  const document = await open(bytes);
  if (document === "encrypted") return { pages: [], reason: "encrypted" };
  try {
    const pageCount = document.numPages;
    const wanted = options.pages ?? Array.from({ length: pageCount }, (_, index) => index);
    const pages: PdfPageText[] = [];
    for (const index of wanted) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= pageCount) {
        throw new RenderError(
          "page_out_of_range",
          `page ${String(index)} of a ${String(pageCount)}-page PDF`,
        );
      }
      pages.push(await pageText(document, index));
    }
    return { pageCount, pages };
  } finally {
    await close(document);
  }
}
