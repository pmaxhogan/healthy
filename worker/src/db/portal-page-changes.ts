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

/** The gap reasons that may stand on a read that ends a baseline. See the module comment. */
const STANDING_REASONS: ReadonlySet<string> = new Set(["unread_not_opened", "absence_unconfirmed"]);

/** Whether one page's read may end its type's baseline. See the module comment. */
export function pageReadMayEndBaseline(read: {
  complete: boolean;
  gaps: readonly Pick<PageGap, "reason">[];
}): boolean {
  return read.complete && read.gaps.every((gap) => STANDING_REASONS.has(gap.reason));
}
