/**
What the portal's list pages share: referrals, upcoming orders and documents.

Each of those pages is read by a pure crawler in the style of `messages.ts`
(`referrals.ts`, `orders.ts`, `documents.ts`): the caller hands it a `post` that
has already dealt with the session, the antiforgery token and the "200 carrying
HTML" failure (`client.ts`), and gets back parsed items. Nothing here logs,
stores or knows a health system.

### What a load says about itself

Every loader answers `{items, complete, gaps}`:

 - `complete` is about the LIST: true only when every page of it was read and
   every row parsed. The caller marks a stored item missing only after a
   complete read, so an incomplete one can never make something disappear.
 - `gaps` says what is known to be absent, by part and reason, as stable codes
   and counts -- never a name, an id or a date. Some gaps are standing limits
   rather than failures (a result the portal still marks unread is never
   opened, so its scans are not known): see `PageGapReason`.

### Identity

The portal's ids are `WP-...` tokens. Within one session the same item keeps
the same token across calls (checked in a capture), but nothing shows that a
token survives a new sign-in, so an item is identified by its own immutable
content instead (`identityOf`), and the tokens are kept only as the handles a
later fetch needs. A referral is the exception: its referral number is the
health system's own plain number, and that is what it is keyed on.
*/

import { isAppError } from "../../lib/errors.ts";

/**
Why part of a page is not in a load. A fixed vocabulary, stored and served as is.

 - `unparsed`: rows the portal sent that did not have the shape this reader
   knows. They are not in `items`, and the list is not complete.
 - `part_failed`: one part of the page could not be read at all (its error
   code is logged, not stored here), or a paged part repeated a row it had
   already given (the session's paging position moved under the read). The
   list is not complete.
 - `part_unavailable`: one part answered with a web page or a non-200 status
   where its JSON belongs -- the portal may not offer it. The list is not
   complete.
 - `paging_unverified`: the list may continue past what was read, and how to
   ask for the rest has not been observed. The list is not complete.
 - `shorter_than_last`: a paged list came back a page or more shorter than the
   last complete read of it (or empty where that read was not), which a
   session whose paging position did not reset looks exactly like. Nothing in
   it is flagged missing; the list is not complete.
 - `details_failed`: an item's details call failed; it keeps what was stored.
 - `details_stuck`: the same, for an item whose details have failed (and not
   been read since) for three days or more: a standing problem, still shown,
   that no longer holds its type in change-tracking baseline.
 - `session_ended`: the session ended while details were being read; the rest
   are read on a later pass.
 - `portal_refused`: the portal refused or failed a details call (a 403, a
   429, a 5xx, a timeout), so this pass stopped this page's details calls; the
   rest are read on a later pass, with no hold-back.
 - `pass_deadline`: the pass's time for this health system's pages ran out
   before these details were read; the rest are read on a later pass.
 - `unparsed_standing`: rows the reader could not parse, in every read for
   three days or more: a standing problem, still shown, that no longer holds
   its type in change-tracking baseline. The list is still not complete.
 - `backfill_pending`: details not read yet because each pass reads only so
   many (a pace, not a cap: every one is eventually read).
 - `unread_not_opened`: a test result the portal still marks unread is never
   opened, because opening it may mark it read. Its scans are known once the
   owner has read it.
 - `absence_unconfirmed`: rows a complete read did not return that are flagged
   missing only if the next complete read agrees (My Documents, whose paging
   lives in the session).
*/
export type PageGapReason =
  | "unparsed"
  | "part_failed"
  | "part_unavailable"
  | "paging_unverified"
  | "shorter_than_last"
  | "details_failed"
  | "details_stuck"
  | "session_ended"
  | "portal_refused"
  | "pass_deadline"
  | "unparsed_standing"
  | "backfill_pending"
  | "unread_not_opened"
  | "absence_unconfirmed";

