/**
`firstSeenAt` and `lastChangedAt`: what every item carries from the change
registry (`worker/src/db/repos/item-changes.ts`).

 - `firstSeenAt`: when the sync first saw the item, as an ISO instant. Null
   means it was already there when change tracking began for its health system
   and type (the answer's `coverage[].trackingSince`), never "unknown".
 - `lastChangedAt`: when the sync last detected a change to it (its arrival
   counts), or null when none has been seen.

Both are detection times on this server, never a clinical date. An item made
from several (a conversation, a collapsed condition, a visit both the portal
and FHIR know) takes the earliest first-seen -- a null among them is the
earliest of all -- and the latest change.

Pure: no bindings, no I/O.
*/

import { toIso } from "../lib/time.ts";

import type { ItemStamps } from "./deps.ts";

/** The two keys as an item carries them, or nothing when the reader did not say. */
export function stampFields(stamps: ItemStamps | undefined): {
  firstSeenAt?: string | null;
  lastChangedAt?: string | null;
} {
  if (stamps === undefined) return {};
  return {
    firstSeenAt: stamps.firstSeenAt === null ? null : toIso(stamps.firstSeenAt),
    lastChangedAt: stamps.lastChangedAt === null ? null : toIso(stamps.lastChangedAt),
  };
}

function own(item: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(item, key) ? Reflect.get(item, key) : undefined;
}

/**
The stamps of an item made from several, from the members that carry them
(a member whose stamps a rule withheld does not count). Nothing when none does.
*/
export function mergedStampFields(members: readonly Readonly<Record<string, unknown>>[]): {
  firstSeenAt?: string | null;
  lastChangedAt?: string | null;
} {
  const firsts = members
    .filter((member) => Object.hasOwn(member, "firstSeenAt"))
    .map((member) => stringOrNull(own(member, "firstSeenAt")));
  const changes = members
    .filter((member) => Object.hasOwn(member, "lastChangedAt"))
    .map((member) => stringOrNull(own(member, "lastChangedAt")));
  return {
    ...(firsts.length > 0 && { firstSeenAt: earliest(firsts) }),
    ...(changes.length > 0 && { lastChangedAt: latest(changes) }),
  };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** The earliest instant, where null (there before tracking began) is earliest of all. */
function earliest(values: readonly (string | null)[]): string | null {
  let found: string | null = null;
  for (const value of values) {
    if (value === null) return null;
    if (found === null || value < found) found = value;
  }
  return found;
}

/** The latest instant, ignoring null (no change seen). */
function latest(values: readonly (string | null)[]): string | null {
  let found: string | null = null;
  for (const value of values) {
    if (value !== null && (found === null || value > found)) found = value;
  }
  return found;
}
