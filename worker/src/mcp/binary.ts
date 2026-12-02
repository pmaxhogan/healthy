/**
Fetching a clinical document body.

The only request-time path in the MCP that talks to a health system, and the
only module that imports the sync engine. Both facts are deliberate: the
dependency is isolated here so no tool can reach an organisation by accident,
and so a change to the sync engine's contract fails to compile in exactly one
place.

Why documents are special. Epic meters `DocumentReference` content: an
organisation answers error 4135 once the day's quota is spent, and that quota is
shared with everything else this app does. So metadata is refreshed on the daily
schedule like every other resource type, the body is fetched only when a caller
asks for that specific document, and the decoded text is cached for thirty days
under the synthetic resource type `_binary_text`. A second read of the same note
costs nothing, and the cap is reported as its own code so a caller knows to try
tomorrow rather than to retry now.

The text conversion itself is in `document-text.ts`, which is pure; a PDF's text
layer is read by `document-pdf.ts`, which loads the PDF reader only for a PDF.
A PDF is cached like any other note: its text (every page behind a marker line)
and a small summary per page, under the same key and for the same thirty days.
The PDF's bytes are never cached, here or anywhere else.
*/

import { isAppError } from "../lib/errors.ts";
import { getFhirClientFor } from "../sync/index.ts";

import { readCached, writeFailure, writeText } from "./binary-cache.ts";
import { readPdfText } from "./document-pdf.ts";
import {
  attachmentForBinary,
  binaryIdFromUrl,
  convertDocument,
  decodeBase64Bytes,
  decodeBase64Utf8,
  isDiagnosticReport,
  isDocumentReference,
  isPdfType,
  parseDocumentTextId,
  pickAttachment,
  presentedFormForBinary,
} from "./document-text.ts";
import { renderToolCode } from "./render-errors.ts";

import type { Ctx } from "../db/client.ts";
import type { Repos } from "../db/index.ts";
import type { FhirClient } from "../ehr/epic/fhir-client.ts";
import type { Logger } from "../lib/log.ts";
import type { DocumentTextFailure, DocumentTextResult } from "./deps.ts";
import type { DocumentAttachment, PdfDocumentText } from "./document-text.ts";
import type { RenderToolCode } from "./render-errors.ts";
import type * as fhir4 from "fhir/r4";

/** Epic's "daily document query cap reached" code. */
const DOCUMENT_CAP_CODE = "4135";

/**
The sync engine's contract, named as a type.

The assignment below is the whole coupling between the MCP and the sync engine.
If that contract changes, this one line is the compile error -- not a diagnostic
buried inside a tool.
*/
export type FhirClientResolver = (
  ctx: Ctx,
  healthSystemId: string,
) => Promise<{ client: FhirClient }>;

const resolveFhirClient: FhirClientResolver = getFhirClientFor;

export interface BinaryTextDeps {
  repos: Repos;
  log: Logger;
  /**
  Where the health system's FHIR client comes from. Absent in production, where it is
  the sync engine's; a test passes one that counts the requests, which is the point
  of the cache this module keeps.
  */
  resolveClient?: FhirClientResolver;
}

/**
What a Binary reference was found in: a cached `DocumentReference`, matched by its
real (unblinded) id, or -- only when the caller may read reports -- a cached
`DiagnosticReport` whose `presentedForm` names it.
*/
type FoundDocument =
  | { source: "DocumentReference"; documentId: string; document: fhir4.DocumentReference }
  | { source: "DiagnosticReport"; documentId: string; report: fhir4.DiagnosticReport };

/** What `documentText` may look in beyond the DocumentReferences it always reads. */
export interface DocumentTextOptions {
  /**
  Also resolve a Binary that a cached DiagnosticReport's `presentedForm` names.
  The tool passes false when the owner's policy hides DiagnosticReports or their
  `presentedForm`: a body must not be reachable through a report the policy
  withholds.
  */
  reports?: boolean;
}

