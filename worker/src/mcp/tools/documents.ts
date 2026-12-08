/**
`get_documents` and `get_document_text`.

Split in two because the second one costs something. Document metadata is
refreshed on the daily schedule like everything else, but the body of a
clinical note lives in a `Binary` that Epic meters: an organisation returns
error 4135 once the day's document quota is spent. So the note is fetched on
demand, once, and the decoded text is cached for thirty days -- and the cap is
reported as `document_cap_reached` rather than as a generic upstream failure, so
a caller knows to try tomorrow rather than to retry now.

`get_document_text` is the only tool on this server that can reach a health
system during a request. Everything else reads the cache.
*/

import { z } from "zod";

import { jqArg, toolArgs, windowArgs } from "../args.ts";
import { selectHealthSystems, spec } from "../collect.ts";
import { respond, toolError } from "../respond.ts";

import { collectionTool, readTool } from "./register.ts";

import type { FieldRule, PolicyRules } from "../../policy/rules.ts";
import type { DocumentTextFailure, ToolDeps } from "../deps.ts";
import type { ToolErrorCode } from "../respond.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Why the fetch failed, as a stable tool error code. */
const FAILURE_CODES: Record<DocumentTextFailure, ToolErrorCode> = {
  cap_reached: "document_cap_reached",
  not_found: "not_found",
  unsupported: "unsupported_document",
  upstream: "upstream_error",
  corrupt: "document_corrupt",
  too_large: "document_too_large",
  render_failed: "document_render_failed",
};

const DOCUMENT_TEXT_ARGS = z.strictObject({
  healthSystem: z
    .string()
    .min(1)
    .describe("Health system id, or a case-insensitive substring of its display name."),
  id: z
    .string()
    .min(1)
    .describe(
      "The document `id` get_documents reported, or one of its attachments[].url " +
        '(a Binary reference such as "Binary/<id>"), or a presentedForm url from ' +
        "get_diagnostic_reports. Either form resolves to the same document.",
    ),
  ...jqArg("get_document_text"),
});

/**
Whether a Binary that a DiagnosticReport's `presentedForm` names may be read.

Not when the owner hides DiagnosticReports, or hides `presentedForm` anywhere (a
rule on it in any tool, health system or type scope: this errs towards
withholding rather than work out which scope a body falls in), because the body
would otherwise be reachable through a report the policy withholds.
*/
function reportsReadable(rules: PolicyRules): boolean {
  return (
    !rules.resources.has("DiagnosticReport") &&
    rules.fields.every((rule) => !hidesPresentedForm(rule))
  );
}

/** A field rule that could hide a report's `presentedForm`, whatever tool or health system it names. */
function hidesPresentedForm(rule: FieldRule): boolean {
  return (
    (rule.resourceType === null || rule.resourceType === "DiagnosticReport") &&
    (rule.path[0] === "presentedForm" || rule.path[0] === "presentedFormRefs")
  );
}

export function registerDocumentTools(server: McpServer, deps: ToolDeps): void {
  collectionTool(server, deps, {
    name: "get_documents",
    description:
      "Clinical document metadata: type, date, author, description and what " +
      "attachments exist. Patient-portal secure messages are not documents: " +
      "get_messages returns those. Pass the document `id` (or an attachment url) to " +
      "get_document_text for the text of one document, which costs the organisation " +
      "a metered request.",
    schema: toolArgs({ ...windowArgs("`date`"), ...jqArg("get_documents") }),
    specs: () => [spec("DocumentReference", { dateOf: (item) => item.date })],
  });

  readTool(
    server,
    deps,
    {
      name: "get_document_text",
      fetchesOnFirstRead: true,
      description:
        "The plain text of one clinical document, decoded from its attachment: HTML, " +
        "RTF and plain text, and a PDF's text layer. A PDF's `text` has every page " +
        "behind a `--- page N of M ---` line, and `pageCount` and `pages` (each " +
        "`page`, `chars` and `hasText`) beside it; a page with no text layer (a scan " +
        'wrapped in a PDF) has `hasText: false` and `code: "no_text_layer"`, and when ' +
        "no page has text the item's `code` says so; a password-protected PDF has " +
        '`code: "encrypted"` and no text. Any other type (an image, a TIFF) is ' +
        "refused as unsupported_document, before a request is spent whenever the " +
        "document's own record says what it is. " +
        "Also reads a Binary that a diagnostic report's `presentedForm` names (its " +
        "`url`, as get_diagnostic_reports gives it); the item's `source` says which " +
        "kind of record the `id` is. Cached for thirty days after the first read. Organisations cap how many " +
        "documents may be fetched per day; when that cap is spent this answers " +
        "document_cap_reached.",
      schema: DOCUMENT_TEXT_ARGS,
    },
    async (args, run) => {
      const matches = selectHealthSystems(await deps.healthSystems(), run.rules, [
        args.healthSystem,
      ]);
      const [healthSystem] = matches;
      if (healthSystem === undefined) {
        return toolError("not_found", { detail: "no health system matches that name or id" });
      }
      if (matches.length > 1) {
        return toolError("not_found", {
          detail:
            "that name matches more than one health system; use the id from list_health_systems",
        });
      }

      const result = await deps.documentText({
        healthSystemId: healthSystem.id,
        documentId: args.id,
        reports: reportsReadable(run.rules),
      });
      if (!result.ok) {
        return toolError(FAILURE_CODES[result.reason], {
          healthSystemIds: [healthSystem.id],
          ...(result.detail !== undefined && { detail: result.detail }),
        });
      }

      return respond({
        tool: "get_document_text",
        rules: run.rules,
        items: [
          {
            resourceType: "DocumentReference",
            kind: "document_text",
            healthSystem: healthSystem.displayName,
            healthSystemId: healthSystem.id,
            id: result.documentId,
            source: result.source ?? "DocumentReference",
            contentType: result.contentType,
            cached: result.cached,
            chars: result.text.length,
            ...(result.pageCount !== undefined && { pageCount: result.pageCount }),
            ...(result.pages !== undefined && { pages: result.pages }),
            ...(result.code !== undefined && { code: result.code }),
            text: result.text,
          },
        ],
        jq: args.jq,
        healthSystemIds: [healthSystem.id],
        now: run.now,
      });
    },
  );
}
