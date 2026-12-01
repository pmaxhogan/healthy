/**
The patient portal's referrals, upcoming orders and documents (migration 0025),
and how the last read of each page went.

The MCP (`worker/src/mcp/portal-page-items.ts`) reads all of it back: the items
to answer from, `portal_page_sync` to say whether they are current.

Each `plan*` method returns statements rather than writing: the portal pass
commits a page's items, its sync row (and, once the change registry lands, the
registry's rows) in one `commit`, so the store can never say one thing and the
sync row another. The shared write rules -- keys from content, never deleted,
only first-party rows ever flagged missing, and only after a complete read --
are `portal-page-items.ts`'s.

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
  referralStatusWord,
} from "../../ehr/mychart/index.ts";
import { blinderFor } from "../blind.ts";
import { BATCH_CHUNK, all, batch, chunk } from "../client.ts";

import { makePageItemStore } from "./portal-page-items.ts";

import type {
  DetailPlan,
  PageGap,
  PortalDocument,
  PortalDocumentKind,
  PortalDocumentsLoad,
  PortalOrder,
  PortalReferral,
} from "../../ehr/mychart/index.ts";
import type { Ctx } from "../client.ts";
import type { PortalPage, PortalPageSyncRow } from "../rows.ts";
import type { KnownItem, PageItemInput, PlannedItems } from "./portal-page-items.ts";

/** Stored on a page's sync row when the health system's portal has no such page. */
export const PAGE_UNSUPPORTED_CODE = "portal_page_unsupported";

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
}

/** What `syncStatement` records about one read. */
export type PageSyncOutcome =
  | { ok: true; complete: boolean; count: number; gaps: readonly PageGap[] }
  | { ok: false; errorCode: string };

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

/** The input one upcoming order is stored from. */
function orderInput(order: PortalOrder): PageItemInput<PortalOrder> {
  return {
    identity: order.identity,
    payload: order,
    hashed: order,
    firstParty: !order.external,
    values: [],
    status: null,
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
    columns: ["status", "details_digest"],
  });
  const orders = makePageItemStore(ctx, { table: "portal_orders", columns: [] });
  const documents = makePageItemStore(ctx, {
    table: "portal_documents",
    columns: ["kind", "unread", "group_key"],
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
      })),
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

  const referralInput = async (
    healthSystemId: string,
    referral: PortalReferral,
    prior: KnownItem | undefined,
  ): Promise<PageItemInput<PortalReferral>> => {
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
      values: [status, digest],
      status,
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
    return {
      identity: document.identity,
      payload: document,
      hashed: withoutHandle(document),
      firstParty: !document.external,
      values: [document.kind, unread, group],
      status: readStatus(document.unread),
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
               checked_at = excluded.checked_at`,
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
    if (!outcome.ok) {
      return ctx.db
        .prepare(
          `INSERT INTO portal_page_sync
             (health_system_id, page, last_attempt_at, last_ok_at, last_error_code)
           VALUES (?, ?, ?, NULL, ?)
           ON CONFLICT (health_system_id, page) DO UPDATE SET
             last_attempt_at = excluded.last_attempt_at,
             last_error_code = excluded.last_error_code`,
        )
        .bind(healthSystemId, page, now, outcome.errorCode);
    }
    return ctx.db
      .prepare(
        `INSERT INTO portal_page_sync
           (health_system_id, page, last_attempt_at, last_ok_at, last_error_code,
            complete, count, gaps_json)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT (health_system_id, page) DO UPDATE SET
           last_attempt_at = excluded.last_attempt_at,
           last_ok_at = excluded.last_ok_at,
           last_error_code = NULL,
           complete = excluded.complete,
           count = excluded.count,
           gaps_json = excluded.gaps_json`,
      )
      .bind(
        healthSystemId,
        page,
        now,
        now,
        outcome.complete ? 1 : 0,
        outcome.count,
        JSON.stringify(outcome.gaps.map(({ part, reason, count }) => ({ part, reason, count }))),
      );
  };

  /** A plan that knows the details digests in one table: one query, then set lookups. */
  const detailPlan = async (
    sql: string,
    healthSystemId: string,
    digest: (identity: string, listDigest: string) => Promise<string>,
    pace: number,
  ): Promise<DetailPlan> => {
    const rows = await all<{ details_digest: string | null }>(
      ctx.db.prepare(sql).bind(healthSystemId),
    );
    const known = new Set(rows.map((row) => row.details_digest).filter((value) => value !== null));
    return {
      known: async (identity, listDigest) => known.has(await digest(identity, listDigest)),
      pace,
    };
  };

  return {
    /** Which referrals' details are stored for their current list entry. */
    referralDetailPlan(healthSystemId: string, pace: number): Promise<DetailPlan> {
      return detailPlan(
        "SELECT details_digest FROM portal_referrals WHERE health_system_id = ?",
        healthSystemId,
        (identity, listDigest) => referralDetailsDigest(healthSystemId, identity, listDigest),
        pace,
      );
    },

    /** Which test results were opened for their current list entry. */
    resultDetailPlan(healthSystemId: string, pace: number): Promise<DetailPlan> {
      return detailPlan(
        "SELECT details_digest FROM portal_result_checks WHERE health_system_id = ?",
        healthSystemId,
        (identity, listDigest) => resultDigest(healthSystemId, identity, listDigest),
        pace,
      );
    },

    /** The statements that store one referrals read. */
    async planReferrals(
      healthSystemId: string,
      items: readonly PortalReferral[],
      complete: boolean,
    ): Promise<PlannedItems> {
      const stored = await referrals.known(healthSystemId);
      const inputs: PageItemInput<PortalReferral>[] = [];
      for (const referral of items) {
        const key = await referrals.keyOf(healthSystemId, referral.identity);
        inputs.push(await referralInput(healthSystemId, referral, stored.get(key)));
      }
      return referrals.planItems(healthSystemId, inputs, stored, complete ? () => true : null);
    },

    /** The statements that store one upcoming-orders read. */
    async planOrders(
      healthSystemId: string,
      items: readonly PortalOrder[],
      complete: boolean,
    ): Promise<PlannedItems> {
      const stored = await orders.known(healthSystemId);
      return orders.planItems(
        healthSystemId,
        items.map((order) => orderInput(order)),
        stored,
        complete ? () => true : null,
      );
    },

    /** The statements that store one documents read, and which results it opened. */
    async planDocuments(healthSystemId: string, load: PortalDocumentsLoad): Promise<PlannedItems> {
      const stored = await documents.known(healthSystemId);
      const inputs: PageItemInput<PortalDocument>[] = [];
      for (const document of load.items) inputs.push(await documentInput(healthSystemId, document));
      const planned = await documents.planItems(
        healthSystemId,
        inputs,
        stored,
        await scanScope(healthSystemId, load),
      );
      planned.statements.push(...(await resultCheckStatements(healthSystemId, load)));
      return planned;
    },

    syncStatement,

    /** Run one page's statements: its items, its sync row, in as few round trips as fit. */
    async commit(statements: readonly D1PreparedStatement[]): Promise<void> {
      for (const page of chunk(statements, BATCH_CHUNK)) await batch(ctx.db, page);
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
      return rows.map((row) => ({
        healthSystemId: row.health_system_id,
        page: row.page,
        lastAttemptAt: row.last_attempt_at,
        lastOkAt: row.last_ok_at,
        lastErrorCode: row.last_error_code,
        complete: row.complete === 1,
        count: row.count,
        gaps: parseGaps(row.gaps_json),
      }));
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
