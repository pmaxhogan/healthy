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
`worker/src/db/portal-page-changes.ts`'s, as are the "blank never overwrites
known" rules applied to each read before it is planned. The shared write rules
-- keys from content, never deleted, only first-party rows ever flagged
missing, and only after two complete reads agree -- are `portal-page-items.ts`'s.

### My Documents

Its list is paged by a position the portal keeps in the session (a live check
showed asking for the first page resets it, and that one position is shared by
everything reading the session), so a read that ends without an error can
still be short. Three guards: the loader fails a read whose pages overlap
(`documents.ts`); `planDocuments` refuses a read a page or more shorter than
the last complete one (or empty where it was not) unless the read before it
was short in exactly the same way, when the two agree and it is the truth
(an EMPTY read where the last was not needs a day and three agreeing passes:
`judgeShortfall`); and, as on every page here, a row a complete read missed
is flagged only by the next complete read agreeing (`absent_reads`).

### Details carried forward, and details that keep failing

A referral's details and a test result's scans cost one portal call each, so a
pass opens only what is new or whose list entry changed
(`referralDetailPlan`, `resultDetailPlan`) -- and, for a test result, what is
due a re-check on a clock (`RESULT_RECENT_DAYS`), since a scan can be attached
without its list entry changing. A referral that was not reopened
keeps the details stored with it; a result that was not reopened keeps its
scans, because a scan is only marked missing when its result left a complete
list or was reopened without it.

A details call that fails on its own is held back a day. One that the portal
refused or failed (5xx, timeout) stopped the page's details: that is a strike,
the item is tried after every never-tried item next pass, and a second strike
in a row is a day's hold too -- so one item cannot block the queue for ever.
An item failing, unread since, for `STANDING_AFTER_SECONDS` is `details_stuck`.
*/

import {
  PAGE_GAP_REASONS,
  PORTAL_DOCUMENT_KINDS,
  addGap,
  referralStatusWord,
} from "../../ehr/mychart/index.ts";
import { blinderFor } from "../blind.ts";
import { BATCH_CHUNK, all, batch, one, run } from "../client.ts";
import { aadFor, open } from "../crypto.ts";
import {
  PORTAL_DOCUMENT_TYPE,
  PORTAL_ORDER_TYPE,
  PORTAL_REFERRAL_TYPE,
} from "../item-vocabulary.ts";
import {
  documentDigestInput,
  documentHasBlanks,
  orderDigestInput,
  orderHasBlanks,
  pageReadMayEndBaseline,
  referralDigestInput,
  referralHasBlanks,
  steadyDocument,
  steadyOrder,
  steadyReferral,
} from "../portal-page-changes.ts";

import { makePageItemStore, twinOf } from "./portal-page-items.ts";

