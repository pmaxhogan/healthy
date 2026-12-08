/**
`get_portal_document_content`: read one patient-portal document -- a letter,
a My Documents entry or a scan attached to a test result -- by the `id`
`get_portal_documents` gave it.

What comes back is `get_message_attachment`'s shape, so a client learns one: a
TIFF scan one page at a time as a PNG image content block (`page`, `maxEdge`),
a PDF as its text layer (`pages`), a letter's body or an HTML document as plain
text (converted as `get_document_text` converts HTML), an image a model can view
as an image block. The item repeats the document's metadata as
`get_portal_documents` releases it, and says where the content came from.

### When it reaches the portal

Only when nothing is stored for the document yet (`portal-document-fetch.ts`):
the first read of a document costs a token page, its details and the download
(three requests; a letter two), every later read of any page of it none. It is
never fetched when:

 - the portal does not say it has been read (`unread_not_opened`): opening a
   document is what clears its unread flag in the portal, and this server never
   changes a read flag, so the owner opens it in the portal first;
 - the portal offers it only as a preview, waits for a signature on it, or named
   no handle for it (`not_fetchable`) -- exactly when `get_portal_documents`
   says `fetchable: false`;
 - the portal is not signed in (`portal_not_signed_in`): this tool never signs
   in, because a sign-in emails the owner a code and spends a daily attempt;
 - the owner's rules withhold what the fetch would be for (`content_withheld`):
   a rule hiding `image` for a TIFF, or `text` for a PDF, a letter or an HTML
   document.

### Policy

The document must be one `get_portal_documents` would serve: a
`DocumentReference` resource rule, a denied health system or a denied
`get_portal_documents` makes it `not_found` here, with no request. Its metadata
is that tool's released item; the whole answer then goes through `respond()`
under this tool's own name, and content is released as `get_message_attachment`
releases it -- a page is rendered only when `image` is released, a PDF or a web
page read only when `text` is.
*/

import { z } from "zod";

import { documentFetchRefusal } from "../../ehr/mychart/index.ts";
import { bytesToBase64 } from "../../lib/base64.ts";
import { DEFAULT_MAX_EDGE, MAX_EDGE, MIN_EDGE } from "../../lib/render/limits.ts";
import { toIso } from "../../lib/time.ts";
import { applyPolicy } from "../../policy/filter.ts";
import { isToolDenied } from "../../policy/rules.ts";
import { jqArg, toolArgs } from "../args.ts";
import { effectiveLimit, selectHealthSystems } from "../collect.ts";
import { convertDocument } from "../document-text.ts";
import { ignored, renderAttachment } from "../message-attachment-render.ts";
import { fieldReleased } from "../message-attachment.ts";
import { findPortalDocuments, pageCoverage } from "../portal-page-items.ts";
import { respond, toolError } from "../respond.ts";
import { portalSkipCode } from "../sync-request.ts";

import { readTool } from "./register.ts";

import type { PolicyRules } from "../../policy/rules.ts";
import type { SharedArgs } from "../args.ts";
import type { TaggedItem } from "../collect.ts";
import type { PortalDocumentFetchResult, ToolDeps } from "../deps.ts";
import type { RenderArgs } from "../message-attachment-render.ts";
import type { DocumentFileKind } from "../portal-document-judge.ts";
import type { FoundDocument } from "../portal-page-items.ts";
import type { ToolOutcome } from "../respond.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const TOOL = "get_portal_document_content";

/** The tool whose released item this one's metadata is. */
const LIST_TOOL = "get_portal_documents";

/** Told to a caller who asked for `raw`: a portal document has no FHIR resource behind it. */
const NO_RAW_WARNING = "portal_items_have_no_raw";

/** The media type each stored kind is served as. */
const MEDIA_TYPES: Readonly<Record<DocumentFileKind, string>> = {
  tiff: "image/tiff",
  pdf: "application/pdf",
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  html: "text/html",
};

/** Extensions that are a page image by the portal's own naming. */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["TIF", "TIFF", "PNG", "JPG", "JPEG", "GIF"]);

