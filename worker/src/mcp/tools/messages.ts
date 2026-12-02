/**
`get_messages` and `get_message_thread`: the patient portals' secure messages.

Every conversation in every Message Center folder of every connected health
system's portal, as the portal pass last stored them. `get_messages` lists
the conversations, one item each with a preview of its newest message;
`get_message_thread` answers one conversation with every message in full.

Both read the same per-message items (`worker/src/mcp/message-items.ts` explains
the dedupe and the policy), which `respond()` filters one message at a time
and only then groups (`worker/src/mcp/message-threads.ts`).

Nothing here talks to a portal: like every tool but `get_document_text` and
`get_portal_document_content`, these
read only what the scheduled sync stored.
*/

import { z } from "zod";

import { DEFAULT_MAX_EDGE, MAX_EDGE, MIN_EDGE } from "../../lib/render/limits.ts";
import { jqArg, toolArgs, windowArgs } from "../args.ts";
import { effectiveLimit, selectHealthSystems } from "../collect.ts";
import { ignored, renderAttachment } from "../message-attachment-render.ts";
import { attachmentItem, findAttachment, imageReleased } from "../message-attachment.ts";
import { collectMessages, messageCoverage } from "../message-items.ts";
import { threadsReshape } from "../message-threads.ts";
import { respond, toolError } from "../respond.ts";

import { readTool } from "./register.ts";

import type { RawEntry } from "../../policy/filter.ts";
import type { PolicyRules } from "../../policy/rules.ts";
import type { SharedArgs } from "../args.ts";
import type { TaggedItem } from "../collect.ts";
import type { ToolDeps } from "../deps.ts";
import type { MessageFilters } from "../message-items.ts";
import type { ThreadView } from "../message-threads.ts";
import type { ToolOutcome } from "../respond.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Told to a caller who asked for `raw`: a message has no FHIR resource behind it. */
const NO_RAW_WARNING = "messages_have_no_raw";

/** The longest search text accepted. A bound on the argument, not on the data. */
const SEARCH_MAX_LENGTH = 200;

const FOLDER = z
  .enum(["conversations", "appointments", "automated", "archive", "bookmarked"])
  .optional()
  .describe(
    "Only one Message Center folder: conversations (with the care team), " +
      "appointments, automated (letters and notices the portal sent on its own), " +
      "archive or bookmarked.",
  );

const SEARCH = z
  .string()
  .min(1)
  .max(SEARCH_MAX_LENGTH)
  .optional()
  .describe(
    "Only conversations whose subject or any message's full text contains this, " +
      "ignoring case and spacing. Searches every message, not just the preview.",
  );

const THREAD_ID = z
  .string()
  .min(1)
  .max(64)
  .describe("A `threadId` exactly as a get_messages item reported it.");

const MESSAGE_ARGS = toolArgs({
  ...windowArgs("newest message (`lastMessageAt`)"),
  ...jqArg("get_messages"),
  folder: FOLDER,
  search: SEARCH,
});

const THREAD_ARGS = toolArgs({ threadId: THREAD_ID, ...jqArg("get_message_thread") });

const ATTACHMENT_TOOL = "get_message_attachment";

const ATTACHMENT_ARGS = toolArgs({
  attachmentId: z
    .string()
    .min(1)
    .max(64)
    .describe(
      "An attachment's `id` exactly as a get_message_thread message's `attachments[]` reported it.",
    ),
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
        `${String(MAX_EDGE)} (default ${String(DEFAULT_MAX_EDGE)}); a larger value is refused. A ` +
        "page smaller than this is never enlarged, and a colour page whose picture would pass " +
        "6 MiB comes out smaller than asked (`width` and `height` say what it is). Raise it for " +
        "small print.",
    ),
  pages: z
    .array(z.number().int().min(1))
    .min(1)
    .optional()
    .describe(
      "A PDF only: the 1-based pages whose text to return (default every page), for example " +
        "[2, 3]. A page past the end is an invalid_page error that names the page count.",
    ),
  ...jqArg(ATTACHMENT_TOOL),
});

/** What `get_message_attachment` is called with, after the schema. */
type AttachmentArgs = SharedArgs & {
  attachmentId: string;
  page?: number | undefined;
  maxEdge?: number | undefined;
  pages?: number[] | undefined;
};

