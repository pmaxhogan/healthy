/**
The half of `get_message_attachment` that reads a file `message-attachment.ts`
could not turn into text or hand over as an image: a TIFF scan and a PDF.

What a file is comes from its bytes, never from the content type the portal
reported (a scan served as `application/pdf` that is a TIFF is routine).

 - TIFF: one page, chosen with `page` (1-based, default 1), rendered to a PNG
   no larger than `maxEdge` and returned as an image content block exactly as a
   stored PNG is, behind the same rule: the page is rendered only when the
   owner's policy releases the item's `image`, and a rule that hides `image`
   withholds it.
 - PDF: the text layer of every page, or of the pages named in `pages`, in
   `text` behind a marker line per page (`document-pdf.ts`). It is read only
   when the policy releases the item's `text`, which is the field a note's text
   is released under, so one rule hides both.

A file the library cannot read is an answer, not a failure of the tool: the item
keeps its metadata and carries a stable `code` (`document_corrupt`, ...), a fixed
`note`, and the same code as a warning. The one exception is a page that does
not exist, which is an `invalid_page` tool error naming the page count. Neither
logs nor notes ever carry a byte of the document or a library message.

The render library is loaded here, on the call that needs it (`render-lazy.ts`).
*/

import { bytesToBase64 } from "../lib/base64.ts";

import { readPdfText } from "./document-pdf.ts";
import { fieldReleased } from "./message-attachment.ts";
import { RENDER_NOTES, renderToolCode } from "./render-errors.ts";
import { loadRender } from "./render-lazy.ts";

import type { RawEntry } from "../policy/filter.ts";
import type { PolicyRules } from "../policy/rules.ts";
import type { TaggedItem } from "./collect.ts";
import type { RenderToolCode } from "./render-errors.ts";
import type { RenderModule } from "./render-lazy.ts";

/** The arguments of `get_message_attachment` that choose what to render. */
export interface RenderArgs {
  /** TIFF: the 1-based page to render (default 1). */
  page?: number | undefined;
  /** TIFF: the longest side of the PNG, in pixels. */
  maxEdge?: number | undefined;
  /** PDF: the 1-based pages to read (default every page). */
  pages?: number[] | undefined;
}

export interface RenderInput {
  tool: string;
  rules: PolicyRules;
  source: RawEntry | undefined;
  /** The item `attachmentItem` built, with its "cannot be shown" note. */
  item: TaggedItem;
  bytes: Uint8Array;
  contentType: string;
  args: RenderArgs;
  log: { warn(event: string, fields?: Record<string, unknown>): void };
}

export type RenderedAttachment =
  | {
      ok: true;
      item: TaggedItem;
      image: { data: string; mimeType: string } | null;
      warnings: string[];
    }
  | { ok: false; code: "invalid_page"; detail: string };

/** What a PDF with nothing to return says in its `note`. */
const PDF_NOTES = {
  encrypted: "This PDF is password-protected, so its text cannot be read here.",
  no_text_layer:
    "None of the pages read has a text layer (a scan or an image-only document), so " +
    "there is no text to return; a PDF's pages cannot be shown as images here.",
} as const;

const ARGUMENT_NAMES = ["page", "maxEdge", "pages"] as const;

/** A copy of `item` without its "cannot be shown" note: the file is being shown. */
function withoutNote(item: TaggedItem): TaggedItem {
  return Object.fromEntries(Object.entries(item).filter(([key]) => key !== "note"));
}

/** `argument_ignored:<name>` for each given argument that does not apply to this kind of file. */
export function ignored(
  args: RenderArgs,
  applies: readonly (typeof ARGUMENT_NAMES)[number][],
): string[] {
  return ARGUMENT_NAMES.filter((name) => !applies.includes(name) && args[name] !== undefined).map(
    (name) => `argument_ignored:${name}`,
  );
}

/** The item for a file the library could not read: metadata, a code, a fixed sentence. */
function unreadable(
  input: RenderInput,
  error: unknown,
  extra: TaggedItem,
  warnings: string[],
): RenderedAttachment {
  const code: RenderToolCode = renderToolCode(error);
  input.log.warn("mcp.document_render_failed", { tool: input.tool, code });
  return {
    ok: true,
    item: { ...withoutNote(input.item), ...extra, code, note: RENDER_NOTES[code] },
    image: null,
    warnings: [...warnings, code],
  };
}

/**
The `invalid_page` detail: the page asked for, and how many pages the file has when
the policy releases `pageCount` (a rule that hides it hides it here too).
*/
function pageDetail(
  input: RenderInput,
  base: TaggedItem,
  page: number,
  kind: "TIFF" | "PDF",
  pageCount: number | undefined,
): string {
  const counted =
    pageCount !== undefined &&
    fieldReleased(input.tool, input.rules, { ...base, pageCount }, input.source, "pageCount");
  return counted
    ? `page ${String(page)} of a ${String(pageCount)}-page ${kind}`
    : `page ${String(page)} does not exist in this ${kind}`;
}

