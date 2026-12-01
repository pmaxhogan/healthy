/**
The one error type this module throws.

A caller (an MCP tool) turns a document it cannot render into a sentence for a
model, so every failure here is a typed `RenderError` with a stable `code` it
can switch on, never a raw library exception and never a partial image. The
`message` is for a log: it names the structural fact (a tag, a size, a count)
and never carries a byte of the document's content.
*/

export type RenderErrorCode =
  /** The bytes are not a format this module reads (not TIFF, not PDF). */
  | "unsupported_format"
  /** A TIFF compression scheme this decoder does not implement (JPEG, JBIG, old-style LZW...). */
  | "unsupported_compression"
  /** A TIFF layout this decoder does not implement (tiles, planar data, CMYK, floats...). */
  | "unsupported_feature"
  /** The bytes claim to be a supported format and are damaged: truncated, looped, out of range. */
  | "corrupt"
  /** The page declares a size past the safety bound; refused before any allocation. */
  | "too_large"
  /** A page index past the end of the document. */
  | "page_out_of_range"
  /** A caller option outside its range. */
  | "bad_option"
  /** The PDF reader failed in a way that is not the document's fault. */
  | "internal";

export class RenderError extends Error {
  readonly code: RenderErrorCode;

  constructor(code: RenderErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RenderError";
    this.code = code;
  }
}

/** True for a `RenderError`, which is what a caller catches. */
export function isRenderError(error: unknown): error is RenderError {
  return error instanceof RenderError;
}
