/**
What the portal's list pages tell the change registry
(`worker/src/db/repos/item-changes.ts`): the digest each item's changes are
judged by, and when one page's read may end its type's baseline. Pure -- no
D1, no bindings -- so the rules are unit-tested in plain Node.

### Digests

A digest is taken over the parsed item as stored, minus what is not the item:
its identity (already the key), the portal's per-session tokens (a document's
fetch handles, which live apart from it), a referral's list digest (the
plan's bookkeeping), and -- for a document -- its read flag, which is the
item's status (`now_unread`) and must never also read as `updated` when it
goes the other way. A change to what these take in moves every stored digest
of its type and needs `CHANGE_DIGEST_REVISION` raised.

### Blank never overwrites known

A field a read leaves blank where the stored copy has a value is no
information, not a change (`steadyDocument`, `steadyOrder`): a live read has
blanked a document's extension for one call. The fields that can do that are
kept out of identities altogether (`worker/src/ehr/mychart/documents.ts`,
`orders.ts`).

### Baselines

A page's type leaves baseline on the first read that saw its whole list and
has no gap at all but a standing one. Standing here means only
`unread_not_opened` (a result the portal marks unread is never opened, for as
long as the owner leaves it unread, so waiting for it could wait forever) and
`absence_unconfirmed` (a row the read did not return: nothing about it can be
logged as new later). Everything else waits: a referral's or result's details
not yet read (`backfill_pending`, `session_ended`, `portal_refused`,
`details_failed`) would otherwise surface as `updated` referrals or `new`
result scans once read, which is the flood the baseline exists to prevent.
*/

import type { PageGap, PortalDocument, PortalOrder, PortalReferral } from "../ehr/mychart/index.ts";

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
  return canonicalJson(without(referral, ["identity", "listDigest", "detailsError"]));
}

/** What an upcoming order's change digest is taken over. */
export function orderDigestInput(order: PortalOrder): string {
  return canonicalJson(without(order, ["identity"]));
}

/** What a document's change digest is taken over: never its handles or its read flag. */
export function documentDigestInput(document: PortalDocument): string {
  return canonicalJson(without(document, ["identity", "handle", "unread"]));
}

// --- blank never overwrites known --------------------------------------------------

/**
One read's document with what it left blank filled from the stored copy.

A live read has returned a My Documents row with its extension blank and its
download-only flag flipped for one call, the next call as before. So a
document whose extension is blank is a read that says nothing about how the
file is offered: its extension and offer flags (`downloadOnly`,
`previewOnly`) are the stored copy's, and its handle's extension too -- one
blank read is not a change and rewrites nothing. A letter's author and
department are looked up in maps the answer carries, so a blank one keeps the
stored name likewise. With nothing stored, a blank extension keeps no offer
flag (a flag read alongside it cannot be trusted either).
*/
export function steadyDocument(
  read: PortalDocument,
  prior: PortalDocument | undefined,
): PortalDocument {
  if (read.kind === "document" && read.fileExtension === undefined) {
    return steadyOffer(read, prior);
  }
  return read.kind === "letter" ? steadyLetter(read, prior) : read;
}

/** A My Documents row read with a blank extension: how it is offered is the stored copy's. */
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

/** A letter with a blank author or department keeps the stored one. */
function steadyLetter(read: PortalDocument, prior: PortalDocument | undefined): PortalDocument {
  const author = read.author ?? prior?.author;
  const department = read.department ?? prior?.department;
  return {
    ...read,
    ...(author !== undefined && { author }),
    ...(department !== undefined && { department }),
  };
}

/** One read's order with a blank looked-up name (clinician, organisation) kept from the stored copy. */
export function steadyOrder(read: PortalOrder, prior: PortalOrder | undefined): PortalOrder {
  const out: PortalOrder = { ...read };
  if (out.orderedBy === undefined && prior?.orderedBy !== undefined)
    out.orderedBy = prior.orderedBy;
  if (out.external && out.organization === undefined && prior?.organization !== undefined) {
    out.organization = prior.organization;
  }
  return out;
}

/** True when a read left blank what `steadyDocument` / `steadyOrder` would fill in. */
export function hasBlanks(item: PortalDocument | PortalOrder): boolean {
  if ("kind" in item) {
    return item.kind === "document"
      ? item.fileExtension === undefined
      : item.kind === "letter" && (item.author === undefined || item.department === undefined);
  }
  return item.orderedBy === undefined || (item.external && item.organization === undefined);
}

/** The gap reasons that may stand on a read that ends a baseline. See the module comment. */
const STANDING_REASONS: ReadonlySet<string> = new Set(["unread_not_opened", "absence_unconfirmed"]);

/** Whether one page's read may end its type's baseline. See the module comment. */
export function pageReadMayEndBaseline(read: {
  complete: boolean;
  gaps: readonly Pick<PageGap, "reason">[];
}): boolean {
  return read.complete && read.gaps.every((gap) => STANDING_REASONS.has(gap.reason));
}
