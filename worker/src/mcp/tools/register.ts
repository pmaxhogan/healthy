/**
How a tool gets onto the server.

Three functions, and every tool uses one of them:

 - `readTool` registers a hand-written body. It is the one that stamps the
   read-only annotations, so no reading tool can be registered without them.
 - `collectionTool` registers the common shape: pick health systems, read the cache,
   normalize, window, filter, respond. Nineteen of the tools are nothing but a
   description and a `CollectSpec`, and writing each of them out longhand would
   be nineteen chances to forget the policy call.
 - `actionTool` registers a tool that makes this server do something. There
   are two: `sync_health_systems`, and `refresh_messages`, which is argued
   for in its own header. A third should be argued for too.

The annotations are not decoration. `readOnlyHint` is what lets a client run a
tool without a confirmation prompt, so it is stamped by the registrar and is
never a per-tool choice: a tool is read-only because it went through
`readTool`, and one that acts cannot claim to be.
*/

import { withAudit } from "../audit.ts";
import { collect, effectiveLimit, selectHealthSystems } from "../collect.ts";
import { respond } from "../respond.ts";

import type { SharedArgs, WindowArgs } from "../args.ts";
import type { ToolBody } from "../audit.ts";
import type { CollectSpec } from "../collect.ts";
import type { ToolDeps } from "../deps.ts";
import type { RespondInput } from "../respond.ts";
import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";

/**
Every reading tool on this server, always.

`openWorldHint: false` is the honest answer: with the exceptions of
`get_document_text` and `get_portal_document_content` (each fetches one document
on its first read and keeps it), a reading tool reads the local cache and cannot
reach outside it.
*/
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
A tool that acts.

Not read-only, so a client asks before running it. Not destructive: nothing
it starts deletes or overwrites what the owner has, it re-reads it. Not
idempotent: the second identical call is refused by a cooldown rather than
repeated. Open world: what it starts makes requests to health systems.
*/
const ACTION_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export interface ReadToolOptions<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /**
  True for the two reading tools whose first read of a document fetches it from
  outside and keeps it. Such a tool is not run a second time when the database
  was too busy (`AuditOptions.rerunWhenBusy`): a refusal that came after the
  fetch would have the second run ask the health system again, and spend the
  day's document allowance twice.
  */
  fetchesOnFirstRead?: boolean;
}

/** Register one tool with a hand-written body. */
export function readTool<S extends z.ZodType>(
  server: McpServer,
  deps: ToolDeps,
  options: ReadToolOptions<S>,
  body: ToolBody<z.output<S>>,
): void {
  server.registerTool(
    options.name,
    {
      description: options.description,
      inputSchema: options.schema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    // `ToolCallback` is a conditional type over the schema, and TypeScript cannot
    // resolve it while the schema is still a type parameter, so a concrete callback
    // is never assignable to it from inside a generic function. The assertion is
    // safe in the direction that matters: `body` is typed `ToolBody<z.output<S>>`
    // at every call site, which is exactly the argument type the SDK will parse
    // `inputSchema` into before calling it.
    // A tool that only reads what is stored is run once more when the database
    // was too busy for it.
    withAudit(deps, options.name, body, {
      rerunWhenBusy: options.fetchesOnFirstRead !== true,
    }) as ToolCallback<S>,
  );
}

/**
Register a tool that makes this server act.

The same audit wrapper as every other tool: the MCP switch, the `tool` deny
rule, the stable error codes and the audit row all apply unchanged.
*/
export function actionTool<S extends z.ZodType>(
  server: McpServer,
  deps: ToolDeps,
  options: ReadToolOptions<S>,
  body: ToolBody<z.output<S>>,
): void {
  server.registerTool(
    options.name,
    {
      description: options.description,
      inputSchema: options.schema,
      annotations: ACTION_ANNOTATIONS,
    },
    // See `readTool` for why this assertion is needed and why it is safe.
    withAudit(deps, options.name, body) as ToolCallback<S>,
  );
}

export interface CollectionToolOptions<
  S extends z.ZodType<SharedArgs & WindowArgs>,
> extends ReadToolOptions<S> {
  /** Which resource types to read, and how, given the caller's arguments. */
  specs: (args: z.output<S>) => CollectSpec[];
  /**
  Extra notes to put in the answer's `warnings`, e.g. "this window defaults to
  upcoming only". Stable strings, never anything from the record.
  */
  notes?: (args: z.output<S>) => string[];
  /**
  A step of the tool's own between the exposure policy and `jq` (see
  `RespondInput.reshape`): filtering on a normalized field, grouping.
  */
  reshape?: (args: z.output<S>) => RespondInput["reshape"];
}

/**
Register a tool that is "read these resource types and hand them back".

The body is identical for all of them, which is the point: the policy call
lives in `respond`, `respond` is called here, and a new tool cannot be added in
a way that skips it without visibly not using this function.
*/
export function collectionTool<S extends z.ZodType<SharedArgs & WindowArgs>>(
  server: McpServer,
  deps: ToolDeps,
  options: CollectionToolOptions<S>,
): void {
  readTool(server, deps, options, async (args, run) => {
    // Assignable by the constraint on S; named so the window and the shared
    // arguments can be read without the concrete schema type in hand.
    const shared: SharedArgs = args;
    const window: WindowArgs = args;

    const healthSystems = selectHealthSystems(
      await deps.healthSystems(),
      run.rules,
      shared.healthSystems,
    );
    const collected = await collect(deps, healthSystems, {
      specs: options.specs(args),
      from: window.from,
      to: window.to,
      raw: shared.raw,
    });

    return respond({
      tool: options.name,
      rules: run.rules,
      items: collected.items,
      ...(shared.raw === true && { rawItems: collected.rawItems }),
      sources: collected.sources,
      limit: effectiveLimit(shared.limit),
      jq: shared.jq,
      healthSystemIds: collected.healthSystemIds,
      warnings: options.notes?.(args),
      coverage: collected.coverage,
      reshape: options.reshape?.(args),
      now: run.now,
    });
  });
}
