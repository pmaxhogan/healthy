/**
The patient portal's referrals, upcoming orders and documents as MCP items,
with honest coverage.

The portal pass stores what each health system's portal lists on those pages
(`worker/src/db/repos/portal-pages.ts`). This module turns the stored rows into
the items the three tools hand the exposure policy, and their `coverage` into
the same vocabulary every other tool uses.

### Policy

A referral and an upcoming order are tagged `resourceType: "ServiceRequest"`
(FHIR's name for both), and a document `"DocumentReference"`, so a `resource`
rule on those types removes the portal's copies with the FHIR ones, and a field
rule on them reaches these items too. The names in an item are judged as the
people and places they are (`worker/src/policy/references.ts`): a referring or
ordering clinician's name wherever the owner withholds clinicians' names, a
department or facility wherever Location is withheld, another organisation's
name wherever Organization is. The judging uses a synthetic FHIR-shaped
`source` per item that names only those roles; it is never returned, and there
is no raw resource behind a portal item, so `raw` is not offered.

### Coverage

One entry per selected health system, from the page's own sync row
(`portal_page_sync`), with `resourceType` naming the page (`portal_referrals`,
`portal_orders`, `portal_documents`): `never` before the first read, `failed`
with its code, `partial` when the list could not be proven whole, `stale` past
six hours (the pass is hourly), `ok` otherwise. A health system with no portal is
`not_applicable` (`reason: no_portal`), and a portal with no such page (ModMed)
`unsupported` -- neither is a gap. The last read's gaps are `parts` (each with a
plain `meaning` and whether it is an `expected` standing limitation), and each is
also a warning,
`portal_page_gap:<healthSystemId>:<page>:<part>:<reason>:<count>`, whatever the
status: a standing limit (`unread_not_opened`) is visible without being an error.
*/

import {
  PORTAL_DOCUMENT_TYPE,
  PORTAL_ORDER_TYPE,
  PORTAL_REFERRAL_TYPE,
} from "../db/item-vocabulary.ts";
import { documentFetchRefusal, referralStatusWord } from "../ehr/mychart/index.ts";
import { toIso } from "../lib/time.ts";
import { isHealthSystemDenied } from "../policy/rules.ts";

import { withinWindow } from "./collect.ts";
import { trackingOf } from "./coverage.ts";
import { stampFields } from "./stamps.ts";

import type {
  PortalDocument,
  PortalDocumentHandle,
  PortalOrder,
  PortalReferral,
  ReferralParty,
} from "../ehr/mychart/index.ts";
import type { RawEntry } from "../policy/filter.ts";
import type { PolicyRules } from "../policy/rules.ts";
import type { TaggedItem } from "./collect.ts";
import type { CoverageEntry, CoverageStatus } from "./coverage.ts";
import type {
  HealthSystemInfo,
  PortalPageName,
  PortalPageRecord,
  PortalPageSyncEntry,
  ToolDeps,
} from "./deps.ts";
import type { CoveragePart } from "./message-gaps.ts";

/** What the sync row says when the portal has no such page (`portal-pages.ts`). */
const PAGE_UNSUPPORTED_CODE = "portal_page_unsupported";

/** The pass is hourly; six hours is the slack visits and messages get too. */
export const PAGES_STALE_AFTER_SECONDS = 6 * 60 * 60;

/** The resource type each page's items carry: FHIR's name for what they are. */
const PAGE_RESOURCE_TYPE = {
  referrals: "ServiceRequest",
  orders: "ServiceRequest",
  documents: "DocumentReference",
} as const satisfies Record<PortalPageName, string>;

/** The resource type one page's items carry. */
function resourceTypeOf(page: PortalPageName): string {
  switch (page) {
    case "referrals":
    case "orders": {
      return PAGE_RESOURCE_TYPE.referrals;
    }
    case "documents": {
      return PAGE_RESOURCE_TYPE.documents;
    }
  }
}

/** What `coverage` calls one page. */
function coverageTypeOf(page: PortalPageName): string {
  return `portal_${page}`;
}

/** The change registry's item type for one page's items (`worker/src/db/item-vocabulary.ts`). */
const PAGE_ITEM_TYPE = {
  referrals: PORTAL_REFERRAL_TYPE,
  orders: PORTAL_ORDER_TYPE,
  documents: PORTAL_DOCUMENT_TYPE,
} as const satisfies Record<PortalPageName, string>;