/** Extensions that are read as text. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(["PDF", "HTML", "HTM", "RTF", "TXT"]);

/** One fixed sentence per code. Never anything the portal said. */
const NOTES: ReadonlyMap<string, string> = new Map([
  [
    "unread_not_opened",
    "Not fetched: the patient portal still marks this document unread (or does not say it " +
      "has been read). Fetching it could mark it read, and this server never changes a read " +
      "flag. The owner opens it in the portal first; it can be read here once the next hourly " +
      "portal pass has seen it read.",
  ],
  [
    "not_fetchable",
    "Not fetched: the portal offers this document only as a preview, is waiting for a " +
      "signature on it, or named no way to fetch it.",
  ],
  [
    "portal_not_signed_in",
    "Not fetched: the patient portal is not signed in, and this tool never signs in (a " +
      "sign-in emails the owner a code). It can be read once the owner has signed the portal in.",
  ],
  ["content_withheld", "Not fetched: the owner's rules withhold this document's content here."],
  [
    "fetch_in_progress",
    "Another call is fetching this document right now. Ask again in a few seconds: once it " +
      "is stored, every read comes from storage.",
  ],
  [
    "portal_session_expired",
    "The patient portal's session has ended, and this tool never signs in. The hourly pass " +
      "or the owner re-establishes it; try again after that.",
  ],
  [
    "handle_stale",
    "The portal did not accept the stored reference to this document. The next hourly portal " +
      "pass refreshes it (for a test-result scan, by reopening its result); try again after that.",
  ],
  [
    "document_unavailable",
    "The portal did not serve this document (an error page, a missing file or an empty " +
      "answer). Nothing was stored; it is asked again after retryAfter.",
  ],
  [
    "document_unsupported_format",
    "The portal served something that is not a document this server reads (a TIFF, a PDF, an " +
      "image, or a web page for a letter or an HTML document). Nothing was stored.",
  ],
  [
    "portal_unreachable",
    "The patient portal did not answer in time, or failed. It is asked again after retryAfter.",
  ],
  [
    "portal_bot_blocked",
    "The patient portal refused the request. It is asked again after retryAfter.",
  ],
  [
    "preview_never_fetches",
    "Not fetched: a policy preview never reaches the portal, and this document has not been " +
      "read yet.",
  ],
  [
    "document_store_damaged",
    "The stored copy of this document could not be read back. Report this.",
  ],
]);

const FALLBACK_NOTE =
  "The fetch did not work, for a reason this server does not explain further. It is asked " +
  "again after retryAfter.";

const SCHEMA = toolArgs({
  id: z
    .string()
    .min(1)
    .max(128)
    .describe("A document's `id` exactly as a get_portal_documents item reported it."),
  page: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "A TIFF scan only: the 1-based page to render as an image (default 1). The answer's " +
        "`pageCount` says how many pages there are; call again with the next `page` to read on.",
    ),
  maxEdge: z
    .number()
    .int()
    .min(MIN_EDGE)
    .max(MAX_EDGE)
    .optional()
    .describe(
      `A TIFF scan only: the longest side of the rendered page in pixels, ${String(MIN_EDGE)} to ` +
        `${String(MAX_EDGE)} (default ${String(DEFAULT_MAX_EDGE)}). A page smaller than this is ` +
        "never enlarged; raise it for small print.",
    ),
  pages: z
    .array(z.number().int().min(1))
    .min(1)
    .optional()
    .describe(
      "A PDF only: the 1-based pages whose text to return (default every page), for example " +
        "[2, 3]. A page past the end is an invalid_page error that names the page count.",
    ),
  ...jqArg(TOOL),
});

type Args = SharedArgs & {
  id: string;
  page?: number | undefined;
  maxEdge?: number | undefined;
  pages?: number[] | undefined;
};

interface Prepared {
  item: TaggedItem;
  image: { data: string; mimeType: string } | null;
  warnings: string[];
}

function noteOf(code: string): string {
  return NOTES.get(code) ?? FALLBACK_NOTE;
}

/**
Whether a fetch would be for nothing the caller may see: the owner's rules
withhold the one kind of content the document's own extension says it holds
(or both kinds). Decided before any request; the bytes decide again after.
*/
function contentWithheld(
  found: FoundDocument,
  released: { image: boolean; text: boolean },
): boolean {
  if (!released.image && !released.text) return true;
  const extension = (found.record.item.fileExtension ?? "").toUpperCase();
  const isText = found.record.item.kind === "letter" || TEXT_EXTENSIONS.has(extension);
  const isImage = found.record.item.kind !== "letter" && IMAGE_EXTENSIONS.has(extension);
  return isImage && !isText ? !released.image : isText && !isImage && !released.text;
}

/** The note for a refusal whose reason is a field the owner's rules withhold. */
const WITHHELD_REFUSAL_NOTE = "Not fetched.";

/** The item fields each refusal code tells the caller about. */
const REFUSAL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  unread_not_opened: ["unread"],
  not_fetchable: ["fetchable", "previewOnly", "signaturePending"],
};

