/**
Why a tool call failed, in words that are safe to log and to answer with.

`withAudit` turns every unexpected throw into `internal_error`, and that is
right for the message: an error can quote the record that caused it. But a
code alone cannot tell a database that refused a query from a bug in a tool,
and a failure that only happens in production (a platform limit, a database
that is busy) then leaves nothing to find it by.

So a failure is described by three things, none of which is the message:

 - `kind`: one of a closed list. The message (and its causes') is matched
   against fixed signatures of the platform's own errors, each of which maps
   to a constant written here; nothing is ever copied out of the message
   except an `SQLITE_*` result-code name, which is SQLite's own closed
   vocabulary. An error this file does not recognise is `unclassified`.
 - `name`: the error's class name, when it is a plain identifier.
 - `at`: the names of the functions on the stack, innermost first. A stack
   line's function name is an identifier from this codebase or the runtime;
   its first line, which repeats the message, is never read.

`kind` goes to the client in the answer's `detail` (it says whether calling
again can help); `name` and `at` go to the log only.
*/

import { isAppError } from "../lib/errors.ts";

export interface Failure {
  kind: string;
  name: string;
  at: string[];
}

/**
Signatures of errors the platform raises, most specific first. The left side
is matched against the message; only the right side is ever reported.
*/
const SIGNATURES: readonly (readonly [RegExp, string])[] = [
  [/D1 DB is overloaded\. Too many requests queued/iu, "d1_overloaded_queue"],
  [/D1 DB is overloaded\. Requests queued for too long/iu, "d1_overloaded_wait"],
  [/D1 DB is overloaded\. Too many resources/iu, "d1_overloaded_resources"],
  [/D1 DB is overloaded/iu, "d1_overloaded"],
  [/Too many API requests by single Worker invocation/iu, "d1_query_limit"],
  [/D1 DB's isolate exceeded its memory limit/iu, "d1_memory_reset"],
  [/D1 DB exceeded its CPU time limit/iu, "d1_cpu_reset"],
  [/exceeded the maximum response size/iu, "d1_response_too_large"],
  [/storage operation exceeded timeout/iu, "d1_storage_timeout"],
  [/caused object to be reset|D1 DB reset because/iu, "d1_reset"],
  [/Cannot resolve D1 DB|Replica disconnected/iu, "d1_unreachable"],
  [/client disconnected/iu, "client_disconnected"],
  [/Network connection lost/iu, "network_lost"],
  [/Too many subrequests/iu, "subrequest_limit"],
  [/on behalf of a different request/iu, "cross_request_io"],
  [/connection limit/iu, "connection_limit"],
  [
    /Memory limit would be exceeded|exceeded its memory limit|allocation failed|out of memory/iu,
    "out_of_memory",
  ],
  [/Durable Object is overloaded/iu, "durable_object_overloaded"],
  [/Durable Object reset|object to be reset|broken\.|storage caused/iu, "durable_object_reset"],
  [/exceeded (its )?CPU|CPU time limit/iu, "cpu_limit"],
  [/overloaded/iu, "overloaded"],
  [/timed out|timeout/iu, "timeout"],
  [/hung|never generate a response|was cancell?ed/iu, "cancelled"],
];

/** SQLite's own result-code names: a closed vocabulary, so one may be reported. */
const SQLITE_CODE = /\bSQLITE_[A-Z_]{2,60}\b/u;
const D1_PREFIX = /\bD1_(?:ERROR|EXEC_ERROR|TYPE_ERROR|COLUMN_NOTFOUND)\b/u;

/** How far down a `cause` chain to look. A cycle stops here too. */
const MAX_CAUSES = 4;
const MAX_FRAMES = 6;
/** A stack line: `    at name (where)` or `    at async name (where)`. */
const FRAME = /^\s{1,8}at (?:async )?([\w$.]{1,60}) /u;
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,59}$/u;

/** The message of an error and of what caused it, for matching only. */
function messages(error: unknown): string[] {
  const out: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSES && current instanceof Error; depth += 1) {
    out.push(current.message);
    current = current.cause;
  }
  if (typeof current === "string") out.push(current);
  return out;
}

function kindOf(error: unknown): string {
  if (isAppError(error)) return `app:${error.code}`;
  if (error instanceof Error && error.name === "HcStoreError") return "store";
  const text = messages(error).join("\n");
  for (const [signature, kind] of SIGNATURES) {
    if (signature.test(text)) return kind;
  }
  const sqlite = SQLITE_CODE.exec(text)?.[0];
  if (sqlite !== undefined) return `sqlite:${sqlite.slice("SQLITE_".length).toLowerCase()}`;
  if (D1_PREFIX.test(text)) return "d1_other";
  return "unclassified";
}

/** Function names off a stack, innermost first. Never the first line. */
function framesOf(error: unknown): string[] {
  if (!(error instanceof Error) || typeof error.stack !== "string") return [];
  const out: string[] = [];
  for (const line of error.stack.split("\n")) {
    const name = FRAME.exec(line)?.[1];
    if (name === undefined) continue;
    out.push(name);
    if (out.length === MAX_FRAMES) break;
  }
  return out;
}

/** Describe a thrown value without repeating anything it says. */
export function describeFailure(error: unknown): Failure {
  const name = error instanceof Error && IDENTIFIER.test(error.name) ? error.name : "non_error";
  return { kind: kindOf(error), name, at: framesOf(error) };
}

/**
Kinds that say the database could not take the request just then, and not that
anything is wrong with the request: it was refused before it ran, or the
connection to it went. The same call a moment later is expected to work.
*/
const TRANSIENT: ReadonlySet<string> = new Set([
  "d1_overloaded",
  "d1_overloaded_queue",
  "d1_overloaded_wait",
  "d1_overloaded_resources",
  "d1_reset",
  "d1_unreachable",
  "network_lost",
]);

/** Whether a failure of this kind is worth one more attempt. */
export function isTransient(kind: string): boolean {
  return TRANSIENT.has(kind);
}