/** The content type a portal file extension stands for, where it is a known one. */
const CONTENT_TYPES = new Map([
  ["PDF", "application/pdf"],
  ["TIF", "image/tiff"],
  ["TIFF", "image/tiff"],
  ["HTML", "text/html"],
  ["HTM", "text/html"],
  ["RTF", "application/rtf"],
  ["TXT", "text/plain"],
  ["JPG", "image/jpeg"],
  ["JPEG", "image/jpeg"],
  ["PNG", "image/png"],
]);

export interface PageFilters {
  from?: string | undefined;
  to?: string | undefined;
}

export interface PageItems {
  items: TaggedItem[];
  /** For the policy's judging only. Index-aligned with `items`; never returned. */
  sources: RawEntry[];
  healthSystemIds: string[];
}

interface Built {
  item: TaggedItem;
  source: RawEntry;
  /** What `from`/`to` and the order go by. */
  date: string | undefined;
}

function tags(healthSystem: HealthSystemInfo): { healthSystem: string; healthSystemId: string } {
  return { healthSystem: healthSystem.displayName, healthSystemId: healthSystem.id };
}

function bookkeeping<P>(
  healthSystem: HealthSystemInfo,
  record: PortalPageRecord<P>,
): Record<string, unknown> {
  return {
    source: "portal",
    firstParty: record.firstParty,
    ...(!record.firstParty && { via: healthSystem.id }),
    ...(record.missing && { noLongerListed: true }),
    ...tags(healthSystem),
    ...stampFields(record.stamps),
  };
}

function rawSource(healthSystem: HealthSystemInfo, resource: Record<string, unknown>): RawEntry {
  return { ...tags(healthSystem), resource };
}

function partyView(party: ReferralParty | undefined): Record<string, string> | undefined {
  if (party === undefined) return undefined;
  const kept = Object.entries(party).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
  );
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}

/** One stored referral as the item `get_referrals` answers with. */
function referralItem(
  healthSystem: HealthSystemInfo,
  record: PortalPageRecord<PortalReferral>,
): Built {
  const referral = record.item;
  const by = partyView(referral.referredBy);
  const to = partyView(referral.referredTo);
  const count = referral.authorizationCount;
  const item: TaggedItem = {
    resourceType: PAGE_RESOURCE_TYPE.referrals,
    kind: "portal_referral",
    id: record.id,
    ...(referral.referralNumber !== undefined && { referralNumber: referral.referralNumber }),
    status: referralStatusWord(referral.statusCode),
    ...(referral.statusCode !== "" && { statusCode: referral.statusCode }),
    ...(referral.statusText !== undefined && { statusText: referral.statusText }),
    ...(referral.createdOn !== undefined && { createdOn: referral.createdOn }),
    ...(referral.validFrom !== undefined && { validFrom: referral.validFrom }),
    ...(referral.validThrough !== undefined && { validThrough: referral.validThrough }),
    ...(by !== undefined && { referredBy: by }),
    ...(to !== undefined && { referredTo: to }),
    ...(referral.specialty !== undefined && { specialty: referral.specialty }),
    ...(referral.networkStatus !== undefined && { networkStatus: referral.networkStatus }),
    services: (referral.services ?? []).map((service) => ({
      ...(service.code !== undefined && { code: service.code }),
      description: service.description,
    })),
    detailsRead: referral.detailed,
    authorizationVisible: referral.authorizationVisible,
    // The portal lists no authorization on a referral it does not show them for;
    // where it does, only how many it listed is known.
    authorization:
      count !== undefined && count > 0 && referral.authorizationVisible ? { count } : null,
    ...bookkeeping(healthSystem, record),
  };
  const source = rawSource(healthSystem, {
    resourceType: PAGE_RESOURCE_TYPE.referrals,
    requester: { type: "Practitioner" },
    performer: [{ type: "Practitioner" }],
    locationReference: [{ type: "Location" }],
  });
  return { item, source, date: referral.createdOn ?? referral.validFrom };
}

