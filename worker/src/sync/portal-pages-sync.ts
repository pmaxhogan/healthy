/**
The portal pass's last step: referrals, upcoming orders and documents.

Run with the session the visits and messages just used, after the messages,
one page at a time and each in its own `try`: a page the portal answers badly
costs that page's freshness and nothing else -- not the other pages, not the
visits, not the messages. Never a sign-in of its own, and never a call that
marks anything read (see `worker/src/ehr/mychart/documents.ts`).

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

import { PAGE_UNSUPPORTED_CODE } from "../db/repos/portal-pages.ts";
import { isAppError } from "../lib/errors.ts";
import { errorFields } from "../lib/log.ts";

import type { PlannedItems } from "../db/repos/portal-page-items.ts";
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
}

/** What one page's pass did. Counts and a stable code only. */
export type PageReadResult =
  | { page: PortalPage; ok: true; items: number; written: number; complete: boolean }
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
    const { load, planned } = await read();
    // The change registry's rows join this commit once it lands: each
    // decision's statements go into its item's group (`planned.groups`, by
    // key), from `planned.report.observations` and `.removals`.
    await pages.commit([
      ...planned.groups.map((group) => group.statements),
      [
        pages.syncStatement(healthSystemId, page, {
          ok: true,
          complete: load.complete,
          count: load.items.length,
          gaps: load.gaps,
        }),
      ],
    ]);
    const { report } = planned;
    ctx.log.info("portal.page_stored", {
      healthSystemId,
      page,
      items: load.items.length,
      written: report.written,
      unchanged: report.unchanged,
      missing: report.missing,
      complete: load.complete,
      gaps: load.gaps.length,
      requests: load.requests,
    });
    return {
      page,
      ok: true,
      items: load.items.length,
      written: report.written,
      complete: load.complete,
    };
  } catch (error) {
    const code = isAppError(error) ? error.code : "internal";
    ctx.log.warn("portal.page_failed", { healthSystemId, page, ...errorFields(error) });
    try {
      await pages.commit([
        [pages.syncStatement(healthSystemId, page, { ok: false, errorCode: code })],
      ]);
    } catch (markError) {
      ctx.log.warn("portal.page_mark_failed", { healthSystemId, page, ...errorFields(markError) });
    }
    return { page, ok: false, errorCode: code };
  }
}

/**
Read and store the three list pages, one after another. Never throws for a
page's reasons: every outcome is on the pages' sync rows. The jar is saved afterwards, as after the messages.
*/
export async function syncPortalPages(
  input: MessageSyncInput,
  healthSystemId: string,
  session: PortalSession,
): Promise<PageReadResult[]> {
  const { repos } = input;
  const pages = repos.portalPages;
  const { loadReferrals, loadUpcomingOrders, loadPortalDocuments } = session.client;
  const results: PageReadResult[] = [];
  try {
    results.push(
      await readPage(
        input,
        healthSystemId,
        "referrals",
        loadReferrals === undefined
          ? null
          : async () => {
              const plan = await pages.referralDetailPlan(
                healthSystemId,
                REFERRAL_DETAILS_PER_PASS,
              );
              const load = await loadReferrals(plan);
              return {
                load,
                planned: await pages.planReferrals(healthSystemId, load.items, load.complete),
              };
            },
      ),
      await readPage(
        input,
        healthSystemId,
        "orders",
        loadUpcomingOrders === undefined
          ? null
          : async () => {
              const load = await loadUpcomingOrders();
              return {
                load,
                planned: await pages.planOrders(healthSystemId, load.items, load.complete),
              };
            },
      ),
      await readPage(
        input,
        healthSystemId,
        "documents",
        loadPortalDocuments === undefined
          ? null
          : async () => {
              const plan = await pages.resultDetailPlan(healthSystemId, RESULT_DETAILS_PER_PASS);
              const load = await loadPortalDocuments(plan);
              return { load, planned: await pages.planDocuments(healthSystemId, load) };
            },
      ),
    );
  } finally {
    try {
      await repos.portalAccounts.saveCookieJar(healthSystemId, session.client.jar.serialise());
    } catch (saveError) {
      input.ctx.log.warn("portal.pages_jar_save_failed", {
        healthSystemId,
        ...errorFields(saveError),
      });
    }
  }
  return results;
}