/** Every gap reason, for validating what is read back from storage. */
export const PAGE_GAP_REASONS: readonly PageGapReason[] = [
  "unparsed",
  "part_failed",
  "part_unavailable",
  "paging_unverified",
  "shorter_than_last",
  "details_failed",
  "details_stuck",
  "session_ended",
  "portal_refused",
  "pass_deadline",
  "unparsed_standing",
  "backfill_pending",
  "unread_not_opened",
  "absence_unconfirmed",
];

/** The reasons that leave the list itself unproven, so nothing may be marked missing. */
const LIST_GAP_REASONS: ReadonlySet<PageGapReason> = new Set([
  "unparsed",
  "unparsed_standing",
  "part_failed",
  "part_unavailable",
  "paging_unverified",
  "shorter_than_last",
]);

export interface PageGap {
  /** Which part of the page: `list`, `details`, `letters`, `my_documents`, `results`, `result_details`. */
  part: string;
  reason: PageGapReason;
  count: number;
}

export interface PageLoad<T> {
  items: T[];
  /** True when the whole list was read and every row parsed. See the module comment. */
  complete: boolean;
  gaps: PageGap[];
  /** Portal requests this load made, for the log line. */
  requests: number;
  /**
  The error code that stopped this load's details calls (`stopsDetails`).
  When it also stops the pass (`stopsThePass`: a refusal, or the session
  gone) the caller makes no further call to this portal in this pass.
  */
  stopped?: string;
}

/**
What storage says about one item's details:

 - `known`: stored for this very list entry, so there is nothing to open.
 - `failed_recently`: opening them for this list entry failed within the last
   day. Not tried again until then -- otherwise items that always fail, listed
   ahead of the rest, would spend every pass's pace and the rest would never be
   opened -- but still reported as `details_failed`.
 - `open`: never read for this list entry (new, or the entry changed).
 - `retry`: to be opened, but its last try failed (or the portal stopped the
   pass on it). Tried after every `open` one, so one that always fails cannot
   use up a pass's pace, or stop its details, ahead of the rest.
*/
export type DetailState = "known" | "failed_recently" | "open" | "retry";

/**
Which items' details are already stored, so a pass opens only what is new or
changed. `listDigest` is a digest of the item's list entry: when it moves, the
details are read again.
*/
export interface DetailPlan {
  state(identity: string, listDigest: string): Promise<DetailState>;
  /**
  True when this entry's details have failed, and not been read since, for
  long enough that its gap is a standing one (`details_stuck`).
  */
  stuck(identity: string, listDigest: string): Promise<boolean>;
  /** Details calls one load may make. A pace: the rest are read next pass. */
  pace: number;
  /** True once the pass's time is spent: no further details call is made. */
  expired?: (() => boolean) | undefined;
}

/** A plan that knows nothing and opens everything: what a test or a one-off read uses. */
export const OPEN_EVERYTHING: DetailPlan = {
  state: () => Promise.resolve("open"),
  stuck: () => Promise.resolve(false),
  pace: Infinity,
};

/**
How one paced details call went: its value, or why not. `failure` is the
item's own error code (held back a day); `stopper` the code of a call that
stopped the details (a strike, see `worker/src/db/repos/portal-pages.ts`).
*/
export type DetailOutcome<T> =
  { read: true; value: T } | { read: false; failure: string | null; stopper?: string };

/**
The order to open details in: every row whose state is not `retry` first, in
list order, then the `retry` ones, in list order.
*/
export function detailOrder(states: readonly DetailState[]): number[] {
  const indices = states.map((_, index) => index);
  return [
    ...indices.filter((index) => states[index] !== "retry"),
    ...indices.filter((index) => states[index] === "retry"),
  ];
}

/** POST one JSON endpoint and hand back its parsed body. */
export type PagePost = (path: string, label: string, body: unknown) => Promise<unknown>;