/**
The item to answer with, its image if any, and the warnings that go with them
-- or the `invalid_page` error when a page does not exist. A TIFF or a PDF is
told apart by its bytes, so a file `attachmentItem` could not show is read here.
*/
async function prepareFile(
  deps: ToolDeps,
  run: { rules: PolicyRules },
  args: AttachmentArgs,
  source: RawEntry | undefined,
  built: ReturnType<typeof attachmentItem>,
): Promise<
  | { item: TaggedItem; image: { data: string; mimeType: string } | null; warnings: string[] }
  | { outcome: ToolOutcome }
> {
  const renderArgs = { page: args.page, maxEdge: args.maxEdge, pages: args.pages };
  if (built.candidate === null) {
    // A text file or a plain image has no pages: say so rather than ignore the argument silently.
    return { item: built.item, image: built.image, warnings: ignored(renderArgs, []) };
  }
  const rendered = await renderAttachment({
    tool: ATTACHMENT_TOOL,
    rules: run.rules,
    source,
    item: built.item,
    bytes: built.candidate,
    contentType: typeof built.item.contentType === "string" ? built.item.contentType : "",
    args: renderArgs,
    log: deps.log,
  });
  return rendered.ok
    ? rendered
    : { outcome: toolError(rendered.code, { detail: rendered.detail }) };
}

