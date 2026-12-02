/**
What a portal document's answer IS, decided from its bytes, and the stable code
for a fetch that failed: the pure half of `portal-document-fetch.ts`, with no
storage and no portal behind it.

Only a TIFF, a PDF, an image a model can view or -- for a letter, or a document
the portal's list names as HTML -- a web page is ever stored. The type the
portal reported and the extension never decide what a file is; the extension
decides one thing only, whether a web page may be the document.
*/

import { isAppError } from "../lib/errors.ts";

import { loadRender } from "./render-lazy.ts";

import type { PortalDocumentContent, PortalDocumentKind } from "../ehr/mychart/index.ts";

/** What a stored or fetched file is, by its bytes. `html` only ever by the rule above. */
export type DocumentFileKind = "tiff" | "pdf" | "png" | "jpeg" | "gif" | "webp" | "html";

/** The kinds stored and served as they are; `html` is decided separately. */
const SERVED_KINDS: ReadonlySet<string> = new Set(["tiff", "pdf", "png", "jpeg", "gif", "webp"]);

/** Extensions whose file is a web page by the portal's own naming. */
const HTML_EXTENSIONS: ReadonlySet<string> = new Set(["HTML", "HTM"]);

/**
The fetch failures with a code of their own, from the client's `portal_*` codes
and its `portal_parse_failed` reasons. Anything else is `document_unavailable`
(a parse failure) or `internal`.
*/
const PASSED_THROUGH: ReadonlySet<string> = new Set([
  "portal_session_expired",
  "portal_unreachable",
  "portal_bot_blocked",
  "portal_redirected_offsite",
  "portal_insecure_redirect",
]);

/** The stable code for a thrown fetch failure. */
export function fetchFailureCode(error: unknown): string {
  if (!isAppError(error)) return "internal";
  // A dead session can also land on the code page or the OpenID hand-off.
  if (error.code === "portal_2fa_required") return "portal_session_expired";
  if (PASSED_THROUGH.has(error.code)) return error.code;
  // `openPortalSession`: the account is not ready, which no fetch can change.
  if (error.code === "conflict") return "portal_not_signed_in";
  if (error.code !== "portal_parse_failed") return "internal";
  return error.details?.reason === "handle_stale" ? "handle_stale" : "document_unavailable";
}

/** A body that starts like markup, after any byte-order mark and whitespace. */
function looksLikeMarkup(bytes: Uint8Array): boolean {
  const head = new TextDecoder()
    .decode(bytes.subarray(0, 512))
    .replace(/^\u{FEFF}/u, "")
    .trimStart();
  return head.startsWith("<");
}

/**
What one answer is, from its bytes: the bytes to store and their kind, or the
stable code it is refused with. `extension` is the file type the portal's list
named, used for one thing only: whether a web page may be the document.
*/
export async function judgeContent(
  content: PortalDocumentContent,
  documentKind: PortalDocumentKind,
  extension = "",
): Promise<{ bytes: Uint8Array; kind: DocumentFileKind } | { code: string }> {
  const htmlExpected = documentKind === "letter" || HTML_EXTENSIONS.has(extension.toUpperCase());
  if (content.form === "text") {
    // The client returns text only for a letter's body or an HTML document
    // served at its own URL; anything else never reaches here.
    const bytes = new TextEncoder().encode(content.text);
    return htmlExpected && bytes.length > 0
      ? { bytes, kind: "html" }
      : { code: "document_unavailable" };
  }
  const render = await loadRender();
  const { kind } = render.inspectDocument(content.bytes);
  if (SERVED_KINDS.has(kind)) return { bytes: content.bytes, kind: kind as DocumentFileKind };
  return htmlExpected && looksLikeMarkup(content.bytes)
    ? { bytes: content.bytes, kind: "html" }
    : { code: "document_unsupported_format" };
}

/** A stored file's kind: by its bytes, and a web page when it is none of the others. */
export async function storedKind(bytes: Uint8Array): Promise<DocumentFileKind> {
  const render = await loadRender();
  const { kind } = render.inspectDocument(bytes);
  return SERVED_KINDS.has(kind) ? (kind as DocumentFileKind) : "html";
}