// --- reading untrusted JSON ----------------------------------------------------

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One own property, or undefined. Never an inherited one. */
export function own(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

/** A string property, trimmed, or "". */
export function str(value: unknown, key: string): string {
  const found = own(value, key);
  return typeof found === "string" ? found.trim() : "";
}

export function bool(value: unknown, key: string): boolean {
  return own(value, key) === true;
}

/** An object-valued array property, keeping only the objects. */
export function records(value: unknown, key: string): Json[] {
  const found = own(value, key);
  return Array.isArray(found) ? (found as unknown[]).filter((entry) => isRecord(entry)) : [];
}

/** A string-valued array property, trimmed, keeping only non-empty strings. */
export function strings(value: unknown, key: string): string[] {
  const found = own(value, key);
  return Array.isArray(found)
    ? (found as unknown[])
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "")
    : [];
}

/** An id-keyed object as a Map, so a portal key never touches a prototype. */
export function keyed(value: unknown, key: string): Map<string, unknown> {
  const found = own(value, key);
  return new Map<string, unknown>(isRecord(found) ? Object.entries(found) : []);
}

/** A non-empty string or nothing, for spreading into an optional field. */
export function optional<K extends string>(key: K, value: string): Partial<Record<K, string>> {
  return value === "" ? {} : ({ [key]: value } as Record<K, string>);
}

// --- dates -----------------------------------------------------------------------

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const US_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u;

function validDate(year: number, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1) return undefined;
  return date.getUTCDate() === day ? date.toISOString().slice(0, 10) : undefined;
}

/** `2026-01-31` or `1/31/2026` as `2026-01-31`; anything else undefined. */
export function calendarDate(value: string): string | undefined {
  const iso = ISO_DATE.exec(value);
  if (iso !== null) return validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = US_DATE.exec(value);
  return us === null ? undefined : validDate(Number(us[3]), Number(us[1]), Number(us[2]));
}

/** An ISO instant normalised to UTC, or undefined when it does not parse. */
export function instant(value: string): string | undefined {
  if (value === "") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

// --- identity --------------------------------------------------------------------

const encoder = new TextEncoder();

/** Lower-case hex SHA-256. Plain WebCrypto, so this module needs no runtime. */
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
A content identity for each of several items, by the fields that never change
for one item. Two items with the same fields are told apart by an ordinal
(`#1`, `#2`, ...), so a list with honest duplicates still yields one identity
per item.

The ordinal must not follow the order the portal happened to list them in:
some lists come from an object keyed by per-session tokens, whose order is
the token's. So duplicates are numbered after sorting on `tiebreak[i]`, a
stable digest of each item's other content -- never a read/unread flag, which
would swap two twins' identities the moment one of them is read -- and only
twins identical in that too fall back to the portal's order (which is then
the only thing that tells them apart at all).
*/
export async function identitiesOf(
  prefix: string,
  parts: readonly (readonly string[])[],
  tiebreak: readonly string[] = [],
): Promise<string[]> {
  const bases = await Promise.all(parts.map((fields) => sha256Hex(fields.join("\u{0}"))));
  const order = bases.map((base, index) => ({ base, index, key: tiebreak.at(index) ?? "" }));
  order.sort((a, b) => {
    if (a.base !== b.base) return a.base < b.base ? -1 : 1;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return a.index - b.index;
  });
  const out: string[] = Array.from({ length: bases.length }, () => "");
  const seen = new Map<string, number>();
  for (const { base, index } of order) {
    const ordinal = (seen.get(base) ?? 0) + 1;
    seen.set(base, ordinal);
    out[index] = `${prefix}:${base}#${String(ordinal)}`;
  }
  return out;
}

/** A digest of one item's tie-break fields: see `identitiesOf`. */
export function tiebreakOf(fields: readonly string[]): Promise<string> {
  return sha256Hex(fields.join("\u{0}"));
}

/** The digest of a list entry's change-relevant fields: what tells a pass to re-read details. */
export function listDigestOf(fields: readonly string[]): Promise<string> {
  return sha256Hex(fields.join("\u{0}"));
}

