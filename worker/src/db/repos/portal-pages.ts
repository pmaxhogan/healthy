/**
The patient portal's referrals, upcoming orders and documents (migration 0025),
and how the last read of each page went.

The MCP (`worker/src/mcp/portal-page-items.ts`) reads all of it back: the items
to answer from, `portal_page_sync` to say whether they are current.

Each `plan*` method returns statements rather than writing: the portal pass
runs a page's items (each item's change-registry rows first in its own group),
then its sync row, then the registry's tracking row when the read ends the
type's baseline, through one `commit`, so neither row describes a read whose
items did not land. Each reads its stored rows and the registry's state in one
round trip (`readStatements`); the baseline rule is
`worker/src/db/portal-page-changes.ts`'s. The shared write rules -- keys from content, never deleted,
only first-party rows ever flagged missing, and only after a complete read --
are `portal-page-items.ts`'s.

### My Documents

Its list is paged by a position the portal keeps in the session, so a read
that ends without an error can still be short: a second read on the same
session moved the position, or asking for the first page again did not reset
it (never observed either way). Three guards, so that neither can flag a stored
document missing: the loader fails a read whose pages overlap
(`documents.ts`); `planDocuments` refuses a read a page or more shorter than
the last complete one (or empty where it was not); and a document an ordinary
complete read missed is flagged only by the next complete read agreeing
(`absent_reads`).

### Details carried forward

A referral's details and a test result's scans cost one portal call each, so a
pass opens only what is new or whose list entry changed
(`referralDetailPlan`, `resultDetailPlan`). A referral that was not reopened
keeps the details stored with it; a result that was not reopened keeps its
scans, because a scan is only marked missing when its result left a complete
list or was reopened without it.
*/

import {
  PAGE_GAP_REASONS,
  PORTAL_DOCUMENT_KINDS,
  addGap,
  referralStatusWord,
} from "../../ehr/mychart/index.ts";
import { blinderFor } from "../blind.ts";
import { BATCH_CHUNK, all, batch } from "../client.ts";
import {
  PORTAL_DOCUMENT_TYPE,
  PORTAL_ORDER_TYPE,
  PORTAL_REFERRAL_TYPE,
} from "../item-vocabulary.ts";
import {
  documentDigestInput,
  hasBlanks,
  orderDigestInput,
  pageReadMayEndBaseline,
  referralDigestInput,
  steadyDocument,
  steadyOrder,
} from "../portal-page-changes.ts";

import { makePageItemStore } from "./portal-page-items.ts";

import type {
  DetailPlan,
  PageGap,
  PageLoad,
  PortalDocument,
  PortalDocumentKind,
  PortalDocumentsLoad,
  PortalOrder,
  PortalReferral,
} from "../../ehr/mychart/index.ts";
import type { Ctx } from "../client.ts";
import type { PortalPage, PortalPageSyncRow } from "../rows.ts";
import type { KnownItem, PageItemInput, PlannedItems } from "./portal-page-items.ts";

