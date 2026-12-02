/**
What a failed document render is called outside the render library.

The library throws a typed `RenderError`; a tool never shows a model that
error's message (it names a structural fact of the file and is for a log) but one
of these stable codes and a fixed sentence. Pure, so both document tools and
their tests share one mapping.
*/

import { isRenderError } from "../lib/render/errors.ts";

/** The codes a render failure can carry, as a tool error code or a warning. */
export type RenderToolCode =
  | "document_unsupported_format"
  | "document_too_large"
  | "document_corrupt"
  | "document_render_failed"
  | "invalid_page";

/** The code for any error thrown while rendering; an unknown error is a render failure. */
export function renderToolCode(error: unknown): RenderToolCode {
  if (!isRenderError(error)) return "document_render_failed";
  switch (error.code) {
    case "unsupported_format":
    case "unsupported_compression":
    case "unsupported_feature": {
      return "document_unsupported_format";
    }
    case "too_large": {
      return "document_too_large";
    }
    case "corrupt": {
      return "document_corrupt";
    }
    case "page_out_of_range": {
      return "invalid_page";
    }
    case "bad_option":
    case "internal": {
      return "document_render_failed";
    }
  }
}

/** One fixed sentence per code, for an item's `note`. Nothing from the file or the library. */
export const RENDER_NOTES: Readonly<Record<RenderToolCode, string>> = {
  document_unsupported_format:
    "This file is in a layout this server cannot read (an unusual TIFF compression or " +
    "colour layout, or a type that is not a document). Its type and size are all it can report.",
  document_too_large:
    "This file's page is larger than this server can safely decode, so it was not rendered.",
  document_corrupt:
    "This file is damaged (truncated or internally inconsistent), so it could not be read.",
  document_render_failed:
    "Reading this file failed on the server's side, not in the file. Repeating the call " +
    "is not expected to help; report it.",
  invalid_page: "That page does not exist in this file.",
};