/** One stored upcoming order as the item `get_portal_orders` answers with. */
function orderItem(healthSystem: HealthSystemInfo, record: PortalPageRecord<PortalOrder>): Built {
  const order = record.item;
  const item: TaggedItem = {
    resourceType: PAGE_RESOURCE_TYPE.orders,
    kind: "portal_order",
    id: record.id,
    name: order.name,
    status: record.missing ? "no_longer_listed" : "upcoming",
    ...(order.orderedOn !== undefined && { orderedAt: order.orderedOn }),
    ...(order.earliestDate !== undefined && { earliestDate: order.earliestDate }),
    ...(order.latestDate !== undefined && { latestDate: order.latestDate }),
    ...(order.softLatestDate !== undefined && { softLatestDate: order.softLatestDate }),
    anytime: order.anytime,
    approximate: order.approximate,
    standing: order.standing,
    ...(order.standingInfo !== undefined && { standingInfo: order.standingInfo }),
    ...(order.instructions !== undefined && { instructions: order.instructions }),
    ...(order.comments !== undefined && { comments: order.comments }),
    ...(order.category !== undefined && { category: order.category }),
    ...(order.orderedBy !== undefined && { orderedBy: order.orderedBy }),
    ...(order.lastDone !== undefined && { lastDone: order.lastDone }),
    ...(order.pastCompletions !== undefined && { pastCompletions: order.pastCompletions }),
    ...(order.organization !== undefined && { organization: order.organization }),
    ...bookkeeping(healthSystem, record),
  };
  const source = rawSource(healthSystem, {
    resourceType: PAGE_RESOURCE_TYPE.orders,
    requester: { type: "Practitioner" },
    performer: [{ type: "Organization" }],
  });
  return { item, source, date: order.orderedOn };
}

function contentTypeOf(document: PortalDocument): string | undefined {
  if (document.kind === "letter") return "text/html";
  const extension = document.fileExtension?.toUpperCase();
  return extension === undefined ? undefined : CONTENT_TYPES.get(extension);
}

/** A stored document with the fetch handles its last read stored (null: none). */
type PortalDocumentRecord = PortalPageRecord<PortalDocument> & {
  handle: PortalDocumentHandle | null;
};

/** One health system's stored documents, each with its handles. */
async function documentRecords(
  deps: ToolDeps,
  healthSystemId: string,
): Promise<PortalDocumentRecord[]> {
  const [records, handles] = await Promise.all([
    deps.portalDocuments(healthSystemId),
    deps.portalDocumentHandles(healthSystemId),
  ]);
  return records.map((record) => ({ ...record, handle: handles.get(record.id) ?? null }));
}

/** One stored document as the item `get_portal_documents` answers with. */
function documentItem(healthSystem: HealthSystemInfo, record: PortalDocumentRecord): Built {
  const document = record.item;
  const contentType = contentTypeOf(document);
  const item: TaggedItem = {
    resourceType: PAGE_RESOURCE_TYPE.documents,
    kind: document.kind,
    id: record.id,
    ...(document.docType !== undefined && { docType: document.docType }),
    ...((document.title ?? document.docType) !== undefined && {
      title: document.title ?? document.docType,
    }),
    ...(document.date !== undefined && { date: document.date }),
    ...(document.unread !== undefined && { unread: document.unread }),
    ...(contentType !== undefined && { contentType }),
    ...(document.fileExtension !== undefined && { fileExtension: document.fileExtension }),
    ...(document.author !== undefined && { author: document.author }),
    ...(document.department !== undefined && { department: document.department }),
    ...(document.result !== undefined && { result: document.result }),
    ...(document.downloadOnly === true && { downloadOnly: true }),
    ...(document.previewOnly === true && { previewOnly: true }),
    ...(document.signaturePending === true && { signaturePending: true }),
    // Exactly "get_portal_document_content will try to fetch it": read in the
    // portal, offered for download, with a handle to fetch it by.
    fetchable: documentFetchRefusal(document, record.handle) === null,
    ...bookkeeping(healthSystem, record),
  };
  const source = rawSource(healthSystem, {
    resourceType: PAGE_RESOURCE_TYPE.documents,
    author: [{ type: "Practitioner" }],
    custodian: { type: "Location" },
  });
  return { item, source, date: document.date };
}

/** Oldest first by the item's date; undated last; then by id, so the order is stable. */
function compare(a: Built, b: Built): number {
  const left = a.date ?? "\u{FFFF}";
  const right = b.date ?? "\u{FFFF}";
  if (left !== right) return left < right ? -1 : 1;
  const idA = String(a.item.id);
  const idB = String(b.item.id);
  return idA < idB ? -1 : Number(idA > idB);
}

async function collect<R>(
  selected: readonly HealthSystemInfo[],
  load: (healthSystemId: string) => Promise<R[]>,
  build: (healthSystem: HealthSystemInfo, record: R) => Built,
  filters: PageFilters,
): Promise<PageItems> {
  const built: Built[] = [];
  for (const healthSystem of selected) {
    const records = await load(healthSystem.id);
    for (const record of records) built.push(build(healthSystem, record));
  }
  const kept =
    filters.from === undefined && filters.to === undefined
      ? built
      : built.filter((entry) => withinWindow(entry.date, filters.from, filters.to));
  kept.sort(compare);
  return {
    items: kept.map((entry) => entry.item),
    sources: kept.map((entry) => entry.source),
    healthSystemIds: selected.map((healthSystem) => healthSystem.id),
  };
}

