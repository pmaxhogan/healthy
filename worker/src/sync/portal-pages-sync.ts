/**
The portal pass's last step: referrals, upcoming orders and documents.

Run with the session the visits and messages used, after every calendar write
(`worker/src/sync/calendar-sync.ts` calls `readPortalPages` last), one page at
a time and each in its own `try`: a page the portal answers badly costs that
page's freshness and nothing else -- not the other pages, not the visits, not
the messages, not the calendar. Never a sign-in of its own, and never a call
that marks anything read (see `worker/src/ehr/mychart/documents.ts`).

### When it stops asking

Every page request is bounded (`ATTEMPT_TIMEOUT_MS`, as `portal_unreachable`).
A refusal or a failure of the portal itself (`stopsThePass`: a 403, a 429, a
5xx, a timeout, or the session gone) stops the pass for this health system
there: no later page, and no later details call, is made. A pass whose
messages read ended on one of those codes makes no page request at all. And a
page the portal has answered with a web page where its JSON belongs
`PAGE_UNAVAILABLE_AFTER` passes in a row is reported unsupported and asked
again only once a day.

### The jar

Saved afterwards only when some page call worked and nothing said the session
was gone: a dead session's jar is not worth keeping, and writing it could
overwrite a sign-in the owner made meanwhile.

What a page's read leaves behind is one `commit`: its items (new or changed
rows sealed, missing ones flagged only after a complete read), then its
`portal_page_sync` row, so the row never describes a read whose items did not
land (`worker/src/db/repos/portal-pages.ts`).

### Not alerting yet

A failing page is recorded on its own sync row, which `coverage` reports, and
logged; it does not count toward a `sync_failures` streak, because that
table's CHECK names only the four existing checks and rebuilding it belongs to
the change that adds alerting for these pages.

### The pace

A referral's details and a test result's details are one call each. A pass
opens only those that are new or whose list entry changed, and at most
`REFERRAL_DETAILS_PER_PASS` / `RESULT_DETAILS_PER_PASS` of them: a backlog (the
first pass, or a long outage) drains over the next hours instead of costing one
pass dozens of requests. The rest are a `backfill_pending` gap, never dropped.
*/

import {
  PAGE_UNAVAILABLE_CODE,
  PAGE_UNAVAILABLE_PROBE_SECONDS,
  PAGE_UNSUPPORTED_CODE,
} from "../db/repos/portal-pages.ts";
import { isPageUnavailable, stopsThePass } from "../ehr/mychart/index.ts";
import { isAppError } from "../lib/errors.ts";
import { errorFields } from "../lib/log.ts";

import type { PlannedItems } from "../db/repos/portal-page-items.ts";
import type { PortalPageSync } from "../db/repos/portal-pages.ts";
import type { PortalPage } from "../db/rows.ts";
import type { PageLoad } from "../ehr/mychart/index.ts";
import type { PortalSession } from "./portal-signin.ts";
import type { MessageSyncInput } from "./portal-sync.ts";

/** Referral details one pass may open. A pace: the rest are opened on later passes. */
export const REFERRAL_DETAILS_PER_PASS = 10;
/** Test-result details one pass may open, likewise. */
export const RESULT_DETAILS_PER_PASS = 15;

/** One page's read, and the statements that store it. */
interface PageRead {
  load: PageLoad<unknown>;
  planned: PlannedItems;
  /** The documents page's My Documents count, for the sync row (see `planDocuments`). */
  documentsCount?: number | null;
}

/** What one page's pass did. Counts and a stable code only. */
export type PageReadResult =
  | {
      page: PortalPage;
      ok: true;
      items: number;
      written: number;
      complete: boolean;
      /** The code that stopped this page's details calls, if one did. */
      stopped?: string;
    }
  | { page: PortalPage; ok: false; errorCode: string };

async function readPage(
  input: MessageSyncInput,
  healthSystemId: string,
  page: PortalPage,
  read: (() => Promise<PageRead>) | null,
): Promise<PageReadResult> {
  const { ctx, repos } = input;
  const pages = repos.portalPages;
  try {
    if (read === null) {
      // This vendor's portal has no such page: said once per pass, never an error.
      await pages.commit([
        [
          pages.syncStatement(healthSystemId, page, {
            ok: false,
            errorCode: PAGE_UNSUPPORTED_CODE,
          }),
        ],
      ]);
      return { page, ok: false, errorCode: PAGE_UNSUPPORTED_CODE };
    }
    const { load, planned, documentsCount } = await read();
    // Each item's group carries its change-registry statements ahead of its
    // own write; the sync row follows the items, and the registry's tracking
    // row -- which ends the type's baseline -- comes LAST, so it never
    // describes a read whose items did not land.
    await pages.commit([
      ...planned.groups.map((group) => group.statements),
      [
        pages.syncStatement(healthSystemId, page, {
          ok: true,
          complete: load.complete,
          count: load.items.length,
          gaps: load.gaps,
          ...(documentsCount !== undefined && { documentsCount }),
        }),
      ],
      planned.tracking,
    ]);
    const { report } = planned;
    ctx.log.info("portal.page_stored", {
      healthSystemId,
      page,
      items: load.items.length,
      written: report.written,
      unchanged: report.unchanged,
      missing: report.missing,
      pending: report.pending,
      handles: report.handles,
      changes: report.changes,
      complete: load.complete,
      gaps: load.gaps.length,
      requests: load.requests,
      ...(load.stopped !== undefined && { stoppedBy: load.stopped }),
    });
    return {
      page,
      ok: true,
      items: load.items.length,
      written: report.written,
      complete: load.complete,
      ...(load.stopped !== undefined && { stopped: load.stopped }),
    };
  } catch (error) {
    const code = isAppError(error) ? error.code : "internal";
    ctx.log.warn("portal.page_failed", { healthSystemId, page, ...errorFields(error) });
    try {
      await pages.commit([
        [
          pages.syncStatement(healthSystemId, page, {
            ok: false,
            errorCode: code,
            unavailable: isPageUnavailable(error),
          }),
        ],
      ]);
    } catch (markError) {
      ctx.log.warn("portal.page_mark_failed", { healthSystemId, page, ...errorFields(markError) });
    }
    return { page, ok: false, errorCode: code };
  }
}

