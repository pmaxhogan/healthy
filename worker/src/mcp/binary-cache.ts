/**
What `get_document_text` remembers about a Binary, under the synthetic resource type
`_binary_text`, so that a document costs the health system's metered request once.

Three kinds of record, all under the Binary's key:

 - the text, as before, with a PDF's page summary. A text too long for one D1 row
   (a sealed row holds about 1.9 MB; a long PDF can pass that) is stored in parts of
   `PART_CHARS` characters, part 0 under the key with the number of parts and the
   rest under `<key>#<n>`. A reader that finds any part missing treats the whole as
   absent. Nothing is cut: the text that comes back is the text that was read.
 - a failure that reading the same bytes again would repeat: a PDF the reader cannot
   open, a page it cannot handle, a body of a type this server does not read. The
   next call answers with the same failure and spends no request. Deterministic
   failures are kept as long as text is; `render_failed` (the reader failed, which may
   be the server's fault rather than the file's) for an hour, so a fix is not hidden
   for a month. `FAILURE_REVISION` is bumped when a change to the reader or the
   decoders could turn a stored failure into a success: older records are ignored.
 - never: a failure that is not the document's (the daily cap, an upstream error, a
   record not found).

Pure of the sync engine; the repo it is given is the one `binary.ts` already has.
*/

import { BINARY_TEXT_TTL_MS, BINARY_TEXT_TYPE } from "./deps.ts";

import type { DocumentTextFailure } from "./deps.ts";
import type { PdfDocumentText } from "./document-text.ts";

/** Characters of text in one stored part: even all escapes sealed stay well under a row. */
export const PART_CHARS = 200_000;

/** Bump when a reader or decoder change could make a remembered failure succeed. */
const FAILURE_REVISION = 1;

const HOUR_MS = 3600 * 1000;

/** The failures worth remembering, and for how long. */
const REMEMBERED: Readonly<Partial<Record<DocumentTextFailure, number>>> = {
  unsupported: BINARY_TEXT_TTL_MS,
  corrupt: BINARY_TEXT_TTL_MS,
  too_large: BINARY_TEXT_TTL_MS,
  render_failed: HOUR_MS,
};

/** What a cached read of one attachment holds: the text, and a PDF's page summary. */
export type CachedText = { text: string } & Partial<Omit<PdfDocumentText, "text">>;

export type Cached =
  { kind: "text"; body: CachedText } | { kind: "failure"; reason: DocumentTextFailure };

/**
The two calls this module makes of the cache repo (`Repos["fhirCache"]` has them),
named here so the module, and its unit tests, need nothing from the database layer.
*/
export interface CacheStore {
  fhirCache: {
    get(
      healthSystemId: string,
      resourceType: string,
      resourceId: string,
    ): Promise<{ resource: unknown } | null>;
    upsertMany(
      healthSystemId: string,
      resources: readonly { resourceType: string; id: string; [key: string]: unknown }[],
      ttlMs: number,
    ): Promise<unknown>;
  };
}

type Store = CacheStore;

function isRemembered(value: unknown): value is DocumentTextFailure {
  return typeof value === "string" && Object.hasOwn(REMEMBERED, value);
}

/** A part boundary that does not cut a surrogate pair in two. */
function partEnd(text: string, from: number): number {
  const end = Math.min(text.length, from + PART_CHARS);
  if (end >= text.length) return end;
  // A code point past the 16-bit range starts at `end - 1` and runs on into the next part.
  return (text.codePointAt(end - 1) ?? 0) > 0xff_ff ? end - 1 : end;
}

/** The text split into parts, one when it fits. */
export function splitText(text: string): string[] {
  if (text.length <= PART_CHARS) return [text];
  const parts: string[] = [];
  for (let from = 0; from < text.length;) {
    const end = partEnd(text, from);
    parts.push(text.slice(from, end));
    from = end;
  }
  return parts;
}

/** What is remembered under `key`, if it is still live. */
export async function readCached(
  repos: Store,
  healthSystemId: string,
  key: string,
): Promise<Cached | null> {
  const row = await repos.fhirCache.get(healthSystemId, BINARY_TEXT_TYPE, key);
  if (row === null) return null;
  const record = row.resource as Record<string, unknown>;
  if (isRemembered(record.failure)) {
    return record.revision === FAILURE_REVISION
      ? { kind: "failure", reason: record.failure }
      : null;
  }
  const { text, pageCount, pages, code, parts, nonce } = record;
  if (typeof text !== "string") return null;
  let whole = text;
  if (typeof parts === "number" && parts > 1) {
    for (let index = 1; index < parts; index++) {
      const next = await repos.fhirCache.get(
        healthSystemId,
        BINARY_TEXT_TYPE,
        `${key}#${String(index)}`,
      );
      const part = next?.resource as Record<string, unknown> | undefined;
      // A part gone (expired a moment apart, or never written) leaves no text to trust, and
      // neither does one from another write: a rewrite that was cut short leaves its new
      // part 0 beside the old parts, and joining them would be a text nobody read.
      if (typeof part?.text !== "string" || part.nonce !== nonce) return null;
      whole += part.text;
    }
  }
  return {
    kind: "text",
    body: {
      text: whole,
      ...(typeof pageCount === "number" && { pageCount }),
      ...(Array.isArray(pages) && { pages: pages as PdfDocumentText["pages"] }),
      ...((code === "encrypted" || code === "no_text_layer") && { code }),
    },
  };
}

/** Remember a read: the text (in parts when long) and a PDF's summary of it. Throws when the cache refuses it. */
export async function writeText(
  repos: Store,
  healthSystemId: string,
  key: string,
  body: CachedText,
  extra: { contentType: string; documentId: string },
): Promise<void> {
  const { text, ...summary } = body;
  const parts = splitText(text);
  // Every part carries the same id, so parts of two writes can never be joined.
  const nonce = crypto.randomUUID();
  await repos.fhirCache.upsertMany(
    healthSystemId,
    parts.map((part, index) =>
      index === 0
        ? {
            resourceType: BINARY_TEXT_TYPE,
            id: key,
            text: part,
            ...(parts.length > 1 && { parts: parts.length, nonce }),
            ...summary,
            ...extra,
          }
        : { resourceType: BINARY_TEXT_TYPE, id: `${key}#${String(index)}`, text: part, nonce },
    ),
    BINARY_TEXT_TTL_MS,
  );
}

/**
Remember a failure the same bytes would repeat; a no-op for any other reason. The
caller is already answering with the failure, so a cache that refuses the row only
costs the next call a request.
*/
export async function writeFailure(
  repos: Store,
  healthSystemId: string,
  key: string,
  reason: DocumentTextFailure,
): Promise<boolean> {
  const ttl = REMEMBERED[reason];
  if (ttl === undefined) return false;
  await repos.fhirCache.upsertMany(
    healthSystemId,
    [
      {
        resourceType: BINARY_TEXT_TYPE,
        id: key,
        text: "",
        failure: reason,
        revision: FAILURE_REVISION,
      },
    ],
    ttl,
  );
  return true;
}