import type {
  DetailPlan,
  PageGap,
  PageLoad,
  StoredTwin,
  TwinBook,
  PortalDocument,
  PortalDocumentHandle,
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

/**
How long an item's details may go on failing (unread since) before its gap is
a standing one (`details_stuck`), and how long rows may go on failing to parse
(`unparsed_standing`): three days, so a portal's bad day or a long weekend's
outage is never mistaken for a permanent problem.
*/
export const STANDING_AFTER_SECONDS = 72 * 60 * 60;

/**
A twin book over one table's stored twins, by group (`twin_group`): every
ordinal in use, read whole, so a gap left by an interrupted commit is never
handed out again.
*/
function bookOf(
  twins: ReadonlyMap<string, StoredTwin[]>,
  groupOf: (base: string) => Promise<string>,
  refOf: (rowId: string) => Promise<string>,
): Pick<TwinBook, "stored"> & { ref: (rowId: string) => Promise<string> } {
  return {
    stored: async (base) => twins.get(await groupOf(base)) ?? [],
    ref: refOf,
  };
}

/**
A test result's scans can be attached days after the result itself, and the
results list says nothing about scans: its entry need not change when one is
attached. So a result already opened is opened again on a clock as well as
when its entry changes. A recent result -- one whose own date is within
`RESULT_RECENT_DAYS` -- is where a scan still arrives, so it is re-checked
once its last check is a day old; any other read result goes round a slow
rotation, once its last check is `RESULT_RECHECK_ROTATION_SECONDS` old, which
also catches a late scan on an old result. Each re-check is one details call,
from the same per-pass pace (`RESULT_DETAILS_PER_PASS`) and inside the pass's
time, after every result never opened or whose entry changed, oldest check
first. In a steady state that is about R + (N - R) / 14 calls a day for N read
results of which R are recent: 118 results with 10 recent is about 18 a day,
under one call an hour. Unread results are never opened, re-check or not.
*/
const RESULT_RECENT_DAYS = 45;
/** A recent result's re-check: once a day. */
const RESULT_RECHECK_RECENT_SECONDS = 86_400;
/** Every other read result's re-check: once a fortnight. */
const RESULT_RECHECK_ROTATION_SECONDS = 14 * 86_400;
/**
How much earlier than its interval a re-check may run. Passes are hourly and
each starts a little later or earlier than the one before; without this slack
a check written at 08:07:03 would not be due at 08:07:01 the next day, and the
daily re-check would drift an hour a day.
*/
const RESULT_RECHECK_SLACK_SECONDS = 15 * 60;

/** Whether a result opened for its current list entry at `checkedAt` is due a re-check, and which. */
function recheckOf(
  checkedAt: number | null,
  date: string | undefined,
  now: number,
): "recheck_recent" | "recheck_rotation" | null {
  if (checkedAt === null) return null;
  const age = now - checkedAt + RESULT_RECHECK_SLACK_SECONDS;
  const dated = date === undefined ? NaN : Date.parse(date) / 1000;
  const recent = dated >= now - RESULT_RECENT_DAYS * 86_400;
  if (recent && age >= RESULT_RECHECK_RECENT_SECONDS) return "recheck_recent";
  return age >= RESULT_RECHECK_ROTATION_SECONDS ? "recheck_rotation" : null;
}

/** What a stored result check says about pairing: its row ref, group, and whether it is listed. */
interface StoredCheck {
  ref: string | null;
  group: string | null;
  absent: boolean;
}

/** True for a test result's twin group: its numbers live in the result checks. */
function isResult(base: string): boolean {
  return base.startsWith("res:");
}

/** The documents page's part each kind is read in, for its gaps. */
const PART_OF_KIND: ReadonlyMap<string, string> = new Map([
  ["letter", "letters"],
  ["document", "my_documents"],
  ["result_scan", "results"],
]);

/** Each type's "blank never overwrites known" rule (`worker/src/db/portal-page-changes.ts`). */
const DOCUMENT_RULE = { blanks: documentHasBlanks, steady: steadyDocument };
const ORDER_RULE = { blanks: orderHasBlanks, steady: steadyOrder };
const REFERRAL_RULE = { blanks: referralHasBlanks, steady: steadyReferral };

/**
An empty My Documents read, where the last accepted read was not empty, is
accepted only after this many agreeing passes spanning `EMPTY_READS_SPAN_SECONDS`:
a session that fails to reset its paging position reads empty every time.
*/
const EMPTY_READS_TO_ACCEPT = 3;
const EMPTY_READS_SPAN_SECONDS = 24 * 60 * 60;

/** Strikes in a row (calls that stopped a pass's details) that put an item on the day's hold. */
const STRIKES_TO_HOLD = 2;

/** Stored on a page's sync row when the health system's portal has no such page. */
export const PAGE_UNSUPPORTED_CODE = "portal_page_unsupported";

/**
Stored on a page's sync row once the portal has answered it with a web page
(or a non-200 status) where its JSON belongs for a run of at least
`PAGE_UNAVAILABLE_AFTER` passes spanning at least a day
(`PAGE_UNAVAILABLE_SPAN_SECONDS`). Reported as `failed` with this code, never
`unsupported`: a portal of a vendor that has the page is failing to give it,
which is a gap. It is then asked again only once a day
(`PAGE_UNAVAILABLE_PROBE_SECONDS`).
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

/**
How long the run of such answers must span. A day, so a maintenance window,
a token problem or three manual syncs in a row never do it.
*/
const PAGE_UNAVAILABLE_SPAN_SECONDS = 24 * 60 * 60;

/** How often a page reported unavailable is asked again. */
export const PAGE_UNAVAILABLE_PROBE_SECONDS = 24 * 60 * 60;

/** How many My Documents one page holds: a read shorter by this many or more is not trusted. */
const MY_DOCUMENTS_PAGE = 25;

/** The sync row's columns a documents read is judged against. */
type ShortfallRow = Pick<
  PortalPageSyncRow,
  "documents_count" | "short_count" | "short_digest" | "short_since" | "short_passes"
>;

/**
What the documents sync row keeps after a read: the count to judge the next
read by (null keeps the stored one), and a short read waiting for a second to
agree (`short`: null clears it, absent leaves it).
*/
interface Shortfall {
  documentsCount: number | null;
  short?: ShortRead | null;
}

/** A short My Documents read waiting for others to agree: its count, keys, start and passes. */
export interface ShortRead {
  count: number;
  digest: string;
  since: number;
  passes: number;
}

/** A referral row's failure columns: failed digest, held at, strikes, failing since. */
type FailureColumns = [string | null, number | null, number, number | null];

/** The failure columns a stored referral row holds now. */
function priorFailure(prior: KnownItem | undefined): FailureColumns {
  const digest = prior?.values.get("details_failed_digest");
  const at = prior?.values.get("details_failed_at");
  const strikes = prior?.values.get("details_strikes");
  const since = prior?.values.get("details_failing_since");
  return [
    typeof digest === "string" ? digest : null,
    typeof at === "number" ? at : null,
    typeof strikes === "number" ? strikes : 0,
    typeof since === "number" ? since : null,
  ];
}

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
  /** When the current run of reads with unparseable rows began, or null. */
  unparsedSince: number | null;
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
      /** A short My Documents read waiting for others to agree; null clears it, absent keeps it. */
      short?: ShortRead | null;
      /** When the current run of reads with unparseable rows began; null: none now. Absent keeps it. */
      unparsedSince?: number | null;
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
    unparsedSince: row.unparsed_since,
    unavailableStreak: row.unavailable_streak,
  };
}