/**
The cached `DocumentReference`(s) of one health system whose attachment points
at `binaryId`.

A single indexed read -- `fhir_cache_type` covers `(resource_type,
health_system_id)`, so this is one lookup, not a table walk -- followed by an
in-memory match on each attachment's `url`. When more than one document names
the same Binary (unusual, but not forbidden by FHIR), the first match wins;
nothing here can tell them apart any better than that.
*/
async function findByBinaryId(
  deps: BinaryTextDeps,
  healthSystemId: string,
  binaryId: string,
  options: DocumentTextOptions,
): Promise<FoundDocument | null> {
  const rows = await deps.repos.fhirCache.listByType(healthSystemId, "DocumentReference");
  for (const row of rows) {
    if (!isDocumentReference(row.resource)) continue;
    const namesIt = row.resource.content.some(
      (content) => binaryIdFromUrl(content.attachment.url) === binaryId,
    );
    if (namesIt) {
      return { source: "DocumentReference", documentId: row.resourceId, document: row.resource };
    }
  }
  if (options.reports !== true) return null;
  // A DocumentReference that names it wins above. Only then a report's own
  // attachment (a lab report's narrative or a result letter).
  const reports = await deps.repos.fhirCache.listByType(healthSystemId, "DiagnosticReport");
  for (const row of reports) {
    if (!isDiagnosticReport(row.resource)) continue;
    const namesIt = (row.resource.presentedForm ?? []).some(
      (attachment) => binaryIdFromUrl(attachment.url) === binaryId,
    );
    if (namesIt) {
      return { source: "DiagnosticReport", documentId: row.resourceId, report: row.resource };
    }
  }
  return null;
}

/** The attachment of a found document that a Binary reference names. */
function attachmentOf(found: FoundDocument, binaryId: string): DocumentAttachment | null {
  return found.source === "DiagnosticReport"
    ? presentedFormForBinary(found.report, binaryId)
    : attachmentForBinary(found.document, binaryId);
}

/** Points at `get_documents`, for a `not_found` a caller can act on. */
const NOT_FOUND_HINT = "use the `id` get_documents reported, or one of its attachments[].url";

type ResolvedDocument =
  | {
      ok: true;
      documentId: string;
      /** `DiagnosticReport` when the id is a report's, whose `presentedForm` names the Binary. */
      source: "DocumentReference" | "DiagnosticReport";
      attachment: DocumentAttachment | null;
    }
  | { ok: false; reason: "not_found"; detail: string };

/**
Turn a `get_document_text` id argument into a cached `DocumentReference` and
the specific attachment it names.

 - A Binary reference (`Binary/<id>`, or a URL ending in one) is looked up by
   scanning that health system's cached DocumentReferences for one whose
   attachment names it (and, when the caller may read reports, then its cached
   DiagnosticReports for one whose `presentedForm` does), and the attachment that
   names it is picked -- never a different one `pickAttachment` might otherwise
   prefer.
 - A `DocumentReference/<id>`-prefixed id is looked up as that DocumentReference,
   with no fallback: an explicit prefix says what the caller meant.
 - A bare id is tried as a DocumentReference id first, so every existing caller
   (which only ever passed one) is unaffected, and only falls back to the
   Binary search when that lookup misses.
*/
async function resolveDocument(
  deps: BinaryTextDeps,
  healthSystemId: string,
  rawId: string,
  options: DocumentTextOptions,
): Promise<ResolvedDocument> {
  const parsed = parseDocumentTextId(rawId);

  if (parsed.kind === "binary") {
    const found = await findByBinaryId(deps, healthSystemId, parsed.id, options);
    if (found === null) {
      return {
        ok: false,
        reason: "not_found",
        detail: `looked like a Binary reference (Binary/${parsed.id}); no cached document's attachment points at it (${NOT_FOUND_HINT})`,
      };
    }
    return {
      ok: true,
      documentId: found.documentId,
      source: found.source,
      attachment: attachmentOf(found, parsed.id),
    };
  }

  const cached = await deps.repos.fhirCache.get(healthSystemId, "DocumentReference", parsed.id);
  if (cached !== null && isDocumentReference(cached.resource)) {
    return {
      ok: true,
      documentId: parsed.id,
      source: "DocumentReference",
      attachment: pickAttachment(cached.resource),
    };
  }

  if (parsed.kind === "documentReference") {
    return {
      ok: false,
      reason: "not_found",
      detail: `looked like a DocumentReference id; no DocumentReference with that id is cached (${NOT_FOUND_HINT})`,
    };
  }

  // Bare, and not a cached DocumentReference id: the caller may have meant a
  // bare Binary id instead.
  const found = await findByBinaryId(deps, healthSystemId, parsed.id, options);
  if (found === null) {
    return {
      ok: false,
      reason: "not_found",
      detail: `matched neither a cached DocumentReference id nor a cached document's Binary attachment (${NOT_FOUND_HINT})`,
    };
  }
  return {
    ok: true,
    documentId: found.documentId,
    source: found.source,
    attachment: attachmentOf(found, parsed.id),
  };
}