/** Every stored item of one page for the selected health systems. */
export function collectPage(
  deps: ToolDeps,
  page: PortalPageName,
  selected: readonly HealthSystemInfo[],
  rules: PolicyRules,
  filters: PageFilters,
): Promise<PageItems> {
  if (rules.resources.has(resourceTypeOf(page))) {
    return Promise.resolve({ items: [], sources: [], healthSystemIds: [] });
  }
  const allowed = selected.filter((healthSystem) => !isHealthSystemDenied(rules, healthSystem.id));
  switch (page) {
    case "referrals": {
      return collect(allowed, (id) => deps.portalReferrals(id), referralItem, filters);
    }
    case "orders": {
      return collect(allowed, (id) => deps.portalOrders(id), orderItem, filters);
    }
    case "documents": {
      return collect(allowed, (id) => documentRecords(deps, id), documentItem, filters);
    }
  }
}

/** One stored document an `id` names, as `get_portal_documents` would build it. */
export interface FoundDocument {
  healthSystem: HealthSystemInfo;
  record: PortalDocumentRecord;
  /** The item before any policy. */
  item: TaggedItem;
  /** For the policy's judging only; never returned. */
  source: RawEntry;
}

/**
Every stored document whose `id` is this one, among the selected health
systems the policy allows: none when the `DocumentReference` type is denied,
as `collectPage` would answer. More than one only when two health systems'
keys collide.
*/
export async function findPortalDocuments(
  deps: ToolDeps,
  selected: readonly HealthSystemInfo[],
  rules: PolicyRules,
  id: string,
): Promise<FoundDocument[]> {
  if (rules.resources.has(PAGE_RESOURCE_TYPE.documents)) return [];
  const found: FoundDocument[] = [];
  for (const healthSystem of selected) {
    if (isHealthSystemDenied(rules, healthSystem.id)) continue;
    const records = await documentRecords(deps, healthSystem.id);
    for (const record of records) {
      if (record.id !== id) continue;
      const built = documentItem(healthSystem, record);
      found.push({ healthSystem, record, item: built.item, source: built.source });
    }
  }
  return found;
}

type StatusFields = Pick<
  CoverageEntry,
  "status" | "errorCode" | "lastOkAt" | "ageHours" | "reason"
>;

/** What each gap reason means, and whether it is a known standing limitation. */
const GAP_MEANINGS: ReadonlyMap<string, { meaning: string; expected: boolean; standing?: true }> =
  new Map([
    [
      "unparsed_standing",
      {
        meaning:
          "This many rows the portal sent could not be read, in every read for three days or " +
          "more: a standing problem, left out, that no longer holds back change tracking.",
        expected: false,
        standing: true,
      },
    ],
    [
      "details_stuck",
      {
        meaning:
          "This many items' details have failed for three days or more; each keeps what was " +
          "stored and is tried again daily. A standing problem that no longer holds back " +
          "change tracking.",
        expected: false,
        standing: true,
      },
    ],
    [
      "pass_deadline",
      {
        meaning:
          "This many items' details were not read because the pass ran out of time for this " +
          "health system; they are read on a later pass.",
        expected: false,
      },
    ],
    [
      "unparsed",
      {
        meaning: "This many rows the portal sent could not be read and were left out.",
        expected: false,
      },
    ],
    [
      "part_failed",
      {
        meaning:
          "This part of the page could not be read at all on the last pass, or its paging " +
          "repeated rows it had already given.",
        expected: false,
      },
    ],
    [
      "part_unavailable",
      {
        meaning:
          "This part of the page answered with a web page instead of its data: the portal may " +
          "not offer it.",
        expected: false,
      },
    ],
    [
      "shorter_than_last",
      {
        meaning:
          "This list came back a page or more shorter than the last complete read of it, which " +
          "is what a stale paging position looks like; nothing in it was marked no longer listed.",
        expected: false,
      },
    ],
    [
      "portal_refused",
      {
        meaning:
          "The portal refused or failed a details call, so the pass stopped this page's details " +
          "calls; the rest are read on a later pass (the item that met it after all the others).",
        expected: false,
      },
    ],
    [
      "absence_unconfirmed",
      {
        meaning:
          "This many documents were missing from a complete read; each is marked no longer " +
          "listed only if the next complete read agrees.",
        expected: true,
      },
    ],
    [
      "paging_unverified",
      {
        meaning: "The list may go on past what was read, and how to ask for the rest is not known.",
        expected: false,
      },
    ],
    [
      "details_failed",
      {
        meaning:
          "This many items' details could not be read; each keeps what was stored and is tried " +
          "again a day later.",
        expected: false,
      },
    ],
    [
      "session_ended",
      {
        meaning: "The portal session ended while details were being read; the rest wait a pass.",
        expected: false,
      },
    ],
    [
      "backfill_pending",
      {
        meaning:
          "This many items' details are waiting their turn: each pass reads only so many, and " +
          "every one is read in time.",
        expected: true,
      },
    ],
    [
      "unread_not_opened",
      {
        meaning:
          "This many test results the portal still marks unread were not opened, so their scans " +
          "are not known; they are opened once the owner has read them in the portal.",
        expected: true,
      },
    ],
  ]);

