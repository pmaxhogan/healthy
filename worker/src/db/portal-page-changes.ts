/**
What the portal's list pages tell the change registry
(`worker/src/db/repos/item-changes.ts`): the digest each item's changes are
judged by, what a read that left a field blank keeps, and when one page's read
may end its type's baseline. Pure -- no D1, no bindings -- so the rules are
unit-tested in plain Node.

### Identity (in the loaders, `worker/src/ehr/mychart/*.ts`)

Only fields intrinsic to the item, straight from its own row: never a name
looked up in a map the same answer carries, never how the portal offers it,
never anything that changes over the item's life. A document: type,
description, date. A letter: date, reason, raw department and author ids. An
order: name, date. A test result (whose scans are `<result>/scan<n>`): name and
type. A referral: its number. Items identical in all of that are twins, whose
numbers are assigned once and remembered (`pairTwins`, paired by the row's
own id in the portal, kept as `row_ref`).

### Digests

A digest is taken over the parsed item as stored, minus what is not a change
to it: its identity (already the key), the portal's per-session tokens (a
document's fetch handles, stored apart), a referral's list bookkeeping and its
`detailed` flag (details arriving a pass after the listing are not a change),
the portal-wide `authorizationVisible` flag (one flip would touch every
referral), a document's read flag (its status: `now_unread`, and never also
`updated` the other way), its offer (`fileExtension`, `downloadOnly`,
`previewOnly`) and its `external` (a lookup). A change to what these take in
moves every stored digest of its type and needs `CHANGE_DIGEST_REVISION`
raised.

### Blank never overwrites known

A live read has returned a document's extension blank (and its download-only
flag flipped) for one call, the next call as before. So a field a read leaves
blank, where the stored copy has a value, is no information: the stored value
is kept (`steadyDocument`, `steadyOrder`, `steadyReferral`), in the stored row
and so in the digest, and one blank read neither rewrites nor logs anything.
The cost: a value the portal really drops is kept until the item changes
otherwise.

### Baselines

A page's type leaves baseline on the first read whose every gap is a standing
one (`pageReadMayEndBaseline`): `unread_not_opened` (a result the portal marks
unread is never opened, for as long as the owner leaves it unread),
`absence_unconfirmed` (a row the read did not return: nothing about it can be
logged as new later), and the two that a problem becomes after three days on
the same items -- `details_stuck` and `unparsed_standing` -- which stay
visible as problems but no longer hold the baseline. Everything else waits: a
referral's or result's details not yet read (`backfill_pending`,
`session_ended`, `portal_refused`, `pass_deadline`, a fresh `details_failed`)
would otherwise surface as `updated` referrals or `new` result scans once
read, which is the flood the baseline exists to prevent.
*/

import type {
  PageGap,
  PortalDocument,
  PortalOrder,
  PortalReferral,
  ReferralParty,
} from "../ehr/mychart/index.ts";

/**
JSON with every object's keys in sorted order, so two equal items hash equal
however their fields were assembled (a referral's details merged back in from
storage arrive in a different order than a fresh read's).
*/
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry: unknown) => sortKeys(entry));
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
  return Object.fromEntries(entries.map(([key, entry]) => [key, sortKeys(entry)]));
}

/** A copy of `item` without `keys`. */
function without(item: object, keys: readonly string[]): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...item };
  for (const key of keys) Reflect.deleteProperty(copy, key);
  return copy;
}

/** What a referral's change digest is taken over. */
export function referralDigestInput(referral: PortalReferral): string {
  return canonicalJson(
    without(referral, [
      "identity",
      "listDigest",
      "detailsError",
      "detailsStopper",
      "detailed",
      "authorizationVisible",
      "rowId",
    ]),
  );
}

/** What an upcoming order's change digest is taken over. */
export function orderDigestInput(order: PortalOrder): string {
  return canonicalJson(without(order, ["identity", "rowId"]));
}

/** What a document's change digest is taken over: see the module comment. */
export function documentDigestInput(document: PortalDocument): string {
  return canonicalJson(
    without(document, [
      "identity",
      "handle",
      "unread",
      "fileExtension",
      "downloadOnly",
      "previewOnly",
      "external",
      "rowId",
    ]),
  );
}

// --- blank never overwrites known --------------------------------------------------

/**
One read's document with what it left blank filled from the stored copy: see
the module comment. A My Documents row with a blank extension says nothing
about how the file is offered, so its extension and offer flags (and its
handle's extension) are the stored copy's; with nothing stored, no offer flag
read beside a blank extension is kept. A letter's author and department, and a
scan's `external`, come from lookups: a blank one keeps the stored value.
*/
export function steadyDocument(
  read: PortalDocument,
  prior: PortalDocument | undefined,
): PortalDocument {
  switch (read.kind) {
    case "document": {
      return read.fileExtension === undefined ? steadyOffer(read, prior) : read;
    }
    case "letter": {
      return steadyLetter(read, prior);
    }
    case "result_scan": {
      // An organisation lookup that came back blank reads as local.
      return !read.external && prior?.external === true ? { ...read, external: true } : read;
    }
  }
}