/** A document without its per-session handle and row id: what is sealed and hashed. */
function withoutHandle(document: PortalDocument): Omit<PortalDocument, "handle" | "rowId"> {
  const rest: PortalDocument = { ...document };
  delete rest.handle;
  delete rest.rowId;
  return rest;
}

/** The change registry's status for a document's unread flag. */
function readStatus(unread: boolean | undefined): string | null {
  if (unread === undefined) return null;
  return unread ? "unread" : "read";
}

/** The input one upcoming order is stored from. Every order a read returns is `upcoming`. */
function orderInput(read: PortalOrder): PageItemInput<PortalOrder> {
  // The row id pairs twins (`row_ref`); it is never part of the payload.
  const order: PortalOrder = { ...read };
  delete order.rowId;
  return {
    identity: order.identity,
    rowId: read.rowId,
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
  /** One stored handle, opened: the store seals it against its own row (`portal-page-items.ts`). */
  const openHandle = async (
    healthSystemId: string,
    key: string,
    sealed: string,
  ): Promise<PortalDocumentHandle> =>
    JSON.parse(
      await open(
        ctx.env,
        sealed,
        aadFor("portal_documents", "handle_enc", `${healthSystemId}:${key}`),
      ),
    ) as PortalDocumentHandle;

  const blinder = blinderFor(ctx.env);
  // Every row of all three tables waits for a second complete read to agree
  // before it is flagged missing (`PageItemSpec.confirmAbsence`).
  const referrals = makePageItemStore(ctx, {
    table: "portal_referrals",
    itemType: PORTAL_REFERRAL_TYPE,
    columns: [
      "status",
      "details_digest",
      "details_failed_digest",
      "details_failed_at",
      "details_strikes",
      "details_failing_since",
    ],
    confirmAbsence: () => true,
  });
  const orders = makePageItemStore(ctx, {
    table: "portal_orders",
    itemType: PORTAL_ORDER_TYPE,
    columns: [],
    confirmAbsence: () => true,
  });
  const documents = makePageItemStore(ctx, {
    table: "portal_documents",
    itemType: PORTAL_DOCUMENT_TYPE,
    columns: ["kind", "unread", "group_key"],
    handles: true,
    confirmAbsence: () => true,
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
  const steadied = async <T extends PortalDocument | PortalOrder | PortalReferral>(
    store: typeof documents,
    healthSystemId: string,
    read: T,
    stored: ReadonlyMap<string, KnownItem>,
    rule: { blanks: (read: T) => boolean; steady: (read: T, prior: T | undefined) => T },
  ): Promise<T> => {
    if (!rule.blanks(read)) return read;
    const row = stored.get(await store.keyOf(healthSystemId, read.identity));
    return rule.steady(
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

  /**
  The failure columns a referral's row carries after this read
  (`details_failed_digest`, `details_failed_at`, `details_strikes`,
  `details_failing_since`): cleared by a read, set and held a day by a failure,
  a strike for the call that stopped the details (the second in a row is a
  hold), and kept as they were when the details were not tried.
  */
  const failureColumns = async (
    healthSystemId: string,
    referral: PortalReferral,
    prior: KnownItem | undefined,
  ): Promise<FailureColumns> => {
    if (referral.detailed) return [null, null, 0, null];
    const before = priorFailure(prior);
    if (referral.detailsError === undefined && referral.detailsStopper === undefined) return before;
    const [priorDigest, , priorStrikes, priorSince] = before;
    const since = priorSince ?? ctx.now();
    const digest = await referralDetailsDigest(
      healthSystemId,
      referral.identity,
      referral.listDigest,
    );
    if (referral.detailsError !== undefined) return [digest, ctx.now(), 0, since];
    const strikes = (priorDigest === digest ? priorStrikes : 0) + 1;
    return strikes >= STRIKES_TO_HOLD
      ? [digest, ctx.now(), 0, since]
      : [digest, null, strikes, since];
  };

  const referralInput = async (
    healthSystemId: string,
    read: PortalReferral,
    prior: KnownItem | undefined,
  ): Promise<PageItemInput<PortalReferral>> => {
    // The failure and stop codes are this read's alone: they steer the row,
    // never the payload.
    const referral: PortalReferral = { ...read };
    delete referral.detailsError;
    delete referral.detailsStopper;
    delete referral.rowId;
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
      values: [status, digest, ...(await failureColumns(healthSystemId, read, prior))],
      status,
      digestInput: referralDigestInput(payload),
      rowId: read.rowId,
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
      rowId: document.rowId,
      ...(document.handle !== undefined && { handle: document.handle }),
    };
  };

  /** The statements recording which results this read opened. */
  const resultCheckStatements = async (
    healthSystemId: string,
    load: PortalDocumentsLoad,
    checks: ReadonlyMap<string, StoredCheck>,
    reconfirm: ReadonlySet<string>,
  ): Promise<D1PreparedStatement[]> => {
    const now = ctx.now();
    const out: D1PreparedStatement[] = [];
    const listed = new Set<string>();
    for (const sighting of load.results) {
      const key = await resultKey(healthSystemId, sighting.identity);
      listed.add(key);
      const digest = await resultDigest(healthSystemId, sighting.identity, sighting.listDigest);
      const ref = sighting.rowId === "" ? null : await resultRefOf(healthSystemId, sighting.rowId);
      const pairing = await pairingStatement(healthSystemId, key, sighting.identity, ref, checks);
      if (pairing !== null) out.push(pairing);
      if (sighting.failure !== undefined) {
        out.push(
          ctx.db
            .prepare(
              `INSERT INTO portal_result_checks
                 (health_system_id, result_key, failed_digest, failed_at, error_code, strikes,
                  failing_since)
               VALUES (?, ?, ?, ?, ?, 0, ?)
               ON CONFLICT (health_system_id, result_key) DO UPDATE SET
                 failed_digest = excluded.failed_digest,
                 failed_at = excluded.failed_at,
                 error_code = excluded.error_code,
                 strikes = 0,
                 failing_since = COALESCE(failing_since, excluded.failing_since)`,
            )
            .bind(healthSystemId, key, digest, now, sighting.failure, now),
        );
        continue;
      }
      if (sighting.stopper !== undefined) {
        // A strike; the second in a row for the same list entry is a day's hold.
        // Every SET reads the row as it was.
        out.push(
          ctx.db
            .prepare(
              `INSERT INTO portal_result_checks
                 (health_system_id, result_key, failed_digest, failed_at, error_code, strikes,
                  failing_since)
               VALUES (?, ?, ?, NULL, ?, 1, ?)
               ON CONFLICT (health_system_id, result_key) DO UPDATE SET
                 strikes = CASE WHEN failed_digest IS excluded.failed_digest
                                 AND strikes + 1 >= ? THEN 0 ELSE
                            CASE WHEN failed_digest IS excluded.failed_digest
                                 THEN strikes + 1 ELSE 1 END END,
                 failed_at = CASE WHEN failed_digest IS excluded.failed_digest
                                   AND strikes + 1 >= ? THEN ? ELSE NULL END,
                 failed_digest = excluded.failed_digest,
                 error_code = excluded.error_code,
                 failing_since = COALESCE(failing_since, excluded.failing_since)`,
            )
            .bind(
              healthSystemId,
              key,
              digest,
              sighting.stopper,
              now,
              STRIKES_TO_HOLD,
              STRIKES_TO_HOLD,
              now,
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
               error_code = NULL,
               strikes = 0,
               failing_since = NULL`,
          )
          // A result reopened without a scan it had is reopened once more next
          // pass (no stored digest), so the two-agreeing-reads rule can see it
          // a second time before flagging that scan.
          .bind(healthSystemId, key, reconfirm.has(key) ? null : digest, sighting.scans, now),
      );
    }
    if (load.partComplete.result_scan)
      out.push(...absentStatements(healthSystemId, checks, listed));
    return out;
  };

  /**
  Every listed result keeps its twin group and number, the row id it was last
  seen with, and that it is listed (`pairTwins`), opened or not: one statement
  when any of that is not stored yet, none otherwise.
  */
  const pairingStatement = async (
    healthSystemId: string,
    key: string,
    identity: string,
    ref: string | null,
    checks: ReadonlyMap<string, StoredCheck>,
  ): Promise<D1PreparedStatement | null> => {
    const known = checks.get(key);
    if (known?.ref === ref && !known.absent && known.group !== null) return null;
    const twin = twinOf(identity);
    return ctx.db
      .prepare(
        `INSERT INTO portal_result_checks
           (health_system_id, result_key, row_ref, twin_group, twin_ordinal, absent)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT (health_system_id, result_key) DO UPDATE SET
           row_ref = excluded.row_ref,
           twin_group = excluded.twin_group,
           twin_ordinal = excluded.twin_ordinal,
           absent = 0`,
      )
      .bind(
        healthSystemId,
        key,
        ref,
        twin === null ? null : await resultGroupOf(healthSystemId, twin.base),
        twin?.ordinal ?? null,
      );
  };

  /**
  A result a complete list no longer names is absent: its number can then only
  be claimed back by its own row id (`pairTwins`).
  */
  const absentStatements = (
    healthSystemId: string,
    checks: ReadonlyMap<string, StoredCheck>,
    listed: ReadonlySet<string>,
  ): D1PreparedStatement[] =>
    [...checks]
      .filter(([key, check]) => !listed.has(key) && !check.absent)
      .map(([key]) =>
        ctx.db
          .prepare(
            `UPDATE portal_result_checks SET absent = 1
              WHERE health_system_id = ? AND result_key = ?`,
          )
          .bind(healthSystemId, key),
      );

  /** The keyed blind a result's twin group is stored as (`twin_group`). */
  const resultGroupOf = (healthSystemId: string, base: string): Promise<string> =>
    blinder.digest("portal_result_checks.twin_group", `${healthSystemId}\u{0}${base}`);

  /** The keyed digest a result's own key is stored as (`row_ref`). */
  const resultRefOf = (healthSystemId: string, rowId: string): Promise<string> =>
    blinder.digest("portal_result_checks.row_ref", `${healthSystemId}\u{0}${rowId}`);

  /**
  Judge a documents read's My Documents list against the last complete one:
  see the module comment. A read a page or more shorter (or empty where the
  last was not) is refused (`shorter_than_last`, and the load stops counting as
  complete) -- unless the read before it was short in exactly the same way
  (the same count, the same keys), when two reads agree and the shorter list
  is accepted as the truth. `load` is updated in place, so the sync row
  records what was decided here.
  */
  const judgeShortfall = async (
    healthSystemId: string,
    load: PortalDocumentsLoad,
    row: ShortfallRow | undefined,
  ): Promise<Shortfall> => {
    if (!load.partComplete.document) return { documentsCount: null };
    const read = load.items.filter((document) => document.kind === "document");
    const last = row?.documents_count ?? null;
    if (
      last === null ||
      last === 0 ||
      (read.length > 0 && last - read.length < MY_DOCUMENTS_PAGE)
    ) {
      return { documentsCount: read.length, short: null };
    }
    // Sorted in place: `read.map` is this call's own array.
    // eslint-disable-next-line unicorn/no-array-sort -- Array#toSorted needs a lib newer than the ES2022 one this Worker compiles against.
    const keys = read.map((document) => document.identity).sort((a, b) => a.localeCompare(b));
    const digest = await blinder.digest(
      "portal_page_sync.short_digest",
      `${healthSystemId}\u{0}${keys.join("\u{0}")}`,
    );
    const now = ctx.now();
    const agrees = row?.short_count === read.length && row.short_digest === digest;
    const short = {
      count: read.length,
      digest,
      since: agrees ? (row.short_since ?? now) : now,
      passes: agrees ? row.short_passes + 1 : 1,
    };
    // A non-empty shorter list is the truth once two reads agree. An EMPTY one,
    // where the last was not, is what a session whose position did not reset
    // gives every time: it needs a day and three passes of agreeing reads.
    const accepted =
      read.length > 0
        ? short.passes >= 2
        : short.passes >= EMPTY_READS_TO_ACCEPT && now - short.since >= EMPTY_READS_SPAN_SECONDS;
    if (accepted) return { documentsCount: read.length, short: null };
    addGap(load.gaps, "my_documents", "shorter_than_last");
    load.partComplete.document = false;
    load.complete = false;
    return { documentsCount: null, short };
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
      // One more pass answered with a page: `portal_parse_failed` until the
      // run is `PAGE_UNAVAILABLE_AFTER` passes and a day long. Every SET reads
      // the row as it was.
      return ctx.db
        .prepare(
          `INSERT INTO portal_page_sync
             (health_system_id, page, last_attempt_at, last_ok_at, last_error_code,
              unavailable_streak, unavailable_since)
           VALUES (?, ?, ?, NULL, ?, 1, ?)
           ON CONFLICT (health_system_id, page) DO UPDATE SET
             last_attempt_at = excluded.last_attempt_at,
             unavailable_streak = unavailable_streak + 1,
             unavailable_since = COALESCE(unavailable_since, excluded.unavailable_since),
             last_error_code = CASE
               WHEN unavailable_streak + 1 >= ?
                AND excluded.last_attempt_at - COALESCE(unavailable_since, excluded.last_attempt_at) >= ?
               THEN ? ELSE excluded.last_error_code END`,
        )
        .bind(
          healthSystemId,
          page,
          now,
          outcome.errorCode,
          now,
          PAGE_UNAVAILABLE_AFTER,
          PAGE_UNAVAILABLE_SPAN_SECONDS,
          PAGE_UNAVAILABLE_CODE,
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
             unavailable_streak = 0,
             unavailable_since = NULL`,
        )
        .bind(healthSystemId, page, now, outcome.errorCode);
    }
    // `short` and `unparsedSince`: absent leaves the stored value, anything else replaces it.
    const short = outcome.short;
    return ctx.db
      .prepare(
        `INSERT INTO portal_page_sync
           (health_system_id, page, last_attempt_at, last_ok_at, last_error_code,
            complete, count, gaps_json, documents_count, short_count, short_digest,
            short_since, short_passes, unparsed_since, unavailable_streak, unavailable_since)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
         ON CONFLICT (health_system_id, page) DO UPDATE SET
           last_attempt_at = excluded.last_attempt_at,
           last_ok_at = excluded.last_ok_at,
           last_error_code = NULL,
           complete = excluded.complete,
           count = excluded.count,
           gaps_json = excluded.gaps_json,
           documents_count = COALESCE(excluded.documents_count, documents_count),
           short_count = CASE WHEN ? = 1 THEN excluded.short_count ELSE short_count END,
           short_digest = CASE WHEN ? = 1 THEN excluded.short_digest ELSE short_digest END,
           short_since = CASE WHEN ? = 1 THEN excluded.short_since ELSE short_since END,
           short_passes = CASE WHEN ? = 1 THEN excluded.short_passes ELSE short_passes END,
           unparsed_since = CASE WHEN ? = 1 THEN excluded.unparsed_since ELSE unparsed_since END,
           unavailable_streak = 0,
           unavailable_since = NULL`,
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
        short?.count ?? null,
        short?.digest ?? null,
        short?.since ?? null,
        short?.passes ?? 0,
        outcome.unparsedSince ?? null,
        short === undefined ? 0 : 1,
        short === undefined ? 0 : 1,
        short === undefined ? 0 : 1,
        short === undefined ? 0 : 1,
        outcome.unparsedSince === undefined ? 0 : 1,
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
      failing_since: number | null;
    }>(ctx.db.prepare(sql).bind(healthSystemId));
    const done = new Set<string>();
    /** By failed digest: when it was held (null: a strike, not held). */
    const failed = new Map<string, number | null>();
    const failingSince = new Map<string, number>();
    for (const row of rows) {
      if (row.done !== null) done.add(row.done);
      if (row.failed === null) continue;
      failed.set(row.failed, row.failed_at);
      if (row.failing_since !== null) failingSince.set(row.failed, row.failing_since);
    }
    const now = ctx.now();
    return {
      state: async (identity, listDigest) => {
        const value = await digest(identity, listDigest);
        if (done.has(value)) return "known";
        if (!failed.has(value)) return "open";
        const at = failed.get(value) ?? null;
        return at !== null && at > now - DETAILS_RETRY_AFTER_SECONDS ? "failed_recently" : "retry";
      },
      stuck: async (identity, listDigest) => {
        const since = failingSince.get(await digest(identity, listDigest));
        return since !== undefined && now - since >= STANDING_AFTER_SECONDS;
      },
      pace,
    };
  };

  return {
    /** Which referrals' details are stored for their current list entry. */
    referralDetailPlan(healthSystemId: string, pace: number): Promise<DetailPlan> {
      return detailPlan(
        `SELECT details_digest AS done, details_failed_digest AS failed,
                details_failed_at AS failed_at, details_failing_since AS failing_since
           FROM portal_referrals WHERE health_system_id = ?`,
        healthSystemId,
        (identity, listDigest) => referralDetailsDigest(healthSystemId, identity, listDigest),
        pace,
      );
    },

    /**
    Which test results to open this pass: never opened, or their list entry
    changed, or due a re-check (`RESULT_RECHECK_RECENT_SECONDS`,
    `RESULT_RECHECK_ROTATION_SECONDS`), because a scan can be attached to a
    result without its list entry changing.
    */
    async resultDetailPlan(healthSystemId: string, pace: number): Promise<DetailPlan> {
      const rows = await all<{
        result_key: string;
        done: string | null;
        failed: string | null;
        failed_at: number | null;
        failing_since: number | null;
        checked_at: number | null;
      }>(
        ctx.db
          .prepare(
            `SELECT result_key, details_digest AS done, failed_digest AS failed, failed_at,
                    failing_since, checked_at
               FROM portal_result_checks WHERE health_system_id = ?`,
          )
          .bind(healthSystemId),
      );
      const byKey = new Map(rows.map((row) => [row.result_key, row]));
      const now = ctx.now();
      const rowOf = async (identity: string) =>
        byKey.get(await resultKey(healthSystemId, identity));
      return {
        state: async (identity, listDigest, date) => {
          const row = await rowOf(identity);
          const digest = await resultDigest(healthSystemId, identity, listDigest);
          const done = row?.done === digest;
          if (row?.failed === digest) {
            const held =
              row.failed_at !== null && row.failed_at > now - DETAILS_RETRY_AFTER_SECONDS;
            if (held) return "failed_recently";
            if (!done) return "retry";
          }
          if (done) return recheckOf(row.checked_at, date, now) ?? "known";
          return row?.checked_at === null || row?.checked_at === undefined ? "open" : "changed";
        },
        stuck: async (identity, listDigest) => {
          const row = await rowOf(identity);
          const digest = await resultDigest(healthSystemId, identity, listDigest);
          return (
            row?.failed === digest &&
            row.failing_since !== null &&
            now - row.failing_since >= STANDING_AFTER_SECONDS
          );
        },
        checkedAt: async (identity) => {
          const row = await rowOf(identity);
          return row?.checked_at ?? null;
        },
        pace,
      };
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
      for (const read of load.items) {
        const referral = await steadied(referrals, healthSystemId, read, stored, REFERRAL_RULE);
        const key = await referrals.keyOf(healthSystemId, referral.identity);
        inputs.push(await referralInput(healthSystemId, referral, stored.get(key)));
      }
      const planned = await referrals.planItems(
        healthSystemId,
        inputs,
        stored,
        load.complete ? () => true : null,
        { state, endsBaseline: pageReadMayEndBaseline(load) },
      );
      addGap(load.gaps, "list", "absence_unconfirmed", planned.report.pending);
      return planned;
    },

    /** The statements that store one upcoming-orders read, with the change registry's. */
    async planOrders(healthSystemId: string, load: PageLoad<PortalOrder>): Promise<PlannedItems> {
      const { stored, state } = orders.parseRead(
        await batch<unknown>(ctx.db, orders.readStatements(healthSystemId)),
      );
      const inputs: PageItemInput<PortalOrder>[] = [];
      for (const read of load.items) {
        inputs.push(orderInput(await steadied(orders, healthSystemId, read, stored, ORDER_RULE)));
      }
      const planned = await orders.planItems(
        healthSystemId,
        inputs,
        stored,
        load.complete ? () => true : null,
        { state, endsBaseline: pageReadMayEndBaseline(load) },
      );
      addGap(load.gaps, "list", "absence_unconfirmed", planned.report.pending);
      return planned;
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
    ): Promise<PlannedItems & Shortfall> {
      // One round trip: the stored rows and the registry, then the last counts.
      const results = await batch<unknown>(ctx.db, [
        ...documents.readStatements(healthSystemId),
        ctx.db
          .prepare(
            `SELECT documents_count, short_count, short_digest, short_since, short_passes
               FROM portal_page_sync WHERE health_system_id = ? AND page = 'documents'`,
          )
          .bind(healthSystemId),
        ctx.db
          .prepare(
            `SELECT result_key, row_ref, twin_group, absent FROM portal_result_checks
              WHERE health_system_id = ?`,
          )
          .bind(healthSystemId),
      ]);
      const { stored, state } = documents.parseRead(results.slice(0, 3));
      const [syncRow] = (results[3] ?? []) as ShortfallRow[];
      const checks = new Map(
        (
          (results[4] ?? []) as {
            result_key: string;
            row_ref: string | null;
            twin_group: string | null;
            absent: number;
          }[]
        ).map((row): [string, StoredCheck] => [
          row.result_key,
          { ref: row.row_ref, group: row.twin_group, absent: row.absent === 1 },
        ]),
      );
      const shortfall = await judgeShortfall(healthSystemId, load, syncRow);
      const inputs: PageItemInput<PortalDocument>[] = [];
      for (const read of load.items) {
        const document = await steadied(documents, healthSystemId, read, stored, DOCUMENT_RULE);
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
      // Rows a complete read missed once, by part; and the results whose scans
      // went missing, to be reopened once more (`resultCheckStatements`).
      const reconfirm = new Set<string>();
      for (const key of planned.report.pendingKeys) {
        const row = stored.get(key);
        const kind = row?.values.get("kind");
        addGap(load.gaps, PART_OF_KIND.get(String(kind)) ?? "my_documents", "absence_unconfirmed");
        const group = row?.values.get("group_key");
        if (kind === "result_scan" && typeof group === "string") reconfirm.add(group);
      }
      planned.groups.push({
        key: "",
        statements: await resultCheckStatements(healthSystemId, load, checks, reconfirm),
      });
      return { ...planned, ...shortfall };
    },

    /**
    What one page's twins are numbered from (`worker/src/ehr/mychart/pages.ts`
    `pairTwins`): the stored keys and row refs of its table -- and, for the
    documents page, of the result checks, which hold the results' numbers.
    */
    async twinBook(healthSystemId: string, page: PortalPage): Promise<TwinBook> {
      const stores = { referrals, orders, documents };
      const store = stores[page];
      const items = bookOf(
        await store.twins(healthSystemId),
        (base) => store.groupOf(healthSystemId, base),
        (rowId) => store.refOf(healthSystemId, rowId),
      );
      if (page !== "documents") {
        return { stored: items.stored, refOf: (_base, id) => items.ref(id) };
      }
      const rows = await all<{
        twin_group: string;
        twin_ordinal: number;
        row_ref: string | null;
        absent: number;
      }>(
        ctx.db
          .prepare(
            `SELECT twin_group, twin_ordinal, row_ref, absent FROM portal_result_checks
              WHERE health_system_id = ? AND twin_group IS NOT NULL`,
          )
          .bind(healthSystemId),
      );
      const byGroup = new Map<string, StoredTwin[]>();
      for (const row of rows) {
        const group = byGroup.get(row.twin_group) ?? [];
        group.push({ ordinal: row.twin_ordinal, ref: row.row_ref, active: row.absent === 0 });
        byGroup.set(row.twin_group, group);
      }
      const results = bookOf(
        byGroup,
        (base) => resultGroupOf(healthSystemId, base),
        (rowId) => resultRefOf(healthSystemId, rowId),
      );
      return {
        stored: (base) => (isResult(base) ? results : items).stored(base),
        refOf: (base, rowId) => (isResult(base) ? results : items).ref(rowId),
      };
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

    /**
    Every stored document's fetch handles, opened, by key: what the last read
    that named them stored (`handle_enc`). A document stored without any is
    absent. Read only by the MCP (`fetchable`, and the fetch itself).
    */
    async documentHandles(healthSystemId: string): Promise<Map<string, PortalDocumentHandle>> {
      const rows = await all<{ document_key: string; handle_enc: string }>(
        ctx.db
          .prepare(
            `SELECT document_key, handle_enc FROM portal_documents
              WHERE health_system_id = ? AND handle_enc IS NOT NULL`,
          )
          .bind(healthSystemId),
      );
      const out = new Map<string, PortalDocumentHandle>();
      for (const row of rows) {
        out.set(
          row.document_key,
          await openHandle(healthSystemId, row.document_key, row.handle_enc),
        );
      }
      return out;
    },

    /** One stored document's fetch handles, opened, or null when it has none. */
    async documentHandle(
      healthSystemId: string,
      key: string,
    ): Promise<PortalDocumentHandle | null> {
      const row = await one<{ handle_enc: string | null }>(
        ctx.db
          .prepare(
            `SELECT handle_enc FROM portal_documents
              WHERE health_system_id = ? AND document_key = ?`,
          )
          .bind(healthSystemId, key),
      );
      const sealed = row?.handle_enc ?? null;
      return sealed === null ? null : openHandle(healthSystemId, key, sealed);
    },

    /**
    Ask the next portal pass to reopen the test result a scan belongs to, by
    making its last check look a rotation old: a scan's handle is refreshed
    only when its result is opened (`documents.ts`), and the MCP calls this
    when the portal refused a stored one. Reopening it changes nothing and
    logs nothing when it finds the same scans. True when a check row moved.
    */
    async requestResultRecheck(healthSystemId: string, documentKey: string): Promise<boolean> {
      const { changes } = await run(
        ctx.db
          .prepare(
            `UPDATE portal_result_checks SET checked_at = 0
              WHERE health_system_id = ?
                AND checked_at IS NOT NULL
                AND details_digest IS NOT NULL
                AND result_key = (SELECT group_key FROM portal_documents
                                   WHERE health_system_id = ? AND document_key = ?
                                     AND kind = 'result_scan')`,
          )
          .bind(healthSystemId, healthSystemId, documentKey),
      );
      return changes > 0;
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
