// Synthetic stored portal-page records, as `deps.portalReferrals` /
// `portalOrders` / `portalDocuments` hand them to the tools. Every value is
// invented; no real organisation, person or record is named.

import type {
  PortalDocument,
  PortalOrder,
  PortalReferral,
} from "../../../src/ehr/mychart/index.ts";
import type { PortalPageRecord, PortalPageSyncEntry } from "../../../src/mcp/deps.ts";

/** Overrides that may unset a field by passing `undefined`. */
type Overrides<T> = { [K in keyof T]?: T[K] | undefined };

/** A base with overrides applied, an `undefined` override removing the field. */
function apply<T extends object>(base: T, overrides: Overrides<T>): T {
  const merged: Record<string, unknown> = { ...base, ...overrides };
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) Reflect.deleteProperty(merged, key);
  }
  return merged as T;
}

export const CLINICIAN = "Dr. Ada Example";
export const SECOND_CLINICIAN = "Dr. Bo Sample";
export const DEPARTMENT = "Example Annex Department";
export const OTHER_ORG = "Sample Partner Health";

export function referral(overrides: Overrides<PortalReferral> = {}): PortalReferral {
  return apply<PortalReferral>(
    {
      identity: "rfl:100000001",
      listDigest: "list-digest-1",
      referralNumber: "100000001",
      statusCode: "2",
      statusText: "Open",
      createdOn: "2026-01-10",
      validFrom: "2026-01-10",
      validThrough: "2026-07-10",
      referredBy: { name: CLINICIAN, department: "Example Clinic Department" },
      referredTo: { department: DEPARTMENT, departmentSpecialty: "Invented Specialty" },
      specialty: "Invented Care Line",
      services: [
        { code: "10001", description: "INVENTED SERVICE EXAMPLE" },
        { description: "FREE TEXT" },
      ],
      authorizationVisible: false,
      authorizationCount: 0,
      detailed: true,
    },
    overrides,
  );
}

export function order(overrides: Overrides<PortalOrder> = {}): PortalOrder {
  return apply<PortalOrder>(
    {
      identity: "ord:example#1",
      name: "EXAMPLE LAB PANEL",
      orderedOn: "2026-01-12",
      earliestDate: "2026-01-12",
      latestDate: "2026-03-12",
      anytime: false,
      approximate: false,
      standing: false,
      instructions: "Fast for eight hours before the test.",
      category: "Lab",
      orderedBy: CLINICIAN,
      external: false,
    },
    overrides,
  );
}

export function document(overrides: Overrides<PortalDocument> = {}): PortalDocument {
  return apply<PortalDocument>(
    {
      identity: "doc:example#1",
      kind: "document",
      title: "Invented Paperwork Example",
      docType: "Invented Form Type",
      date: "2026-01-15",
      unread: true,
      fileExtension: "PDF",
      external: false,
      handle: { dcsId: "WP-24dcs-0001-24x", docId: "WP-24doc-0001-24x", organizationId: "" },
    },
    overrides,
  );
}

export function record<P>(
  id: string,
  item: P,
  extra: Partial<Omit<PortalPageRecord<P>, "id" | "item">> = {},
): PortalPageRecord<P> {
  return { id, item, missing: false, firstParty: true, changedAt: 0, ...extra };
}

export function pageSync(
  healthSystemId: string,
  page: PortalPageSyncEntry["page"],
  lastOkAt: number,
  extra: Partial<PortalPageSyncEntry> = {},
): PortalPageSyncEntry {
  return {
    healthSystemId,
    page,
    lastAttemptAt: lastOkAt,
    lastOkAt,
    lastErrorCode: null,
    complete: true,
    count: 1,
    gaps: [],
    ...extra,
  };
}