/**
Statement groups packed into batches of at most `BATCH_CHUNK`, in order, never
splitting a group (one larger than a batch gets a batch of its own).
*/
function packGroups(groups: readonly (readonly D1PreparedStatement[])[]): D1PreparedStatement[][] {
  const out: D1PreparedStatement[][] = [];
  let current: D1PreparedStatement[] = [];
  for (const group of groups) {
    if (group.length === 0) continue;
    if (current.length > 0 && current.length + group.length > BATCH_CHUNK) {
      out.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** How long a failed details call holds that item's next attempt back. */
const DETAILS_RETRY_AFTER_SECONDS = 24 * 60 * 60;

/** Stored on a page's sync row when the health system's portal has no such page. */
export const PAGE_UNSUPPORTED_CODE = "portal_page_unsupported";

/**
Stored on a page's sync row once the portal has answered it with a web page
(or a non-200 status) where its JSON belongs `PAGE_UNAVAILABLE_AFTER` passes
in a row: as far as anyone can tell this portal does not offer the page. It is
then asked again only once a day (`PAGE_UNAVAILABLE_PROBE_SECONDS`).
*/
export const PAGE_UNAVAILABLE_CODE = "portal_page_unavailable";

/**
Three, because one such answer is as likely a maintenance page as anything,
and a maintenance window can span two hourly passes; a page a portal does
not offer answers the same way for days. Fewer would report a short outage
as "unsupported" for a day; more would keep a missing page `failed` for
longer than anyone would call it a fault.
*/
const PAGE_UNAVAILABLE_AFTER = 3;

/** How often a page reported unavailable is asked again. */
export const PAGE_UNAVAILABLE_PROBE_SECONDS = 24 * 60 * 60;

/** How many My Documents one page holds: a read shorter by this many or more is not trusted. */
const MY_DOCUMENTS_PAGE = 25;

/** A stored item, opened. */
export interface StoredPageItem<P> {
  healthSystemId: string;
  /** The row's key: a keyed blind, what the MCP hands out as `id`. */
  key: string;
  payload: P;
  /** True when a complete read stopped returning it. */
  missing: boolean;
  /** False for a copy another organisation linked to the chart showed. */
  firstParty: boolean;
  /** Unix seconds the row last changed. */
  fetchedAt: number;
  /** From the change registry: null first-seen means "there before tracking began". */
  firstSeenAt: number | null;
  lastChangedAt: number | null;
}

/** How the last read of one page went, for one health system. */
export interface PortalPageSync {
  healthSystemId: string;
  page: PortalPage;
  lastAttemptAt: number;
  lastOkAt: number | null;
  /** Null when the last attempt succeeded; `PAGE_UNSUPPORTED_CODE` when the portal has no such page. */
  lastErrorCode: string | null;
  complete: boolean;
  count: number;
  gaps: PageGap[];
  /** Documents page only: My Documents in the last complete read of that list, or null. */
  documentsCount: number | null;
  /** Passes in a row answered with a page where JSON belongs. */
  unavailableStreak: number;
}

/** What `syncStatement` records about one read. */
export type PageSyncOutcome =
  | {
      ok: true;
      complete: boolean;
      count: number;
      gaps: readonly PageGap[];
      /** A complete My Documents read's count, to compare the next read against; null keeps the stored one. */
      documentsCount?: number | null;
    }
  | {
      ok: false;
      errorCode: string;
      /** The portal answered with a page where JSON belongs: counts toward `PAGE_UNAVAILABLE_AFTER`. */
      unavailable?: boolean;
    };

/** The detail fields a referral keeps from an earlier read when this one did not reopen it. */
const REFERRAL_DETAIL_FIELDS = [
  "referredBy",
  "referredTo",
  "specialty",
  "networkStatus",
  "services",
  "authorizationCount",
] as const;

const GAP_REASONS: ReadonlySet<string> = new Set(PAGE_GAP_REASONS);

/** `gaps_json` read back, keeping only well-formed entries with a known reason. */
function parseGaps(json: string): PageGap[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: PageGap[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const part: unknown = Reflect.get(entry, "part");
    const reason: unknown = Reflect.get(entry, "reason");
    const count: unknown = Reflect.get(entry, "count");
    if (
      typeof part !== "string" ||
      typeof reason !== "string" ||
      typeof count !== "number" ||
      !GAP_REASONS.has(reason)
    )
      continue;
    out.push({ part, reason: reason as PageGap["reason"], count });
  }
  return out;
}

function syncOfRow(row: PortalPageSyncRow): PortalPageSync {
  return {
    healthSystemId: row.health_system_id,
    page: row.page,
    lastAttemptAt: row.last_attempt_at,
    lastOkAt: row.last_ok_at,
    lastErrorCode: row.last_error_code,
    complete: row.complete === 1,
    count: row.count,
    gaps: parseGaps(row.gaps_json),
    documentsCount: row.documents_count,
    unavailableStreak: row.unavailable_streak,
  };
}

/** A document without its per-session handle: what its content hash covers. */
function withoutHandle(document: PortalDocument): Omit<PortalDocument, "handle"> {
  const rest: PortalDocument = { ...document };
  delete rest.handle;
  return rest;
}

/** The change registry's status for a document's unread flag. */
function readStatus(unread: boolean | undefined): string | null {
  if (unread === undefined) return null;
  return unread ? "unread" : "read";
}

/** The input one upcoming order is stored from. Every order a read returns is `upcoming`. */
function orderInput(order: PortalOrder): PageItemInput<PortalOrder> {
  return {
    identity: order.identity,
    payload: order,
    hashed: order,
    firstParty: !order.external,
    values: [],
    status: "upcoming",
    digestInput: orderDigestInput(order),
  };
}

/** The result a scan belongs to: its identity up to `/scan<n>`. */
function resultIdentityOf(scanIdentity: string): string {
  const at = scanIdentity.lastIndexOf("/scan");
  return at === -1 ? scanIdentity : scanIdentity.slice(0, at);
}

export function makePortalPagesRepo(ctx: Ctx) {
  const blinder = blinderFor(ctx.env);
  const referrals = makePageItemStore(ctx, {
    table: "portal_referrals",
    itemType: PORTAL_REFERRAL_TYPE,
    columns: ["status", "details_digest", "details_failed_digest", "details_failed_at"],
  });
  const orders = makePageItemStore(ctx, {
    table: "portal_orders",
    itemType: PORTAL_ORDER_TYPE,
    columns: [],
  });
  const documents = makePageItemStore(ctx, {
    table: "portal_documents",
    itemType: PORTAL_DOCUMENT_TYPE,
    columns: ["kind", "unread", "group_key"],
    handles: true,
    // My Documents only: its paging lives in the session (see the module comment).
    confirmAbsence: (row) => row.values.get("kind") === "document",
  });

  const referralDetailsDigest = (
    healthSystemId: string,
    identity: string,
    listDigest: string,
  ): Promise<string> =>
    blinder.digest(
      "portal_referrals.details_digest",
      `${healthSystemId}\u{0}${identity}\u{0}${listDigest}`,
    );

  const resultDigest = (
    healthSystemId: string,
    identity: string,
    listDigest: string,
  ): Promise<string> =>
    blinder.digest(
      "portal_result_checks.details_digest",
      `${healthSystemId}\u{0}${identity}\u{0}${listDigest}`,
    );

  const resultKey = (healthSystemId: string, identity: string): Promise<string> =>
    blinder.id("portal_documents.group_key", `${healthSystemId}\u{0}${identity}`);

  const opened = async <P>(
    store: typeof referrals,
    healthSystemId: string,
  ): Promise<StoredPageItem<P>[]> => {
    const rows = await store.list(healthSystemId);
    return Promise.all(
      rows.map(async (row) => ({
        healthSystemId,
        key: row.key,
        payload: await store.openPayload<P>(healthSystemId, row),
        missing: row.state === "missing",
        firstParty: row.firstParty,
        fetchedAt: row.fetchedAt,
        firstSeenAt: row.firstSeenAt,
        lastChangedAt: row.lastChangedAt,
      })),
    );
  };

  /**
  One read item with what it left blank filled from the stored copy of the
  same row (`worker/src/db/portal-page-changes.ts`): opened only when the read
  has such a blank and a row is stored.
  */
  const steadied = async <T extends PortalDocument | PortalOrder>(
    store: typeof documents,
    healthSystemId: string,
    read: T,
    stored: ReadonlyMap<string, KnownItem>,
    steady: (read: T, prior: T | undefined) => T,
  ): Promise<T> => {
    if (!hasBlanks(read)) return read;
    const row = stored.get(await store.keyOf(healthSystemId, read.identity));
    return steady(
      read,
      row === undefined ? undefined : await store.openPayload<T>(healthSystemId, row),
    );
  };

  /** A referral this read did not reopen, with the details an earlier read stored. */
  const carried = async (
    healthSystemId: string,
    referral: PortalReferral,
    prior: KnownItem | undefined,
  ): Promise<{ referral: PortalReferral; digest: string | null }> => {
    if (prior === undefined) return { referral, digest: null };
    const stored = await referrals.openPayload<PortalReferral>(healthSystemId, prior);
    if (!stored.detailed) return { referral, digest: null };
    const merged: PortalReferral = { ...referral, detailed: true };
    for (const field of REFERRAL_DETAIL_FIELDS) {
      const value: unknown = Reflect.get(stored, field);
      if (value !== undefined) Reflect.set(merged, field, value);
    }
    // The list's own sides merged under the stored details' richer ones.
    if (stored.referredBy !== undefined) {
      merged.referredBy = { ...referral.referredBy, ...stored.referredBy };
    }
    if (stored.referredTo !== undefined) {
      merged.referredTo = { ...referral.referredTo, ...stored.referredTo };
    }
    const digest = prior.values.get("details_digest");
    return { referral: merged, digest: typeof digest === "string" ? digest : null };
  };

  /** The failed-details pair a referral's row carries after this read. */
  const failedPair = async (
    healthSystemId: string,
    referral: PortalReferral,
    prior: KnownItem | undefined,
  ): Promise<[string | null, number | null]> => {
    if (referral.detailed) return [null, null];
    if (referral.detailsError !== undefined) {
      const digest = await referralDetailsDigest(
        healthSystemId,
        referral.identity,
        referral.listDigest,
      );
      return [digest, ctx.now()];
    }
    const digest = prior?.values.get("details_failed_digest");
    const at = prior?.values.get("details_failed_at");
    return [typeof digest === "string" ? digest : null, typeof at === "number" ? at : null];
  };

  const referralInput = async (
    healthSystemId: string,
    read: PortalReferral,
    prior: KnownItem | undefined,
  ): Promise<PageItemInput<PortalReferral>> => {
    // The failure code is this read's alone: it steers the row, never the payload.
    const referral: PortalReferral = { ...read };
    delete referral.detailsError;
    const { referral: payload, digest } = referral.detailed
      ? {
          referral,
          digest: await referralDetailsDigest(
            healthSystemId,
            referral.identity,
            referral.listDigest,
          ),
        }
      : await carried(healthSystemId, referral, prior);
    const status = referralStatusWord(payload.statusCode);
    return {
      identity: payload.identity,
      payload,
      hashed: payload,
      firstParty: true,
      values: [status, digest, ...(await failedPair(healthSystemId, read, prior))],
      status,
      digestInput: referralDigestInput(payload),
    };
  };

  const documentInput = async (
    healthSystemId: string,
    document: PortalDocument,
  ): Promise<PageItemInput<PortalDocument>> => {
    const group =
      document.kind === "result_scan"
        ? await resultKey(healthSystemId, resultIdentityOf(document.identity))
        : null;
    const unread = document.unread === undefined ? null : Number(document.unread);
    const content = withoutHandle(document);
    return {
      identity: document.identity,
      // The handles are stored apart (`handle_enc`) and refreshed on their own.
      payload: content,
      hashed: content,
      firstParty: !document.external,
      values: [document.kind, unread, group],
      status: readStatus(document.unread),
      digestInput: documentDigestInput(document),
      ...(document.handle !== undefined && { handle: document.handle }),
    };
  };

  /** The statements recording which results this read opened. */
  const resultCheckStatements = async (
    healthSystemId: string,
    load: PortalDocumentsLoad,
  ): Promise<D1PreparedStatement[]> => {
    const now = ctx.now();
    const out: D1PreparedStatement[] = [];
    for (const sighting of load.results) {
      if (sighting.failure !== undefined) {
        out.push(
          ctx.db
            .prepare(
              `INSERT INTO portal_result_checks
                 (health_system_id, result_key, failed_digest, failed_at, error_code)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (health_system_id, result_key) DO UPDATE SET
                 failed_digest = excluded.failed_digest,
                 failed_at = excluded.failed_at,
                 error_code = excluded.error_code`,
            )
            .bind(
              healthSystemId,
              await resultKey(healthSystemId, sighting.identity),
              await resultDigest(healthSystemId, sighting.identity, sighting.listDigest),
              now,
              sighting.failure,
            ),
        );
        continue;
      }
      if (!sighting.detailed) continue;
      out.push(
        ctx.db
          .prepare(
            `INSERT INTO portal_result_checks
               (health_system_id, result_key, details_digest, scans, checked_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (health_system_id, result_key) DO UPDATE SET
               details_digest = excluded.details_digest,
               scans = excluded.scans,
               checked_at = excluded.checked_at,
               failed_digest = NULL,
               failed_at = NULL,
               error_code = NULL`,
          )
          .bind(
            healthSystemId,
            await resultKey(healthSystemId, sighting.identity),
            await resultDigest(healthSystemId, sighting.identity, sighting.listDigest),
            sighting.scans,
            now,
          ),
      );
    }
    return out;
  };

  /** Which scans a documents read may mark missing: see the module comment. */
  const scanScope = async (
    healthSystemId: string,
    load: PortalDocumentsLoad,
  ): Promise<(row: KnownItem) => boolean> => {
    const listed = new Set<string>();
    const reopened = new Set<string>();
    for (const sighting of load.results) {
      const key = await resultKey(healthSystemId, sighting.identity);
      listed.add(key);
      if (sighting.detailed) reopened.add(key);
    }
    return (row) => {
      const kind = row.values.get("kind");
      if (
        !PORTAL_DOCUMENT_KINDS.includes(kind as PortalDocumentKind) ||
        !load.partComplete[kind as PortalDocumentKind]
      )
        return false;
      if (kind !== "result_scan") return true;
      const group = row.values.get("group_key");
      return typeof group === "string" && (!listed.has(group) || reopened.has(group));
    };
  };

  const syncStatement = (
    healthSystemId: string,
    page: PortalPage,
    outcome: PageSyncOutcome,
  ): D1PreparedStatement => {
    const now = ctx.now();
    if (!outcome.ok && outcome.unavailable === true) {
      // One more pass answered with a page: `portal_parse_failed` until it
      // has happened `PAGE_UNAVAILABLE_AFTER` times in a row.
      return ctx.db
        .prepare(
          `INSERT INTO portal_page_sync
             (health_system_id, page, last_attempt_at, last_ok_at, last_error_code,
              unavailable_streak)
           VALUES (?, ?, ?, NULL, ?, 1)
           ON CONFLICT (health_system_id, page) DO UPDATE SET
             last_attempt_at = excluded.last_attempt_at,
             unavailable_streak = unavailable_streak + 1,
             last_error_code = CASE WHEN unavailable_streak + 1 >= ? THEN ? ELSE ? END`,
        )
        .bind(
          healthSystemId,
          page,
          now,
          // The first such answer: `PAGE_UNAVAILABLE_AFTER` is more than one.
          outcome.errorCode,
          PAGE_UNAVAILABLE_AFTER,
          PAGE_UNAVAILABLE_CODE,
          outcome.errorCode,
        );
    }
    if (!outcome.ok) {
      return ctx.db
        .prepare(
          `INSERT INTO portal_page_sync
             (health_system_id, page, last_attempt_at, last_ok_at, last_error_code)
           VALUES (?, ?, ?, NULL, ?)
           ON CONFLICT (health_system_id, page) DO UPDATE SET
             last_attempt_at = excluded.last_attempt_at,
             last_error_code = excluded.last_error_code,
             unavailable_streak = 0`,
        )
        .bind(healthSystemId, page, now, outcome.errorCode);
    }
    return ctx.db
      .prepare(
        `INSERT INTO portal_page_sync
           (health_system_id, page, last_attempt_at, last_ok_at, last_error_code,
            complete, count, gaps_json, documents_count, unavailable_streak)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 0)
         ON CONFLICT (health_system_id, page) DO UPDATE SET
           last_attempt_at = excluded.last_attempt_at,
           last_ok_at = excluded.last_ok_at,
           last_error_code = NULL,
           complete = excluded.complete,
           count = excluded.count,
           gaps_json = excluded.gaps_json,
           documents_count = COALESCE(excluded.documents_count, documents_count),
           unavailable_streak = 0`,
      )
      .bind(
        healthSystemId,
        page,
        now,
        now,
        outcome.complete ? 1 : 0,
        outcome.count,
        JSON.stringify(outcome.gaps.map(({ part, reason, count }) => ({ part, reason, count }))),
        outcome.documentsCount ?? null,
      );
  };

  /**
  A plan from one table's digests: one query, then set lookups. `done` is the
  digest details were stored for, `failed` the one whose call last failed.
  */
  const detailPlan = async (
    sql: string,
    healthSystemId: string,
    digest: (identity: string, listDigest: string) => Promise<string>,
    pace: number,
  ): Promise<DetailPlan> => {
    const rows = await all<{
      done: string | null;
      failed: string | null;
      failed_at: number | null;
    }>(ctx.db.prepare(sql).bind(healthSystemId));
    const done = new Set<string>();
    const failed = new Set<string>();
    const recent = ctx.now() - DETAILS_RETRY_AFTER_SECONDS;
    for (const row of rows) {
      if (row.done !== null) done.add(row.done);
      if (row.failed !== null && row.failed_at !== null && row.failed_at > recent) {
        failed.add(row.failed);
      }
    }
    return {
      state: async (identity, listDigest) => {
        const value = await digest(identity, listDigest);
        if (done.has(value)) return "known";
        return failed.has(value) ? "failed_recently" : "open";
      },
      pace,
    };
  };

  return {
    /** Which referrals' details are stored for their current list entry. */
    referralDetailPlan(healthSystemId: string, pace: number): Promise<DetailPlan> {
      return detailPlan(
        `SELECT details_digest AS done, details_failed_digest AS failed,
                details_failed_at AS failed_at
           FROM portal_referrals WHERE health_system_id = ?`,
        healthSystemId,
        (identity, listDigest) => referralDetailsDigest(healthSystemId, identity, listDigest),
        pace,
      );
    },

    /** Which test results were opened for their current list entry. */
    resultDetailPlan(healthSystemId: string, pace: number): Promise<DetailPlan> {
      return detailPlan(
        `SELECT details_digest AS done, failed_digest AS failed, failed_at
           FROM portal_result_checks WHERE health_system_id = ?`,
        healthSystemId,
        (identity, listDigest) => resultDigest(healthSystemId, identity, listDigest),
        pace,
      );
    },

    /** The statements that store one referrals read, with the change registry's. */
    async planReferrals(
      healthSystemId: string,
      load: PageLoad<PortalReferral>,
    ): Promise<PlannedItems> {
      const { stored, state } = referrals.parseRead(
        await batch<unknown>(ctx.db, referrals.readStatements(healthSystemId)),
      );
      const inputs: PageItemInput<PortalReferral>[] = [];
      for (const referral of load.items) {
        const key = await referrals.keyOf(healthSystemId, referral.identity);
        inputs.push(await referralInput(healthSystemId, referral, stored.get(key)));
      }
      return referrals.planItems(
        healthSystemId,
        inputs,
        stored,
        load.complete ? () => true : null,
        {
          state,
          endsBaseline: pageReadMayEndBaseline(load),
        },
      );
    },

    /** The statements that store one upcoming-orders read, with the change registry's. */
    async planOrders(healthSystemId: string, load: PageLoad<PortalOrder>): Promise<PlannedItems> {
      const { stored, state } = orders.parseRead(
        await batch<unknown>(ctx.db, orders.readStatements(healthSystemId)),
      );
      const inputs: PageItemInput<PortalOrder>[] = [];
      for (const read of load.items) {
        inputs.push(orderInput(await steadied(orders, healthSystemId, read, stored, steadyOrder)));
      }
      return orders.planItems(healthSystemId, inputs, stored, load.complete ? () => true : null, {
        state,
        endsBaseline: pageReadMayEndBaseline(load),
      });
    },

    /**
    The statements that store one documents read, and which results it opened.

    It also judges the read against the last complete one, and may say less
    than the loader did: a My Documents list a page or more shorter than the
    last complete read of it (or empty where that one was not) is what a
    session whose paging position did not reset looks like, so it gains a
    `shorter_than_last` gap and stops counting as complete -- `load` is
    updated in place, so the sync row records what was decided here. A row
    such a read did not return is not flagged; one an ordinary complete read
    did not return waits for the next complete read to agree
    (`absence_unconfirmed`). `documentsCount` is what the sync row keeps to
    judge the next read by.
    */
    async planDocuments(
      healthSystemId: string,
      load: PortalDocumentsLoad,
    ): Promise<PlannedItems & { documentsCount: number | null }> {
      // One round trip: the stored rows and the registry, then the last count.
      const results = await batch<unknown>(ctx.db, [
        ...documents.readStatements(healthSystemId),
        ctx.db
          .prepare(
            `SELECT documents_count FROM portal_page_sync
              WHERE health_system_id = ? AND page = 'documents'`,
          )
          .bind(healthSystemId),
      ]);
      const { stored, state } = documents.parseRead(results.slice(0, 3));
      const [syncRow] = (results[3] ?? []) as Pick<PortalPageSyncRow, "documents_count">[];
      const last = syncRow?.documents_count ?? null;
      let documentsCount: number | null = null;
      if (load.partComplete.document) {
        const read = load.items.filter((document) => document.kind === "document").length;
        if (last !== null && last > 0 && (read === 0 || last - read >= MY_DOCUMENTS_PAGE)) {
          addGap(load.gaps, "my_documents", "shorter_than_last");
          load.partComplete.document = false;
          load.complete = false;
        } else {
          documentsCount = read;
        }
      }
      const inputs: PageItemInput<PortalDocument>[] = [];
      for (const read of load.items) {
        const document = await steadied(documents, healthSystemId, read, stored, steadyDocument);
        inputs.push(await documentInput(healthSystemId, document));
      }
      // After the shortfall check: a short read is not complete, so it cannot end the baseline.
      const planned = await documents.planItems(
        healthSystemId,
        inputs,
        stored,
        await scanScope(healthSystemId, load),
        { state, endsBaseline: pageReadMayEndBaseline(load) },
      );
      addGap(load.gaps, "my_documents", "absence_unconfirmed", planned.report.pending);
      planned.groups.push({
        key: "",
        statements: await resultCheckStatements(healthSystemId, load),
      });
      return { ...planned, documentsCount };
    },

    /** One health system's sync rows, by page: what a pass checks before asking the portal. */
    async pageSync(healthSystemId: string): Promise<Map<PortalPage, PortalPageSync>> {
      const rows = await all<PortalPageSyncRow>(
        ctx.db
          .prepare("SELECT * FROM portal_page_sync WHERE health_system_id = ?")
          .bind(healthSystemId),
      );
      return new Map(rows.map((row) => [row.page, syncOfRow(row)]));
    },

    syncStatement,

    /** Run one page's statements: its items, its sync row, in as few round trips as fit. */
    async commit(groups: readonly (readonly D1PreparedStatement[])[]): Promise<void> {
      for (const page of packGroups(groups)) await batch(ctx.db, page);
    },

    listReferrals(healthSystemId: string): Promise<StoredPageItem<PortalReferral>[]> {
      return opened<PortalReferral>(referrals, healthSystemId);
    },

    listOrders(healthSystemId: string): Promise<StoredPageItem<PortalOrder>[]> {
      return opened<PortalOrder>(orders, healthSystemId);
    },

    listDocuments(healthSystemId: string): Promise<StoredPageItem<PortalDocument>[]> {
      return opened<PortalDocument>(documents, healthSystemId);
    },

    /** Every health system's last read of every page. */
    async listSync(): Promise<PortalPageSync[]> {
      const rows = await all<PortalPageSyncRow>(ctx.db.prepare("SELECT * FROM portal_page_sync"));
      return rows.map((row) => syncOfRow(row));
    },

    /** Forget every stored item, check and sync row for one health system. */
    async clearHealthSystem(healthSystemId: string): Promise<void> {
      await batch(ctx.db, [
        referrals.clearStatement(healthSystemId),
        orders.clearStatement(healthSystemId),
        documents.clearStatement(healthSystemId),
        ctx.db
          .prepare("DELETE FROM portal_result_checks WHERE health_system_id = ?")
          .bind(healthSystemId),
        ctx.db
          .prepare("DELETE FROM portal_page_sync WHERE health_system_id = ?")
          .bind(healthSystemId),
      ]);
    },
  };
}
