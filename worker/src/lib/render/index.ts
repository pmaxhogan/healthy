/**
Document page rendering: turn a document's bytes into something an assistant
can read. TIFF pages become PNG images, PDF pages become text. A library only:
no network, no storage, no portal code, so it runs in workerd and in plain Node
alike. Every failure is a typed `RenderError`.

The PDF reader is imported lazily (see `pdf.ts`); nothing here evaluates it
until `pdfPageCount` or `extractPdfText` is called.
*/

export { isRenderError, RenderError } from "./errors.ts";
export type { RenderErrorCode } from "./errors.ts";
export { inspectDocument } from "./inspect.ts";
export type { DocumentInspection, DocumentKind } from "./inspect.ts";
export { extractPdfText, pdfPageCount } from "./pdf.ts";
export type {
  PdfDocumentReason,
  PdfPageReason,
  PdfPageText,
  PdfTextOptions,
  PdfTextResult,
} from "./pdf.ts";
export { renderTiffPage, tiffPageCount } from "./tiff/decode.ts";
export type { RenderedTiffPage, TiffRenderOptions } from "./tiff/decode.ts";
