/**
`get_referrals`, `get_portal_orders` and `get_portal_documents`: three of the
patient portal's own pages, as the hourly portal pass last stored them.

Each reads only what the pass stored (`worker/src/mcp/portal-page-items.ts`
explains the items, the policy and the coverage); none talks to a portal.
*/

import { z } from "zod";

import { jqArg, toolArgs, windowArgs } from "../args.ts";
import { effectiveLimit, selectHealthSystems } from "../collect.ts";
import { collectPage, pageCoverage } from "../portal-page-items.ts";
import { respond } from "../respond.ts";

import { readTool } from "./register.ts";

import type { PolicyRules } from "../../policy/rules.ts";
import type { SharedArgs, WindowArgs } from "../args.ts";
import type { PortalPageName, ToolDeps } from "../deps.ts";
import type { ReshapeRow, Reshaped, ToolOutcome } from "../respond.ts";
import type { ToolName } from "../tool-names.ts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Told to a caller who asked for `raw`: a portal item has no FHIR resource behind it. */
const NO_RAW_WARNING = "portal_items_have_no_raw";

const REFERRAL_ARGS = toolArgs({
  ...windowArgs("referral date (`createdOn`, else `validFrom`)"),
  ...jqArg("get_referrals"),
  status: z
    .enum(["open", "closed"])
    .optional()
    .describe("Only referrals the portal reports with this status."),
});

const ORDER_ARGS = toolArgs({
  ...windowArgs("order date (`orderedAt`)"),
  ...jqArg("get_portal_orders"),
});

const DOCUMENT_ARGS = toolArgs({
  ...windowArgs("`date`"),
  ...jqArg("get_portal_documents"),
  kind: z
    .enum(["letter", "document", "result_scan"])
    .optional()
    .describe(
      "Only one kind: letter (the portal's letters), document (My Documents: scanned " +
        "and uploaded paperwork, including referral and authorization documents) or " +
        "result_scan (a scan attached to a test result).",
    ),
  unread: z
    .boolean()
    .optional()
    .describe("Only documents the portal marks unread (true) or read (false)."),
});

/**
A filter on what the policy released, as `get_messages`' `search` is: it runs
in `respond`'s `reshape`, after the exposure policy, on the filtered item. A
field the policy withholds is not there to match, so a filter on it keeps
nothing -- it can never tell the caller what the withheld value was.
*/
type ItemFilter = (item: Record<string, unknown>) => boolean;

async function answer(
  deps: ToolDeps,
  tool: ToolName,
  page: PortalPageName,
  run: { rules: PolicyRules; now: number },
  args: SharedArgs & WindowArgs,
  keep: ItemFilter | null,
): Promise<ToolOutcome> {
  const all = await deps.healthSystems();
  const selected = selectHealthSystems(all, run.rules, args.healthSystems);
  const collected = await collectPage(deps, page, selected, run.rules, {
    from: args.from,
    to: args.to,
  });
  const { coverage, warnings } = await pageCoverage(deps, page, selected, run.rules, run.now);
  return respond({
    tool,
    rules: run.rules,
    items: collected.items,
    sources: collected.sources,
    limit: effectiveLimit(args.limit),
    jq: args.jq,
    healthSystemIds: collected.healthSystemIds,
    warnings: [...(args.raw === true ? [NO_RAW_WARNING] : []), ...warnings],
    coverage,
    ...(keep !== null && { reshape: filtered(keep) }),
    now: run.now,
  });
}

/** The released rows `keep` accepts. */
function filtered(keep: ItemFilter): (rows: readonly ReshapeRow[]) => Reshaped {
  return (rows) => {
    const kept = rows.filter(
      (row) =>
        typeof row.item === "object" &&
        row.item !== null &&
        keep(row.item as Record<string, unknown>),
    );
    return {
      items: kept.map((row) => row.item),
      raw: kept.map((row) => row.raw),
      total: kept.length,
      warnings: [],
    };
  };
}

/** True when a filter is unset or the item's own (released) value is the one it asks for. */
function matches(wanted: unknown, actual: unknown): boolean {
  return wanted === undefined || wanted === actual;
}

