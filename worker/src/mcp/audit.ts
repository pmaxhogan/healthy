/**
The wrapper every tool is registered through.

It does four things, in this order, so that no tool has to remember any of
them:

 1. Refuses everything when `settings.mcp_enabled` is false. One switch, and it
    is checked before a single row is read.
 2. Loads the exposure rules once per call and refuses a denied tool before it
    reads anything -- a denied tool costs one settings read and one policy read,
    not a cache scan. (`applyPolicy` enforces the same rule again on the way
    out; this is the cheap path, not the trusted one.)
 3. Turns any thrown error into an `isError` answer with a stable code. A
    health system's error body can quote the record that caused it, so no
    upstream message and no stack ever reaches the client. An unexpected one
    also carries its kind, from a closed list (`failure.ts`), in `detail`.
    When that kind is the database being too busy, a reading tool is first run
    once more, a moment later: see `AuditOptions`.
 4. Writes exactly one `mcp_audit` row per call: which tool, which health systems by
    id, how many items, whether it worked, how long it took -- and, when the
    caller passed a `jq` program, its SHA-256 and length (never its text, see
    `AuditJq`) with the item counts that went into and came out of it. The row
    has nowhere to put content and this function never offers it any. A row
    the database was too busy to take is written again, not dropped.

Retention is handled here too, sampled rather than scheduled: roughly one call
in eighty also prunes rows past a year. That keeps the daily cron free of a
dependency on this module and means an unused deployment never accumulates.
*/

import { isAppError } from "../lib/errors.ts";
import { isToolDenied } from "../policy/rules.ts";
import { sha256Hex } from "../sync/hash.ts";

import { describeFailure, isTransient } from "./failure.ts";
import { toolError } from "./respond.ts";

import type { ErrorCode } from "../lib/errors.ts";
import type { PolicyRules } from "../policy/rules.ts";
import type { AuditJq, ToolDeps } from "./deps.ts";
import type { ToolErrorCode, ToolOutcome } from "./respond.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** What the wrapper hands each tool: the rules it must answer under, and a clock. */
interface ToolRun {
  rules: PolicyRules;
  /** Unix seconds, read once so every timestamp in one answer agrees. */
  now: number;
}

/** A tool body: takes its validated arguments, returns an outcome. */
export type ToolBody<Args> = (args: Args, run: ToolRun) => Promise<ToolOutcome>;

/** How an `AppError` from the layers below is reported to the client. */
const ERROR_CODE_MAP: Partial<Record<ErrorCode, ToolErrorCode>> = {
  policy_denied: "policy_denied",
  not_found: "not_found",
  not_connected: "not_connected",
  needs_reauth: "not_connected",
  upstream_auth: "upstream_error",
  upstream_error: "upstream_error",
  upstream_unavailable: "upstream_error",
  rate_limited: "upstream_error",
};

function classify(error: unknown): ToolErrorCode {
  return (isAppError(error) ? ERROR_CODE_MAP[error.code] : undefined) ?? "internal_error";
}

/**
One call in ~85, using the CSPRNG.

`Math.random()` would do, but `sonarjs/pseudo-random` is right that reaching
for it in a Worker is a habit worth not having, and `crypto` is already here.
*/
function shouldPrune(): boolean {
  const [byte = 255] = crypto.getRandomValues(new Uint8Array(1));
  return byte < 3;
}

/** How one tool is run. Set by the registrar, never by a tool. */
export interface AuditOptions {
  /**
  Run the body once more when the database refused it as too busy. Only for a
  tool that reads: its second run cannot do anything its first did not, which
  is what `idempotentHint` on every reading tool already promises the client.
  A tool that acts is never run twice.
  */
  rerunWhenBusy?: boolean;
  /** Waits `ms`. Injected so a test does not sleep. */
  wait?: (ms: number) => Promise<void>;
}

/**
How long to stand back from a busy database, in ms. D1 queues what it cannot
run at once and refuses the rest; what was refused is taken a moment later,
once the queue has drained. Each gap is spread by up to half its length, so
calls refused together do not all come back together.
*/
const BUSY_RERUN_MS = 900;
const AUDIT_RETRY_MS: readonly number[] = [250, 900];

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** `ms`, plus up to half of it again. */
function spread(ms: number): number {
  const [byte = 0] = crypto.getRandomValues(new Uint8Array(1));
  return ms + Math.round((ms / 2) * (byte / 255));
}