async function renderTiff(input: RenderInput, render: RenderModule): Promise<RenderedAttachment> {
  const { bytes, args } = input;
  const warnings = ignored(args, ["page", "maxEdge"]);
  const base = withoutNote(input.item);
  let pageCount: number;
  try {
    pageCount = render.tiffPageCount(bytes);
  } catch (error) {
    return unreadable(input, error, {}, warnings);
  }
  const page = args.page ?? 1;
  const image = { contentType: "image/png", returnedAs: "image content block" };
  const described = { ...base, pageCount, page, image };
  // The page is only rendered for a caller whose policy would release it. Until that is
  // known nothing is said about the file's pages: not even that one does not exist.
  if (!fieldReleased(input.tool, input.rules, described, input.source, "image")) {
    return { ok: true, item: described, image: null, warnings };
  }
  if (page > pageCount) {
    return {
      ok: false,
      code: "invalid_page",
      detail: pageDetail(input, base, page, "TIFF", pageCount),
    };
  }
  try {
    const rendered = await render.renderTiffPage(
      bytes,
      page - 1,
      args.maxEdge === undefined ? {} : { maxEdge: args.maxEdge },
    );
    return {
      ok: true,
      item: {
        ...base,
        pageCount,
        page,
        width: rendered.width,
        height: rendered.height,
        rendered: "png",
        image,
      },
      image: { data: bytesToBase64(rendered.png), mimeType: "image/png" },
      warnings,
    };
  } catch (error) {
    return unreadable(input, error, { pageCount, page }, warnings);
  }
}

/** The pages once each, in page order. */
function inPageOrder(pages: readonly number[]): number[] {
  // eslint-disable-next-line unicorn/no-array-sort -- Array#toSorted is ES2023 and the Worker compiles against the ES2022 lib; this sorts a fresh copy.
  return [...new Set(pages)].sort((a, b) => a - b);
}

/** The `invalid_page` detail for a PDF that has fewer pages than were asked for. */
async function missingPdfPage(
  input: RenderInput,
  render: RenderModule,
  wanted: readonly number[],
): Promise<string> {
  const base = withoutNote(input.item);
  let count: number | undefined;
  try {
    count = await render.pdfPageCount(input.bytes);
  } catch {
    count = undefined;
  }
  const last = wanted.at(-1) ?? 0;
  const limit = count ?? Infinity;
  const missing = wanted.find((page) => page > limit);
  return pageDetail(input, base, missing ?? last, "PDF", count);
}

async function readPdf(input: RenderInput, render: RenderModule): Promise<RenderedAttachment> {
  const { bytes, args } = input;
  const warnings = ignored(args, ["pages"]);
  const base = withoutNote(input.item);
  // The words are only read for a caller whose policy would release them.
  if (!fieldReleased(input.tool, input.rules, { ...base, text: "" }, input.source, "text")) {
    return { ok: true, item: { ...base, text: "" }, image: null, warnings };
  }
  // The text comes back in page order, once per page.
  const wanted = args.pages === undefined ? undefined : inPageOrder(args.pages);
  try {
    const pdf = await readPdfText(bytes, wanted);
    const { code } = pdf;
    return {
      ok: true,
      item: {
        ...base,
        ...(pdf.pageCount !== undefined && { pageCount: pdf.pageCount }),
        ...(code === "encrypted"
          ? { code, note: PDF_NOTES.encrypted }
          : {
              chars: pdf.text.length,
              pages: pdf.pages,
              text: pdf.text,
              ...(code !== undefined && { code, note: PDF_NOTES[code] }),
            }),
      },
      image: null,
      warnings,
    };
  } catch (error) {
    if (wanted !== undefined && renderToolCode(error) === "invalid_page") {
      return {
        ok: false,
        code: "invalid_page",
        detail: await missingPdfPage(input, render, wanted),
      };
    }
    return unreadable(input, error, {}, warnings);
  }
}

/**
Render a stored file that is a TIFF or a PDF; anything else comes back as the
item it was, still carrying its "cannot be shown" note.
*/
export async function renderAttachment(input: RenderInput): Promise<RenderedAttachment> {
  const render = await loadRender();
  const { kind } = render.inspectDocument(input.bytes, input.contentType);
  if (kind === "tiff") return renderTiff(input, render);
  if (kind === "pdf") return readPdf(input, render);
  return {
    ok: true,
    item: input.item,
    image: null,
    warnings: ignored(input.args, []),
  };
}