/** True when an error from the FHIR client is Epic's daily document cap. */
function isDocumentCap(error: unknown): boolean {
  if (!isAppError(error)) return false;
  const codes = error.details?.epicCodes;
  return Array.isArray(codes) && codes.includes(DOCUMENT_CAP_CODE);
}

/** Read the Binary behind an attachment, mapping every failure to a reason. */
async function fetchBinary(
  deps: BinaryTextDeps,
  healthSystemId: string,
  binaryId: string,
): Promise<{ ok: true; binary: fhir4.Binary } | { ok: false; reason: "cap_reached" | "upstream" }> {
  try {
    const { client } = await (deps.resolveClient ?? resolveFhirClient)(
      deps.repos.ctx,
      healthSystemId,
    );
    const binary = await client.read<fhir4.Binary>("Binary", binaryId);
    return binary === null ? { ok: false, reason: "upstream" } : { ok: true, binary };
  } catch (error) {
    if (isDocumentCap(error)) {
      deps.log.warn("mcp.document_cap_reached", { healthSystemId });
      return { ok: false, reason: "cap_reached" };
    }
    deps.log.warn("mcp.document_fetch_failed", {
      healthSystemId,
      errorCode: isAppError(error) ? error.code : "unknown",
    });
    return { ok: false, reason: "upstream" };
  }
}