/** A stored read's gaps as coverage parts, the page's part standing in for a folder. */
function partsOf(sync: PortalPageSyncEntry): CoveragePart[] {
  return sync.gaps.map((gap) => {
    const known = GAP_MEANINGS.get(gap.reason);
    return {
      folder: gap.part,
      reason: gap.reason,
      count: gap.count,
      meaning: known?.meaning ?? "A reason this server version cannot explain.",
      expected: known?.expected ?? false,
      ...(known?.standing === true && { standing: true }),
    };
  });
}

function statusOf(
  healthSystem: HealthSystemInfo,
  sync: PortalPageSyncEntry | undefined,
  now: number,
): StatusFields {
  // No portal at all, or a portal without this page: the answer, not a gap.
  if (healthSystem.portal === null) return { status: "not_applicable", reason: "no_portal" };
  if (sync === undefined) return { status: "never" };
  // A page the portal keeps answering with a web page (`portal_page_unavailable`)
  // is `failed` with that code below: a gap, never "unsupported".
  if (sync.lastErrorCode === PAGE_UNSUPPORTED_CODE) return { status: "unsupported" };
  const lastOkAt = sync.lastOkAt === null ? undefined : toIso(sync.lastOkAt);
  const since = { ...(lastOkAt !== undefined && { lastOkAt }) };
  if (sync.lastErrorCode !== null) {
    const status: CoverageStatus = "failed";
    return { status, errorCode: sync.lastErrorCode, ...since };
  }
  // Age first: a page that is always partial (My Documents past its first page)
  // must still say when its last read is days old.
  const age = sync.lastOkAt === null ? Infinity : now - sync.lastOkAt;
  if (age > PAGES_STALE_AFTER_SECONDS) {
    return {
      status: "stale",
      ...(Number.isFinite(age) && { ageHours: Math.floor(age / 3600) }),
      ...since,
    };
  }
  return { status: sync.complete ? "ok" : "partial", ...since };
}

/**
Per health system: is the stored page current, and what is known to be absent.
A `resource` rule on the page's FHIR type hides its coverage with its items,
and a denied health system never appears.
*/
export async function pageCoverage(
  deps: ToolDeps,
  page: PortalPageName,
  selected: readonly HealthSystemInfo[],
  rules: PolicyRules,
  now: number,
): Promise<{ coverage: CoverageEntry[]; warnings: string[] }> {
  if (rules.resources.has(resourceTypeOf(page))) return { coverage: [], warnings: [] };
  const [entries, tracking] = await Promise.all([deps.portalPageSync(), deps.changeTracking()]);
  const syncs = new Map(
    entries.filter((entry) => entry.page === page).map((entry) => [entry.healthSystemId, entry]),
  );
  const since = new Map(
    tracking
      .filter((entry) => entry.itemType === PAGE_ITEM_TYPE[page])
      .map((entry) => [entry.healthSystemId, entry.trackingSince]),
  );
  const coverage: CoverageEntry[] = [];
  const warnings: string[] = [];
  for (const healthSystem of selected) {
    if (isHealthSystemDenied(rules, healthSystem.id)) continue;
    const sync = syncs.get(healthSystem.id);
    const parts = sync?.lastErrorCode === null ? partsOf(sync) : [];
    coverage.push({
      healthSystemId: healthSystem.id,
      healthSystem: healthSystem.displayName,
      resourceType: coverageTypeOf(page),
      ...statusOf(healthSystem, sync, now),
      ...(parts.length > 0 && { parts }),
      // When change tracking began for this page's items; null while in baseline.
      ...(sync !== undefined && trackingOf(since.get(healthSystem.id) ?? null)),
    });
    if (sync?.lastErrorCode !== null) continue;
    for (const gap of sync.gaps) {
      warnings.push(
        `portal_page_gap:${healthSystem.id}:${page}:${gap.part}:${gap.reason}:${String(gap.count)}`,
      );
    }
  }
  return { coverage, warnings };
}
