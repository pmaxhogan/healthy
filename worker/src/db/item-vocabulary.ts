/**
The change registry's vocabulary: which item types are tracked, how each one's
changes are named, and the kinds a change can be. Pure -- no D1, no bindings --
so the MCP layer and plain-Node tests can name them without the repo.

`worker/src/db/repos/item-changes.ts` explains the registry; adding a type is
one line in {@link ITEM_TYPES} (see "Adding a type" there).
*/

/**
Raised whenever what a digest is taken over changes (a normalizer emits a new
field, a volatile one is dropped). Every stored digest carries it as a prefix;
one taken under another revision is replaced silently, with no `updated` event.
A unit test fails, naming this constant, when a pinned fixture's digest input
moves without it.
*/
export const CHANGE_DIGEST_REVISION = 2;

export const CHANGE_KINDS = [
  "new",
  "new_thread",
  "new_message",
  "status_changed",
  "updated",
  "now_unread",
  "no_longer_listed",
  "reappeared",
] as const;

export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** How one tracked type's changes are named. */
export interface ItemTypeSpec {
  /**
  `item`: a new key is `new`. `group`: a new key in a known group is
  `new_message`, the first new key of an unknown group `new_thread`.
  */
  arrival: "item" | "group";
  /**
  `status`: a status change is `status_changed`. `unread`: the status is
  `read`/`unread`, and only read -> unread is reported (`now_unread`).
  */
  status: "status" | "unread";
}

/**
The FHIR types tracked: the clinical search types of
`worker/src/fhir/search-registry.ts`, plus Patient. Not the reference types
(Practitioner, PractitionerRole, Location, Organization, Medication), which
are looked up by id and change by themselves, and not the synthetic `_` types.
Migration 0023 lists the same types; a unit test holds the two together.
*/
export const TRACKED_FHIR_TYPES = [
  "Patient",
  "Encounter",
  "Condition",
  "Observation",
  "MedicationRequest",
  "MedicationDispense",
  "AllergyIntolerance",
  "Immunization",
  "Procedure",
  "DiagnosticReport",
  "DocumentReference",
  "CarePlan",
  "CareTeam",
  "Goal",
  "Device",
  "Coverage",
  "ServiceRequest",
  "Specimen",
] as const;

export const PORTAL_MESSAGE_TYPE = "portal_message";
export const PORTAL_VISIT_TYPE = "portal_visit";
/** The portal's list pages (`worker/src/db/repos/portal-pages.ts`), one type each. */
export const PORTAL_REFERRAL_TYPE = "portal_referral";
export const PORTAL_ORDER_TYPE = "portal_order";
export const PORTAL_DOCUMENT_TYPE = "portal_document";

const PLAIN: ItemTypeSpec = { arrival: "item", status: "status" };

/** Every tracked type and how its changes are named. One line per type. */
export const ITEM_TYPES: ReadonlyMap<string, ItemTypeSpec> = new Map<string, ItemTypeSpec>([
  ...TRACKED_FHIR_TYPES.map((type): [string, ItemTypeSpec] => [type, PLAIN]),
  [PORTAL_MESSAGE_TYPE, { arrival: "group", status: "unread" }],
  [PORTAL_VISIT_TYPE, PLAIN],
  [PORTAL_REFERRAL_TYPE, PLAIN],
  [PORTAL_ORDER_TYPE, PLAIN],
  // A document's status is the portal's own read flag, as a message's is.
  [PORTAL_DOCUMENT_TYPE, { arrival: "item", status: "unread" }],
]);

export function isTrackedType(type: string): boolean {
  return ITEM_TYPES.has(type);
}