/**
Wrap one tool body into the callback `McpServer.registerTool` takes.

The audit write is awaited inside the same request: a Durable Object can be
evicted the moment the response is written, so a fire-and-forget row is a row
that sometimes does not exist -- and an audit trail with gaps is worse than
none, because it looks complete.
*/
export function withAudit<Args>(
  deps: ToolDeps,
  tool: string,
  body: ToolBody<Args>,
  options: AuditOptions = {},
): (args: Args) => Promise<CallToolResult> {
  const wait = options.wait ?? sleep;

  const attempt = async (args: Args): Promise<ToolOutcome> => {
    // Fresh settings and fresh rules for every call: a Durable Object session
    // lives for as long as the client keeps it open.
    deps.beginCall();
    if (!(await deps.mcpEnabled())) return toolError("mcp_disabled");
    const rules = await deps.rules();
    return isToolDenied(rules, tool)
      ? toolError("policy_denied")
      : body(args, { rules, now: deps.now() });
  };

  /** One attempt, with a failure turned into its answer and its description. */
  const guarded = async (
    args: Args,
    startedMs: number,
    rerun: boolean,
  ): Promise<{ outcome: ToolOutcome; busy: boolean }> => {
    try {
      return { outcome: await attempt(args), busy: false };
    } catch (error) {
      const code = classify(error);
      const failure = describeFailure(error);
      // The logger redacts, and nothing of the error's message goes in regardless:
      // the code, and `describeFailure`'s closed vocabulary (see failure.ts).
      deps.log.warn("mcp.tool_failed", {
        tool,
        errorCode: code,
        errorKind: failure.kind,
        errorName: failure.name,
        errorAt: failure.at.join(" < "),
        ms: Date.now() - startedMs,
        rerun,
      });
      return {
        // An unexpected failure says which kind it was, so the caller can tell a
        // busy database (call again) from a fault (report it).
        outcome: toolError(code, code === "internal_error" ? { detail: failure.kind } : {}),
        busy: code === "internal_error" && isTransient(failure.kind),
      };
    }
  };

  return async (args: Args): Promise<CallToolResult> => {
    const startedMs = Date.now();
    const first = await guarded(args, startedMs, false);
    let { outcome } = first;
    if (first.busy && options.rerunWhenBusy === true) {
      await wait(spread(BUSY_RERUN_MS));
      ({ outcome } = await guarded(args, startedMs, true));
    }

    await writeAudit(deps, tool, outcome, Date.now() - startedMs, jqProgramOf(args), wait);
    return outcome.result;
  };
}

/** The caller's `jq` program, if the arguments carry one. */
function jqProgramOf(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null || !("jq" in args)) return undefined;
  return typeof args.jq === "string" ? args.jq : undefined;
}

async function auditJq(program: string | undefined, outcome: ToolOutcome): Promise<AuditJq | null> {
  if (program === undefined) return null;
  return {
    sha256: await sha256Hex(program),
    length: program.length,
    inputCount: outcome.jq?.inputCount ?? null,
    outputCount: outcome.jq?.outputCount ?? null,
  };
}

async function writeAudit(
  deps: ToolDeps,
  tool: string,
  outcome: ToolOutcome,
  durationMs: number,
  program: string | undefined,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  try {
    const entry = {
      jq: await auditJq(program, outcome),
      tool,
      clientId: deps.caller.clientId,
      grantId: deps.caller.grantId,
      healthSystemIds: outcome.healthSystemIds,
      resultCount: outcome.resultCount,
      ok: outcome.errorCode === null,
      errorCode: outcome.errorCode,
      durationMs,
    };
    await recordAuditPatiently(deps, entry, wait);
    if (shouldPrune()) await deps.pruneAudit();
  } catch (error) {
    // A failed audit write must not turn a good answer into an error: the tool
    // has already run and the data has already been filtered. It is logged as a
    // warning, which is the signal that the trail has a hole in it.
    const failure = describeFailure(error);
    deps.log.warn("mcp.audit_write_failed", {
      tool,
      errorCode: classify(error),
      errorKind: failure.kind,
      errorName: failure.name,
      errorAt: failure.at.join(" < "),
    });
  }
}

/**
Write the row, again if the database was too busy to take it.

The moment a burst of calls has D1 refuse statements is the moment their rows
are written, and a row that is not written is a hole in the trail. A refusal
of that kind is made before the statement runs, so writing it again cannot
write it twice; any other failure is not retried, because it might.
*/
async function recordAuditPatiently(
  deps: ToolDeps,
  entry: Parameters<ToolDeps["recordAudit"]>[0],
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  for (const pause of AUDIT_RETRY_MS) {
    try {
      await deps.recordAudit(entry);
      return;
    } catch (error) {
      if (!isTransient(describeFailure(error).kind)) throw error;
      await wait(spread(pause));
    }
  }
  await deps.recordAudit(entry);
}