/**
True when the caller may see every field a refusal code tells about: each one
the document carries is released, by `get_portal_documents`' rules (it is in
`meta`) and by this tool's. Otherwise the code would undo the rule.
*/
function refusalExplained(
  rules: PolicyRules,
  found: FoundDocument,
  meta: TaggedItem,
  code: string,
): boolean {
  return (REFUSAL_FIELDS[code] ?? []).every(
    (field) =>
      found.item[field] === undefined || fieldReleased(TOOL, rules, meta, found.source, field),
  );
}

/** The item for a document whose content did not come back: its metadata, a code, a sentence. */
function withoutContent(
  meta: TaggedItem,
  result: { status: "not_fetched" | "failed"; code: string; retryAfter?: number; note?: string },
  args: RenderArgs,
): Prepared {
  return {
    item: {
      ...meta,
      status: result.status,
      code: result.code,
      note: result.note ?? noteOf(result.code),
      ...(result.retryAfter !== undefined && { retryAfter: toIso(result.retryAfter) }),
    },
    image: null,
    warnings: [result.code, ...ignored(args, [])],
  };
}

/** A stored document's content as the item and image block to answer with. */
async function withContent(
  deps: ToolDeps,
  rules: PolicyRules,
  found: FoundDocument,
  meta: TaggedItem,
  stored: Extract<PortalDocumentFetchResult, { status: "stored" }>,
  args: RenderArgs,
): Promise<Prepared | { outcome: ToolOutcome }> {
  const detectedType = MEDIA_TYPES[stored.kind];
  const base: TaggedItem = {
    ...meta,
    status: "stored",
    servedFrom: stored.servedFrom,
    fetchedAt: toIso(stored.fetchedAt),
    size: stored.bytes.length,
    detectedType,
  };
  if (stored.kind === "tiff" || stored.kind === "pdf") {
    const rendered = await renderAttachment({
      tool: TOOL,
      rules,
      source: found.source,
      item: base,
      bytes: stored.bytes,
      contentType: detectedType,
      args,
      log: deps.log,
    });
    return rendered.ok
      ? rendered
      : { outcome: toolError(rendered.code, { detail: rendered.detail }) };
  }
  if (stored.kind === "html") {
    const warnings = ignored(args, []);
    if (!fieldReleased(TOOL, rules, { ...base, text: "" }, found.source, "text")) {
      return { item: { ...base, text: "" }, image: null, warnings };
    }
    const text = convertDocument(detectedType, new TextDecoder().decode(stored.bytes)) ?? "";
    return { item: { ...base, chars: text.length, text }, image: null, warnings };
  }
  return {
    item: { ...base, image: { contentType: detectedType, returnedAs: "image content block" } },
    image: { data: bytesToBase64(stored.bytes), mimeType: detectedType },
    warnings: ignored(args, []),
  };
}

/** The document's content, or why there is none. Never more than one fetch. */
async function prepare(
  deps: ToolDeps,
  rules: PolicyRules,
  found: FoundDocument,
  meta: TaggedItem,
  args: RenderArgs,
): Promise<Prepared | { outcome: ToolOutcome }> {
  const { record, healthSystem } = found;
  const refusal = documentFetchRefusal(record.item, record.handle);
  if (refusal !== null || record.handle === null) {
    const code = refusal ?? "not_fetchable";
    // A code that would say what a withheld field holds says nothing instead.
    return withoutContent(
      meta,
      refusalExplained(rules, found, meta, code)
        ? { status: "not_fetched", code }
        : { status: "not_fetched", code: "not_fetchable", note: WITHHELD_REFUSAL_NOTE },
      args,
    );
  }
  const released = {
    image: fieldReleased(TOOL, rules, { ...meta, image: {} }, found.source, "image"),
    text: fieldReleased(TOOL, rules, { ...meta, text: "" }, found.source, "text"),
  };
  const signedIn = portalSkipCode(healthSystem) === null;
  let refuseFetch: string | undefined;
  if (contentWithheld(found, released)) refuseFetch = "content_withheld";
  else if (!signedIn) refuseFetch = "portal_not_signed_in";
  const result = await deps.portalDocumentContent({
    healthSystemId: healthSystem.id,
    documentKey: record.id,
    kind: record.item.kind,
    handle: record.handle,
    refuseFetch,
  });
  if (result.status === "stored") return withContent(deps, rules, found, meta, result, args);
  return withoutContent(
    meta,
    {
      status: result.status,
      code: result.code,
      ...(result.status === "failed" && { retryAfter: result.retryAfter }),
    },
    args,
  );
}