/**
Fetch (or recall) the text of one document.

`rawId` is what `get_document_text`'s `id` argument was called with -- a
DocumentReference id (optionally `DocumentReference/`-prefixed) or a Binary
reference (`Binary/<id>`, a bare Binary id, or a URL ending in one); see
`parseDocumentTextId`. Whichever form resolves the same document answers with
the same `documentId` and hits the same thirty-day cache entry, because both
paths end up naming the same attachment's Binary id.

Never throws: every failure is one of the four `DocumentTextResult` reasons, so
the tool layer maps a stable code and the audit row records it without anyone
having to interpret an upstream message.
*/
export async function documentText(
  deps: BinaryTextDeps,
  healthSystemId: string,
  rawId: string,
  options: DocumentTextOptions = {},
): Promise<DocumentTextResult> {
  const resolved = await resolveDocument(deps, healthSystemId, rawId, options);
  if (!resolved.ok) return resolved;
  const { documentId, attachment } = resolved;
  if (attachment === null) return { ok: false, reason: "unsupported" };
  // Only a report's id differs from the default, so only that is carried back.
  const source = resolved.source === "DiagnosticReport" ? { source: resolved.source } : {};

  // Keyed by Binary id where there is one, and by document id for an inline
  // attachment: two DocumentReferences can point at the same Binary, and keying
  // on the Binary is what makes the second one free.
  const cacheKey = attachment.binaryId ?? `doc:${documentId}`;
  const fromCache = await readCached(deps.repos, healthSystemId, cacheKey);
  if (fromCache?.kind === "failure") return { ok: false, reason: fromCache.reason };
  if (fromCache !== null) {
    return {
      ok: true,
      documentId,
      ...source,
      contentType: attachment.contentType,
      ...fromCache.body,
      cached: true,
    };
  }

  let encoded = attachment.data;
  let contentType = attachment.contentType;
  if (encoded === undefined) {
    const { binaryId } = attachment;
    if (binaryId === undefined) return { ok: false, reason: "unsupported" };
    const fetched = await fetchBinary(deps, healthSystemId, binaryId);
    if (!fetched.ok) return { ok: false, reason: fetched.reason };
    if (typeof fetched.binary.data !== "string") {
      return remembered(deps, healthSystemId, cacheKey, "unsupported");
    }
    encoded = fetched.binary.data;
    // `Binary.contentType` is required in R4, so it is the authority over whatever
    // the DocumentReference's attachment claimed.
    contentType = fetched.binary.contentType;
  }

  const read = await readBody(deps, healthSystemId, contentType, encoded);
  if (!read.ok) return remembered(deps, healthSystemId, cacheKey, read.reason);
  const { text, ...pdf } = read.body;

  // The organisation's daily quota is already spent by here, so a cache that
  // cannot take the row costs the caller the next read's free ride, never this answer.
  try {
    await writeText(deps.repos, healthSystemId, cacheKey, read.body, { contentType, documentId });
  } catch {
    deps.log.warn("mcp.document_cache_failed", { healthSystemId });
  }

  return { ok: true, documentId, ...source, contentType, text, ...pdf, cached: false };
}

/**
A failure of the document itself, answered and remembered: the same bytes fail the
same way, and the request that fetched them is already spent. Any other reason is
only answered.
*/
async function remembered(
  deps: BinaryTextDeps,
  healthSystemId: string,
  key: string,
  reason: DocumentTextFailure,
): Promise<DocumentTextResult> {
  try {
    await writeFailure(deps.repos, healthSystemId, key, reason);
  } catch {
    deps.log.warn("mcp.document_cache_failed", { healthSystemId });
  }
  return { ok: false, reason };
}

/** A render failure code as the reason `get_document_text` answers with. */
function failureOfRender(code: RenderToolCode): DocumentTextFailure {
  switch (code) {
    case "document_unsupported_format": {
      return "unsupported";
    }
    case "document_corrupt": {
      return "corrupt";
    }
    case "document_too_large": {
      return "too_large";
    }
    default: {
      return "render_failed";
    }
  }
}

/**
A fetched body as text: a PDF through the PDF reader, anything else through
`convertDocument`. Every failure is a `DocumentTextResult` reason, never a throw.
*/
async function readBody(
  deps: BinaryTextDeps,
  healthSystemId: string,
  contentType: string,
  encoded: string,
): Promise<
  | { ok: true; body: { text: string } & Partial<Omit<PdfDocumentText, "text">> }
  | { ok: false; reason: DocumentTextFailure }
> {
  if (isPdfType(contentType)) {
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64Bytes(encoded);
    } catch {
      return { ok: false, reason: "unsupported" };
    }
    try {
      return { ok: true, body: await readPdfText(bytes) };
    } catch (error) {
      const code = renderToolCode(error);
      deps.log.warn("mcp.document_render_failed", { healthSystemId, code });
      return { ok: false, reason: failureOfRender(code) };
    }
  }

  let text: string | null;
  try {
    text = convertDocument(contentType, decodeBase64Utf8(encoded));
  } catch {
    // Malformed base64 is the organisation's problem and no retry fixes it, so it
    // is reported as unsupported rather than as an upstream failure.
    return { ok: false, reason: "unsupported" };
  }
  return text === null ? { ok: false, reason: "unsupported" } : { ok: true, body: { text } };
}