/** A filter from the arguments that were given, or null when none was. */
function filterOf(...pairs: [unknown, string][]): ItemFilter | null {
  const given = pairs.filter(([wanted]) => wanted !== undefined);
  return given.length === 0
    ? null
    : (item) => given.every(([wanted, field]) => matches(wanted, item[field]));
}

export function registerPortalPageTools(server: McpServer, deps: ToolDeps): void {
  readTool(
    server,
    deps,
    {
      name: "get_referrals",
      description:
        "Referrals as the patient portal lists them, from every connected health " +
        "system's portal. Each item has `id`, `referralNumber`, `status` (open, closed, " +
        "code_<n> for a status the portal reports as a number not yet named, or " +
        "unknown) with the portal's own `statusCode` and `statusText`, `createdOn`, " +
        "`validFrom`/`validThrough` (the dates the referral is valid for), " +
        "`referredBy` and `referredTo` (name, specialty, department, facility where " +
        "the portal names them), `specialty`, and `services` (each `{code, " +
        "description}`, the code usually a CPT). `authorizationVisible` is the " +
        "portal's own flag for whether it shows insurance authorizations on " +
        "referrals at all; when false, `authorization` is null because the portal " +
        "does not say -- look for an authorization in get_portal_documents (a " +
        "document whose `docType` names one) instead. `detailsRead` is false until " +
        "the hourly pass has opened the referral's details. `noLongerListed` marks " +
        "one the portal stopped listing. Filter with `from`/`to` (on `createdOn`) " +
        "or `status`. Check `coverage` and the `portal_page_gap:` warnings before " +
        "concluding a referral does not exist.",
      schema: REFERRAL_ARGS,
    },
    async (args, run) =>
      answer(deps, "get_referrals", "referrals", run, args, filterOf([args.status, "status"])),
  );

  readTool(
    server,
    deps,
    {
      name: "get_portal_orders",
      description:
        "Upcoming orders -- tests and procedures still to be done -- as the patient " +
        'portal lists them (its "upcoming tests" / health upkeep page). Each item has ' +
        "`id`, `name`, `status` (upcoming, or no_longer_listed once the portal stopped " +
        "listing it, which usually means done or cancelled), `orderedAt`, " +
        '`earliestDate`, `latestDate` (the portal\'s "due by"), `standing` and ' +
        "`standingInfo` for a repeating order, the full `instructions` as plain text, " +
        "`category` (Lab, Procedure, Other), `orderedBy`, and `organization` with " +
        "`firstParty: false` for an order another organisation linked to the chart " +
        "placed. These are the portal's own list; FHIR orders are in " +
        "get_service_requests. Filter with `from`/`to` (on `orderedAt`).",
      schema: ORDER_ARGS,
    },
    async (args, run) => answer(deps, "get_portal_orders", "orders", run, args, null),
  );

  readTool(
    server,
    deps,
    {
      name: "get_portal_documents",
      description:
        "Documents the patient portal holds, metadata only: its letters, My Documents " +
        "(scanned and uploaded paperwork -- referral letters and insurance " +
        "authorizations arrive here), and scans attached to test results. Each item " +
        "has `id`, `kind` (letter, document or result_scan), `docType` (My Documents' " +
        "own label, e.g. one naming an authorization), `title`, `date`, `unread` (the " +
        "portal's own flag: listing never marks anything read), `contentType` and " +
        "`fileExtension`, a letter's `author` and `department`, a scan's `result` " +
        "(`name`, `date`, `type`), and `fetchable`: whether get_portal_document_content " +
        "will fetch it (false while the portal marks it unread). The content is not " +
        "returned here: pass the `id` to get_portal_document_content. A result scan is known only once the hourly pass has opened its result, " +
        "which it never does while the result is unread: see the `portal_page_gap:` " +
        "warnings (`unread_not_opened`, `backfill_pending`). Filter with `from`/`to` " +
        "(on `date`), `kind` or `unread`.",
      schema: DOCUMENT_ARGS,
    },
    async (args, run) =>
      answer(
        deps,
        "get_portal_documents",
        "documents",
        run,
        args,
        filterOf([args.kind, "kind"], [args.unread, "unread"]),
      ),
  );
}