/** Add one gap, merging with an existing one of the same part and reason. */
export function addGap(gaps: PageGap[], part: string, reason: PageGapReason, count = 1): void {
  if (count <= 0) return;
  const existing = gaps.find((gap) => gap.part === part && gap.reason === reason);
  if (existing === undefined) gaps.push({ part, reason, count });
  else existing.count += count;
}

/** True when no gap leaves the list unproven. */
export function listComplete(gaps: readonly PageGap[]): boolean {
  return gaps.every((gap) => !LIST_GAP_REASONS.has(gap.reason));
}

/** A failure that means the session is gone, so no further call can work either. */
function sessionGone(code: string): boolean {
  return code === "portal_session_expired" || code === "portal_2fa_required";
}

/**
A failure after which this pass makes no further call to the portal at all:
the session is gone, or the portal refused us (`portal_bot_blocked`: a 403, a
429 or a challenge page). Calling on would only spend the portal's patience.
*/
export function stopsThePass(code: string): boolean {
  return sessionGone(code) || code === "portal_bot_blocked";
}

/**
A failure after which this page makes no further details call this pass: any
of `stopsThePass`, or the portal failing (`portal_unreachable`: a 5xx, a
transport failure or a timeout). Holding the rest back a day for the portal's
own bad minute would park items that never failed; the one that met it gets a
strike instead (`worker/src/db/repos/portal-pages.ts`).
*/
export function stopsDetails(code: string): boolean {
  return stopsThePass(code) || code === "portal_unreachable";
}

/**
The details calls of one load, at the plan's pace. Each `read` either makes the
call or records why not, as a gap on `part`: the pace is spent
(`backfill_pending`), the pass's time is spent (`pass_deadline`), the session
ended (`session_ended`) or the portal refused or failed (`portal_refused`) --
on this call or an earlier one -- or the call itself failed (`details_failed`,
or `details_stuck` for an item that has been failing for days).
*/
export class DetailPace {
  private budget: number;
  /** The code that stopped the pace, or null while it runs. */
  stopped: string | null = null;

  constructor(
    pace: number,
    private readonly gaps: PageGap[],
    private readonly part: string,
    private readonly expired: () => boolean = () => false,
  ) {
    this.budget = pace;
  }

  private stoppedReason(): PageGapReason {
    return this.stopped !== null && sessionGone(this.stopped) ? "session_ended" : "portal_refused";
  }

  /**
  Make one details call, or say why not. `failure` is the call's own error
  code, for storage to hold the item back a day; null when the call was not
  made (the pace or the time was spent, or the details had stopped) or when it
  is what stopped them -- that call's code is `stopper` instead.
  */
  async read<T>(call: () => Promise<T>, stuck = false): Promise<DetailOutcome<T>> {
    if (this.stopped !== null) {
      addGap(this.gaps, this.part, this.stoppedReason());
      return { read: false, failure: null };
    }
    if (this.budget <= 0) {
      addGap(this.gaps, this.part, "backfill_pending");
      return { read: false, failure: null };
    }
    if (this.expired()) {
      addGap(this.gaps, this.part, "pass_deadline");
      return { read: false, failure: null };
    }
    this.budget -= 1;
    try {
      return { read: true, value: await call() };
    } catch (error) {
      const code = isAppError(error) ? error.code : "internal";
      if (stopsDetails(code)) {
        this.stopped = code;
        addGap(this.gaps, this.part, this.stoppedReason());
        return { read: false, failure: null, stopper: code };
      }
      addGap(this.gaps, this.part, stuck ? "details_stuck" : "details_failed");
      return { read: false, failure: code };
    }
  }

  /** An item skipped because its details failed within the last day: still a gap. */
  failedRecently(stuck = false): void {
    addGap(this.gaps, this.part, stuck ? "details_stuck" : "details_failed");
  }
}