async function answer(
  deps: ToolDeps,
  run: { rules: PolicyRules; now: number },
  args: Args,
): Promise<ToolOutcome> {
  const { rules } = run;
  const selected = selectHealthSystems(await deps.healthSystems(), rules, args.healthSystems);
  // A document `get_portal_documents` would not serve does not exist here.
  const found = isToolDenied(rules, LIST_TOOL)
    ? []
    : await findPortalDocuments(deps, selected, rules, args.id);
  const owners = new Set(found.map((entry) => entry.healthSystem.id));
  if (owners.size > 1) {
    return toolError("invalid_health_system", {
      detail: `that id names documents in ${String(owners.size)} health systems; pass healthSystems to choose one`,
    });
  }
  const [document] = found;
  const listed =
    document === undefined
      ? null
      : applyPolicy({ tool: LIST_TOOL, items: [document.item], sources: [document.source], rules });
  const meta = listed?.denied === false ? (listed.items[0] as TaggedItem | undefined) : undefined;
  if (document === undefined || meta === undefined) {
    return toolError("not_found", { detail: "no portal document with that id" });
  }
  const healthSystemIds = [document.healthSystem.id];
  const prepared = await prepare(deps, rules, document, meta, {
    page: args.page,
    maxEdge: args.maxEdge,
    pages: args.pages,
  });
  if ("outcome" in prepared) return { ...prepared.outcome, healthSystemIds };
  const { coverage } = await pageCoverage(
    deps,
    "documents",
    [document.healthSystem],
    rules,
    run.now,
  );
  const outcome = await respond({
    tool: TOOL,
    rules,
    items: [prepared.item],
    sources: [document.source],
    limit: effectiveLimit(args.limit),
    jq: args.jq,
    healthSystemIds,
    warnings: [...(args.raw === true ? [NO_RAW_WARNING] : []), ...prepared.warnings],
    coverage,
    now: run.now,
  });
  const { image } = prepared;
  if (
    image === null ||
    outcome.errorCode !== null ||
    !fieldReleased(TOOL, rules, prepared.item, document.source, "image")
  )
    return outcome;
  return {
    ...outcome,
    result: {
      ...outcome.result,
      content: [
        ...outcome.result.content,
        { type: "image", data: image.data, mimeType: image.mimeType },
      ],
    },
  };
}

export function registerPortalDocumentContentTool(server: McpServer, deps: ToolDeps): void {
  readTool(
    server,
    deps,
    {
      name: TOOL,
      fetchesOnFirstRead: true,
      description:
        "Read one patient-portal document -- a letter, a My Documents entry or a scan " +
        "attached to a test result: pass an `id` from get_portal_documents. The first read " +
        "fetches the file through the portal's existing session (never a sign-in) and stores " +
        "it, so every later read, of any page, costs no portal request. The item repeats the " +
        "document's metadata and adds `status`: `stored` (with `servedFrom` store or portal, " +
        "`fetchedAt`, `size` and `detectedType`, the type its bytes show), `not_fetched` or " +
        "`failed`, each of the last two with a `code` and a `note` (`retryAfter` too when a " +
        "failure is remembered). A document the portal still marks unread is never fetched " +
        "(`unread_not_opened`): this server never changes a read flag, so the owner opens it " +
        "in the portal first; the read flag is the one the last hourly pass saw. The first " +
        "read costs 3 portal requests (a token page, the details, the download; 2 for a " +
        "letter). `not_fetchable` matches get_portal_documents' `fetchable: " +
        "false`; `portal_not_signed_in` and `portal_session_expired` mean only the owner can " +
        "help; `handle_stale` clears after the next hourly pass. A TIFF scan comes back one " +
        "page at a time as a PNG image content block: `page` picks the page (default 1), " +
        '`maxEdge` its size, and the item has `pageCount`, `page`, `width`, `height` and `rendered: "png"`; ' +
        "call again with the next `page` to read on. A PDF comes back as its text layer: " +
        "`text` has each page behind a `--- page N of M ---` line, `pages` lists each `page` " +
        "with its `chars` and `hasText`, and `pages` (argument) limits it to the pages named; " +
        'a page with no text layer has `hasText: false` and `code: "no_text_layer"`. A letter ' +
        "or an HTML document comes back as plain `text`. A page past the end is an " +
        "invalid_page error naming the page count.",
      schema: SCHEMA,
    },
    async (args, run) => answer(deps, run, args),
  );
}