function steadyOffer(read: PortalDocument, prior: PortalDocument | undefined): PortalDocument {
  const out: PortalDocument = { ...read };
  for (const field of ["fileExtension", "downloadOnly", "previewOnly"] as const) {
    Reflect.deleteProperty(out, field);
    const known: unknown = prior === undefined ? undefined : Reflect.get(prior, field);
    if (known !== undefined) Reflect.set(out, field, known);
  }
  if (out.handle !== undefined && out.fileExtension !== undefined) {
    out.handle = { ...out.handle, fileExtension: out.fileExtension };
  }
  return out;
}

function steadyLetter(read: PortalDocument, prior: PortalDocument | undefined): PortalDocument {
  const author = read.author ?? prior?.author;
  const department = read.department ?? prior?.department;
  return {
    ...read,
    ...(author !== undefined && { author }),
    ...(department !== undefined && { department }),
  };
}

/**
One read's order with a blank looked-up field kept from the stored copy: its
clinician, its category, and its organisation -- a blank organisation lookup
also reads as local, so an order stored as another organisation's stays so.
*/
export function steadyOrder(read: PortalOrder, prior: PortalOrder | undefined): PortalOrder {
  if (prior === undefined) return read;
  const out: PortalOrder = { ...read };
  if (out.orderedBy === undefined && prior.orderedBy !== undefined) out.orderedBy = prior.orderedBy;
  if (out.category === undefined && prior.category !== undefined) out.category = prior.category;
  if (out.organization === undefined && prior.external) {
    out.external = true;
    if (prior.organization !== undefined) out.organization = prior.organization;
  }
  return out;
}

/** One side of a referral with its blank name or facility kept from the stored side. */
function steadyParty(
  read: ReferralParty | undefined,
  prior: ReferralParty | undefined,
): ReferralParty | undefined {
  if (prior === undefined) return read;
  const name = read?.name ?? prior.name;
  const facility = read?.facility ?? prior.facility;
  const out: ReferralParty = {
    ...read,
    ...(name !== undefined && { name }),
    ...(facility !== undefined && { facility }),
  };
  return Object.keys(out).length === 0 ? undefined : out;
}

/** One read's referral with the names its list left blank kept from the stored copy. */
export function steadyReferral(
  read: PortalReferral,
  prior: PortalReferral | undefined,
): PortalReferral {
  if (prior === undefined) return read;
  const out: PortalReferral = { ...read };
  const by = steadyParty(read.referredBy, prior.referredBy);
  const to = steadyParty(read.referredTo, prior.referredTo);
  if (by !== undefined) out.referredBy = by;
  if (to !== undefined) out.referredTo = to;
  return out;
}

/** True when a document read left blank something `steadyDocument` would fill in. */
export function documentHasBlanks(item: PortalDocument): boolean {
  switch (item.kind) {
    case "document": {
      return item.fileExtension === undefined;
    }
    case "letter": {
      return item.author === undefined || item.department === undefined;
    }
    case "result_scan": {
      return !item.external;
    }
  }
}

/** True when an order read left blank something `steadyOrder` would fill in. */
export function orderHasBlanks(item: PortalOrder): boolean {
  return (
    item.orderedBy === undefined ||
    item.category === undefined ||
    (!item.external && item.organization === undefined)
  );
}

/** True when a referral read left blank something `steadyReferral` would fill in. */
export function referralHasBlanks(item: PortalReferral): boolean {
  return (
    item.referredBy?.name === undefined ||
    item.referredTo?.name === undefined ||
    item.referredTo.facility === undefined
  );
}

// --- baselines ------------------------------------------------------------------------

/** The gap reasons that may stand on a read that ends a baseline. See the module comment. */
const STANDING_REASONS: ReadonlySet<string> = new Set([
  "unread_not_opened",
  "absence_unconfirmed",
  "details_stuck",
  "unparsed_standing",
]);

/**
Whether one page's read may end its type's baseline: every gap a standing
one, and the list whole -- or not whole only because of rows that have been
unparseable for days (`unparsed_standing`).
*/
export function pageReadMayEndBaseline(read: {
  complete: boolean;
  gaps: readonly Pick<PageGap, "reason">[];
}): boolean {
  return (
    read.gaps.every((gap) => STANDING_REASONS.has(gap.reason)) &&
    (read.complete || read.gaps.some((gap) => gap.reason === "unparsed_standing"))
  );
}
