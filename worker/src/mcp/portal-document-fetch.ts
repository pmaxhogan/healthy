/**
The half of `get_portal_document_content` that reaches the patient portal: the
stored file if there is one, else one fetch through the health system's stored
portal session, judged and sealed (`worker/src/db/repos/portal-document-files.ts`).

### What it never does

 - **Sign in.** The session is the one the hourly pass left in the sealed jar,
   used as a read-only snapshot: the jar is never saved back (`persistJar` is
   never called), so nothing here can overwrite a jar a sign-in or the pass
   wrote meanwhile; no liveness probe is spent; the account's state, failure
   streaks and alerts are never touched. A session the portal says has ended
   is `portal_session_expired`, and re-establishing it is the schedule's job,
   or the owner's.
 - **Page a list.** My Documents keeps ONE paging position per session, shared
   with the hourly pass reading it. The fetch uses the handles the pass stored
   and makes only a token-page GET, a details POST and (for a file) the download
   GET, none of which is a list call. So it can run beside a pass without moving
   the pass's position. The cookie jar is this call's own copy.
 - **Trust the answer.** The client (`worker/src/ehr/mychart/client.ts`) refuses a
   non-200, a login page, an empty body and a page where a file belongs; here
   what the bytes ARE is decided from the bytes (`inspectDocument`), never from
   the type the portal reported or the extension, and only a TIFF, a PDF, an
   image a model can view, or -- for a letter or a document the portal names as
   HTML -- a web page is stored. Anything else is a stable code and nothing is
   stored.
 - **Log anything of the document.** Logs carry the health system id, stable
   codes, sizes, counts and durations: never a title, a portal id or a byte.

### One fetch at a time, and a failure remembered

A claim row (`claim`) is taken before the first request, so parallel calls for
one cold document start one download; the others answer `fetch_in_progress`. A
failure is remembered for `FAILURE_MEMORY_SECONDS` (five minutes) with its code,
and answered from memory meanwhile: a client cannot make the portal answer the
same refusal twice a minute.
*/

import { FAILURE_MEMORY_SECONDS } from "../db/repos/portal-document-files.ts";
import { isAppError } from "../lib/errors.ts";
import { openPortalSession, portalDeps } from "../sync/portal-signin.ts";

import { fetchFailureCode, judgeContent, storedKind } from "./portal-document-judge.ts";

import type { Ctx } from "../db/client.ts";
import type { Repos } from "../db/index.ts";
import type { PortalDocumentContent } from "../ehr/mychart/index.ts";
import type { SyncDeps } from "../sync/deps.ts";
import type { PortalDocumentFetchRequest, PortalDocumentFetchResult } from "./deps.ts";

/**
The document's file: from the store with no request at all, or fetched now
under a claim. Never throws for a portal failure.
*/
export async function portalDocumentContent(
  ctx: Ctx,
  repos: Repos,
  request: PortalDocumentFetchRequest,
  deps: SyncDeps = {},
): Promise<PortalDocumentFetchResult> {
  const { healthSystemId, documentKey } = request;
  const files = repos.portalDocumentFiles;
  const head = await files.header(healthSystemId, documentKey);
  const now = ctx.now();
  if (head?.state === "stored") {
    const bytes = await files.content(healthSystemId, documentKey);
    if (bytes !== null) {
      return {
        status: "stored",
        bytes,
        kind: await storedKind(bytes),
        fetchedAt: head.fetchedAt,
        servedFrom: "store",
      };
    }
    ctx.log.warn("mcp.portal_document_store_damaged", { healthSystemId });
    return { status: "failed", code: "document_store_damaged", retryAfter: now, remembered: true };
  }
  if (request.refuseFetch !== undefined)
    return { status: "not_fetched", code: request.refuseFetch };
  if (head?.state === "failed" && head.attemptedAt > now - FAILURE_MEMORY_SECONDS) {
    return {
      status: "failed",
      code: head.errorCode,
      retryAfter: head.attemptedAt + FAILURE_MEMORY_SECONDS,
      remembered: true,
    };
  }
  return (await files.claim(healthSystemId, documentKey, now))
    ? fetchUnderClaim(ctx, repos, request, now, deps)
    : { status: "not_fetched", code: "fetch_in_progress" };
}

/** The fetch itself, with the claim taken at `claimedAt` held; ends it either way. */
async function fetchUnderClaim(
  ctx: Ctx,
  repos: Repos,
  request: PortalDocumentFetchRequest,
  claimedAt: number,
  deps: SyncDeps,
): Promise<PortalDocumentFetchResult> {
  const { healthSystemId, documentKey, kind, handle } = request;
  const files = repos.portalDocumentFiles;
  const started = Date.now();
  const failed = async (code: string): Promise<PortalDocumentFetchResult> => {
    await files.fail(healthSystemId, documentKey, claimedAt, code);
    if (code === "handle_stale" && kind === "result_scan") {
      // A scan's handle is refreshed only when its result is reopened: ask the
      // next pass to reopen it.
      await repos.portalPages.requestResultRecheck(healthSystemId, documentKey);
    }
    ctx.log.info("mcp.portal_document_fetch", {
      healthSystemId,
      kind,
      outcome: "failed",
      errorCode: code,
      ms: Date.now() - started,
    });
    return {
      status: "failed",
      code,
      retryAfter: ctx.now() + FAILURE_MEMORY_SECONDS,
      remembered: false,
    };
  };
  let content: PortalDocumentContent;
  try {
    const opened = await openPortalSession(ctx, healthSystemId, portalDeps(deps));
    const load = opened.session.client.loadPortalDocumentContent;
    if (load === undefined) return await failed("not_fetchable");
    // Deliberately no `persistJar`: see the module comment.
    content = await load({ kind, handle });
  } catch (error) {
    const code = fetchFailureCode(error);
    if (code === "internal") {
      // The error's name and code only: a message could quote what it failed on.
      ctx.log.warn("mcp.portal_document_fetch_error", {
        healthSystemId,
        errorName: error instanceof Error ? error.name : typeof error,
        errorCode: isAppError(error) ? error.code : "unknown",
      });
    }
    return failed(code);
  }
  const judged = await judgeContent(content, kind, handle.fileExtension);
  if ("code" in judged) return failed(judged.code);
  const { stored, chunks } = await files.store(
    healthSystemId,
    documentKey,
    claimedAt,
    judged.bytes,
  );
  ctx.log.info("mcp.portal_document_fetch", {
    healthSystemId,
    kind,
    outcome: stored ? "stored" : "claim_lost",
    size: judged.bytes.length,
    chunks,
    ms: Date.now() - started,
  });
  return {
    status: "stored",
    bytes: judged.bytes,
    kind: judged.kind,
    fetchedAt: ctx.now(),
    servedFrom: "portal",
  };
}
