/**
A PDF's text layer, as the two document tools hand it to a model.

The only place the PDF reader is asked for anything on behalf of a tool, and so
the only place `render-lazy.ts` is awaited for it: a PDF is read here, page by
page, and every page the caller asked for comes back behind a one-line marker
(`pdfPageMarker`) in one `text`, with a small summary per page beside it. One
`text` rather than a text per page, so an owner's rule on `text` withholds a
PDF's words exactly as it withholds a note's.

Throws the library's typed `RenderError` for a file it cannot read (the caller
maps it with `renderToolCode`); an encrypted document is an answer, not an
error, and so is a PDF with no text layer.
*/

import { pdfPageMarker } from "./document-text.ts";
import { loadRender } from "./render-lazy.ts";

import type { PdfDocumentText, PdfPageSummary } from "./document-text.ts";

/**
Read a PDF's text. `pages` are 1-based page numbers, in the order wanted; absent
means every page. An unknown page is a `page_out_of_range` `RenderError`.
*/
export async function readPdfText(bytes: Uint8Array, pages?: number[]): Promise<PdfDocumentText> {
  const render = await loadRender();
  const result = await render.extractPdfText(
    bytes,
    pages === undefined ? {} : { pages: pages.map((page) => page - 1) },
  );
  if (result.reason === "encrypted") return { pages: [], text: "", code: "encrypted" };

  const pageCount = result.pageCount ?? result.pages.length;
  const summaries: PdfPageSummary[] = [];
  const sections: string[] = [];
  for (const read of result.pages) {
    const body = read.text.trim();
    const page = read.index + 1;
    summaries.push({
      page,
      chars: body.length,
      hasText: read.hasText,
      ...(!read.hasText && { code: "no_text_layer" as const }),
    });
    sections.push(`${pdfPageMarker(page, pageCount)}\n${body}`);
  }
  const anyText = summaries.some((summary) => summary.hasText);
  return {
    pageCount,
    pages: summaries,
    // With no words anywhere, a column of markers would only look like content.
    text: anyText ? sections.join("\n\n") : "",
    ...(!anyText && summaries.length > 0 && { code: "no_text_layer" as const }),
  };
}