/** True when a page reported unavailable was asked within the last day: not asked again yet. */
function restingUnavailable(sync: PortalPageSync | undefined, now: number): boolean {
  return (
    sync?.lastErrorCode === PAGE_UNAVAILABLE_CODE &&
    now - sync.lastAttemptAt < PAGE_UNAVAILABLE_PROBE_SECONDS
  );
}

/** The code that ends this pass's page reads after one page's result, or null to go on. */
function stopCodeOf(result: PageReadResult): string | null {
  if (!result.ok) return stopsThePass(result.errorCode) ? result.errorCode : null;
  return result.stopped ?? null;
}

const SESSION_GONE: ReadonlySet<string> = new Set([
  "portal_session_expired",
  "portal_2fa_required",
]);

/** What the pass knows before it asks for any page. */
interface PagePassOptions {
  /**
  The code the same pass's messages read failed with, or null when it worked.
  One of `stopsThePass`'s codes means no page is asked for at all.
  */
  messagesCode: string | null;
}

/**
Read and store the three list pages, one after another. Never throws for a
page's reasons: every outcome is on the pages' sync rows. See the module
comment for when it stops and when it saves the jar.
*/
export async function syncPortalPages(
  input: MessageSyncInput,
  healthSystemId: string,
  session: PortalSession,
  options: PagePassOptions,
): Promise<PageReadResult[]> {
  const { ctx, repos } = input;
  if (options.messagesCode !== null && stopsThePass(options.messagesCode)) {
    ctx.log.info("portal.pages_skipped", { healthSystemId, errorCode: options.messagesCode });
    return [];
  }
  const pages = repos.portalPages;
  const { loadReferrals, loadUpcomingOrders, loadPortalDocuments } = session.client;
  const readers: [PortalPage, (() => Promise<PageRead>) | null][] = [
    [
      "referrals",
      loadReferrals === undefined
        ? null
        : async () => {
            const plan = await pages.referralDetailPlan(healthSystemId, REFERRAL_DETAILS_PER_PASS);
            const load = await loadReferrals(plan);
            return {
              load,
              planned: await pages.planReferrals(healthSystemId, load),
            };
          },
    ],
    [
      "orders",
      loadUpcomingOrders === undefined
        ? null
        : async () => {
            const load = await loadUpcomingOrders();
            return {
              load,
              planned: await pages.planOrders(healthSystemId, load),
            };
          },
    ],
    [
      "documents",
      loadPortalDocuments === undefined
        ? null
        : async () => {
            const plan = await pages.resultDetailPlan(healthSystemId, RESULT_DETAILS_PER_PASS);
            const load = await loadPortalDocuments(plan);
            const { documentsCount, ...planned } = await pages.planDocuments(healthSystemId, load);
            return { load, planned, documentsCount };
          },
    ],
  ];
  const synced = await pages.pageSync(healthSystemId);
  const results: PageReadResult[] = [];
  let stop: string | null = null;
  for (const [page, read] of readers) {
    if (read !== null && restingUnavailable(synced.get(page), ctx.now())) {
      ctx.log.info("portal.page_resting", { healthSystemId, page });
      continue;
    }
    const result = await readPage(input, healthSystemId, page, read);
    results.push(result);
    stop = stopCodeOf(result);
    if (stop !== null) {
      ctx.log.info("portal.pages_stopped", { healthSystemId, page, errorCode: stop });
      break;
    }
  }
  // Only a session that answered and was not seen to die is worth keeping.
  const answered = results.some((result) => result.ok);
  if (answered && (stop === null || !SESSION_GONE.has(stop))) {
    try {
      await repos.portalAccounts.saveCookieJar(healthSystemId, session.client.jar.serialise());
    } catch (saveError) {
      ctx.log.warn("portal.pages_jar_save_failed", { healthSystemId, ...errorFields(saveError) });
    }
  }
  return results;
}