/** One attachment's file: find it among the messages the caller may see, read it, respond. */
async function attachmentAnswer(
  deps: ToolDeps,
  run: { rules: PolicyRules; now: number },
  args: AttachmentArgs,
): Promise<ToolOutcome> {
  const all = await deps.healthSystems();
  const selected = selectHealthSystems(all, run.rules, args.healthSystems);
  const collected = await collectMessages(deps, all, selected, run.rules, {});
  const coverage = await messageCoverage(deps, selected, run.rules, run.now);
  const found = findAttachment(collected, args.attachmentId);
  const healthSystemId = found?.message.healthSystemId;
  const stored = found?.attachment.status === "stored";
  const bytes =
    stored && typeof healthSystemId === "string"
      ? await deps.portalAttachmentContent(healthSystemId, args.attachmentId)
      : null;
  const built = found === null ? null : attachmentItem(found, bytes);
  const prepared = built === null ? null : await prepareFile(deps, run, args, found?.source, built);
  if (prepared !== null && "outcome" in prepared) {
    return { ...prepared.outcome, healthSystemIds: collected.healthSystemIds };
  }
  const item = prepared?.item;
  const image = prepared?.image ?? null;
  const outcome = await respond({
    tool: ATTACHMENT_TOOL,
    rules: run.rules,
    items: item === undefined ? [] : [item],
    sources: found === null ? [] : [found.source],
    limit: effectiveLimit(args.limit),
    jq: args.jq,
    healthSystemIds: collected.healthSystemIds,
    warnings: [
      ...(args.raw === true ? [NO_RAW_WARNING] : []),
      ...(found === null ? ["attachment_not_found"] : []),
      ...(prepared?.warnings ?? []),
    ],
    coverage,
    now: run.now,
  });
  if (
    image === null ||
    item === undefined ||
    outcome.errorCode !== null ||
    !imageReleased(ATTACHMENT_TOOL, run.rules, item, found?.source)
  ) {
    return outcome;
  }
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

/** Shared by both tools: select, collect, cover, respond, grouped by conversation. */
async function answer(
  deps: ToolDeps,
  tool: string,
  run: { rules: PolicyRules; now: number },
  shared: SharedArgs,
  filters: MessageFilters,
  view: ThreadView,
): Promise<ToolOutcome> {
  const all = await deps.healthSystems();
  const selected = selectHealthSystems(all, run.rules, shared.healthSystems);
  const collected = await collectMessages(deps, all, selected, run.rules, filters);
  const coverage = await messageCoverage(deps, selected, run.rules, run.now);
  return respond({
    tool,
    rules: run.rules,
    items: collected.items,
    sources: collected.sources,
    limit: effectiveLimit(shared.limit),
    jq: shared.jq,
    healthSystemIds: collected.healthSystemIds,
    warnings: [
      ...(shared.raw === true ? [NO_RAW_WARNING] : []),
      ...(filters.threadId !== undefined && collected.items.length === 0
        ? ["thread_not_found"]
        : []),
    ],
    coverage,
    reshape: threadsReshape(view),
    now: run.now,
  });
}

export function registerMessageTools(server: McpServer, deps: ToolDeps): void {
  readTool(
    server,
    deps,
    {
      name: "get_messages",
      description:
        "Patient-portal secure messages, one item per conversation (thread), newest " +
        "activity first: every conversation with a care team, and every letter and " +
        "notice, from every Message Center folder of every connected health system's " +
        "patient portal. Each item has `threadId`, `subject`, `folder`, " +
        "`firstMessageAt`/`lastMessageAt`, `messageCount`, `unreadCount`, " +
        "`attachmentCount`, the care team (`practitioners`), everyone who wrote in it " +
        "(`participants`, each with a `role`: patient, proxy, practitioner or " +
        "system), and `lastMessage`: the newest message's sender, time, direction " +
        "and a `preview` -- only its first 160 characters, `previewTruncated` saying " +
        "when there is more. For every message in full, pass the `threadId` to " +
        "get_message_thread. A conversation two health systems' portals both show is " +
        "answered once, from the health system whose own conversation it is " +
        "(`firstParty: true`); one only another organisation's portal shows is kept " +
        "with `firstParty: false` and `via`. Filter with `from`/`to` (on " +
        "`lastMessageAt`), `folder`, or `search` (subject and full message text). " +
        "Check `coverage` before concluding a message does not exist.",
      schema: MESSAGE_ARGS,
    },
    async (args, run) =>
      answer(
        deps,
        "get_messages",
        run,
        args,
        { from: args.from, to: args.to, folder: args.folder },
        { detail: false, search: args.search },
      ),
  );

  readTool(
    server,
    deps,
    {
      name: "get_message_thread",
      description:
        "One patient-portal conversation with every message in full, oldest first: " +
        "pass a `threadId` from get_messages. The item carries the conversation's " +
        "own fields (subject, folder, dates, counts, care team, participants) and " +
        "`messages`, each with `id`, `sent`, `direction` (from_patient or " +
        "to_patient), `from` (`role`, and the name where the owner's rules allow), " +
        "`unread`, the full `body` as plain text, and `attachments`. In the rare case " +
        "one conversation's messages come from two health systems' portals, there is " +
        "one item per health system.",
      schema: THREAD_ARGS,
    },
    async (args, run) =>
      answer(deps, "get_message_thread", run, args, { threadId: args.threadId }, { detail: true }),
  );

  readTool(
    server,
    deps,
    {
      name: ATTACHMENT_TOOL,
      description:
        "The file attached to a patient-portal secure message: pass an attachment `id` " +
        "from get_message_thread (`messages[].attachments[].id`). Read from what the " +
        "hourly portal pass fetched and stored -- never fetched now. The item has the " +
        "file's `name`, `contentType`, `size` and `status`: `stored`, `failed` (the " +
        "portal would not serve it; `errorCode` says how), `waiting_until_read` (its " +
        "message is still unread in the portal, so it has not been fetched) or " +
        "`not_fetched`. A stored text file (plain text, HTML, RTF) comes back as " +
        "`text`; a stored image (PNG, JPEG, GIF, WebP) comes back as an image content " +
        "block beside the item. A TIFF scan (told by its bytes, whatever its type says) " +
        "comes back one page at a time as a PNG image content block: `page` picks the " +
        "page (default 1), `maxEdge` its size, and the item has `pageCount`, `page`, " +
        '`width`, `height` and `rendered: "png"`; call again with the next `page` to ' +
        "read on. A PDF comes back as its text layer: `text` has each page behind a " +
        "`--- page N of M ---` line, `pages` lists each `page` with its `chars` and " +
        "`hasText`, and `pages` (argument) limits it to the pages named; a page with no " +
        "text layer (a scan inside a PDF) has `hasText: false` and `code: " +
        '"no_text_layer"`, and a password-protected PDF has `code: "encrypted"` ' +
        "and no text. A page past the end is an invalid_page error naming the page " +
        "count. A file that cannot be read has a `code` (document_corrupt, " +
        "document_unsupported_format, document_too_large) and a `note`; any other type " +
        "comes back as its type and size with a `note`.",
      schema: ATTACHMENT_ARGS,
    },
    async (args, run) => attachmentAnswer(deps, run, args),
  );
}
