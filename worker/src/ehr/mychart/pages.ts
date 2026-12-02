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
 - `changed`: read before, for a list entry that has since changed. Only a
   plan that tells this apart from `open` returns it (the test results'); it
   is opened after every `open` one.
 - `retry`: to be opened, but its last try failed (or the portal stopped the
   pass on it). Tried after every `open` and `changed` one, so one that always
   fails cannot use up a pass's pace, or stop its details, ahead of the rest.
 - `recheck_recent` / `recheck_rotation`: read for this very list entry, but
   long enough ago that it is read again, because what the details hold can
   change without the list entry changing (a test result's scans). Opened after
   everything else, oldest check first, and quietly: one the pace or the time
   leaves out is no gap, since what is stored for it is still its last read.
*/
export type DetailState =
  | "known"
  | "failed_recently"
  | "open"
  | "changed"
  | "retry"
  | "recheck_recent"
  | "recheck_rotation";

/** True for a state whose details are read again although stored for this list entry. */
export function isRecheck(state: DetailState): boolean {
  return state === "recheck_recent" || state === "recheck_rotation";
}

/**
Which items' details are already stored, so a pass opens only what is new or
changed. `listDigest` is a digest of the item's list entry: when it moves, the
details are read again.
*/
export interface DetailPlan {
  /** `date` is the item's own date (ISO), where the list gives one. */
  state(identity: string, listDigest: string, date?: string): Promise<DetailState>;
  /** When this item's details were last read (unix seconds), if ever: orders the re-checks. */
  checkedAt?: (identity: string) => Promise<number | null>;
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

/** Where each state's rows go in the order details are opened. */
const DETAIL_TIER: Readonly<Record<DetailState, number>> = {
  known: 0,
  failed_recently: 0,
  open: 0,
  changed: 1,
  retry: 2,
  recheck_recent: 3,
  recheck_rotation: 4,
};

/**
The order to open details in: the rows never read (and those with nothing to
open) in list order, then the `changed` ones, then the `retry` ones, both in
list order, then the `recheck_recent` and last the `recheck_rotation` ones,
each oldest check first (`checkedAt`, by row; list order breaks a tie).
*/
export function detailOrder(
  states: readonly DetailState[],
  checkedAt: readonly (number | null)[] = [],
): number[] {
  const tier = (index: number): number => DETAIL_TIER[states[index] ?? "known"];
  const checked = (index: number): number =>
    isRecheck(states[index] ?? "known") ? (checkedAt.at(index) ?? 0) : 0;
  const indices = states.map((_, index) => index);
  // eslint-disable-next-line unicorn/no-array-sort -- Array#toSorted is ES2023 and the Worker compiles against the ES2022 lib; this sorts a fresh copy.
  return indices.sort((a, b) => tier(a) - tier(b) || checked(a) - checked(b) || a - b);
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
What storage remembers of one twin: its ordinal, and a keyed digest of the
row id it was last seen with (the portal's own id for the row: a document's
`dcsID|docID`, a letter's id, a result's key, an order's id), or null.
*/
export interface StoredTwin {
  ordinal: number;
  ref: string | null;
  /**
  False for a twin the last complete read already missed (missing, or waiting
  for a second read to agree): only its own row id may claim it back.
  */
  active: boolean;
}

/**
Storage's side of numbering twins (`identitiesOf`): the stored twins of one
group, and the digest a row id is stored as. `NO_TWINS` knows nothing, which
is a first read.
*/
export interface TwinBook {
  stored(base: string): Promise<readonly StoredTwin[]>;
  refOf(base: string, rowId: string): Promise<string>;
}

export const NO_TWINS: TwinBook = {
  stored: () => Promise.resolve([]),
  refOf: (_base, rowId) => Promise.resolve(rowId),
};

/** One current row of a twin group, as `pairTwins` takes it. */
interface CurrentTwin {
  /** Its place in the portal's list: lower is listed first (newest first). */
  position: number;
  ref: string | null;
}

/**
The ordinal of each current row of one twin group (rows that share every
identity field), in `current` order. Ordinals are persistent assignments,
never recomputed from anything that can change:

 1. A current row whose row id matches a stored twin's keeps that ordinal --
    an absent twin's too, which is how it comes back.
 2. The rest are paired to the ACTIVE stored twins left over, oldest first on
    both sides: the portal lists newest first, so the current rows are walked
    from the end of the list, the stored ones by ascending ordinal (they were
    numbered oldest first). A twin already missed is never handed to another
    row by position.
 3. Any row still unpaired is new and takes the next ordinal above every
    stored one, oldest first: never an ordinal that is in use, or one that
    would shift an existing twin.

A stored twin left unpaired is simply absent from this read.
*/
export function pairTwins(
  current: readonly CurrentTwin[],
  stored: readonly StoredTwin[],
): number[] {
  const out = new Map<number, number>();
  const free = new Set(stored.map((twin) => twin.ordinal));
  const byRef = new Map<string, number>();
  for (const twin of stored) {
    if (twin.ref !== null && !byRef.has(twin.ref)) byRef.set(twin.ref, twin.ordinal);
  }
  for (const [index, row] of current.entries()) {
    const ordinal = row.ref === null ? undefined : byRef.get(row.ref);
    if (ordinal === undefined || !free.has(ordinal)) continue;
    out.set(index, ordinal);
    free.delete(ordinal);
  }
  // Oldest first on both sides: the portal lists newest first; stored
  // ordinals were given oldest first. Both arrays are this call's own.
  const unpaired = current
    .map((row, index) => ({ position: row.position, index }))
    .filter(({ index }) => !out.has(index));
  unpaired.sort((a, b) => b.position - a.position);
  const leftover = stored
    .filter((twin) => twin.active && free.has(twin.ordinal))
    .map((twin) => twin.ordinal);
  leftover.sort((a, b) => a - b);
  let next = Math.max(0, ...stored.map((twin) => twin.ordinal));
  for (const { index } of unpaired) {
    const ordinal = leftover.shift();
    if (ordinal === undefined) {
      next += 1;
      out.set(index, next);
    } else {
      out.set(index, ordinal);
    }
  }
  return current.map((_, index) => out.get(index) ?? 0);
}

/**
A content identity for each of several items: `<prefix>:<digest of the fields
that never change for one item>#<ordinal>`. Items that share every such field
are twins, told apart by an ordinal that storage remembers (`pairTwins`):
never by a read flag, a date or any other content that can change, so reading
one of two twins, a new twin arriving or an old one leaving never moves
another twin's identity. `rowIds[i]` is the portal's own id for the row, or
"" when it has none.
*/
export async function identitiesOf(
  prefix: string,
  parts: readonly (readonly string[])[],
  rowIds: readonly string[] = [],
  book: TwinBook = NO_TWINS,
): Promise<string[]> {
  const bases = await Promise.all(
    parts.map(async (fields) => `${prefix}:${await sha256Hex(fields.join("\u{0}"))}`),
  );
  const groups = new Map<string, number[]>();
  for (const [index, base] of bases.entries()) {
    const members = groups.get(base) ?? [];
    members.push(index);
    groups.set(base, members);
  }
  const out: string[] = bases.map(() => "");
  for (const [base, members] of groups) {
    const current = await Promise.all(
      members.map(async (index) => {
        const rowId = rowIds.at(index) ?? "";
        return { position: index, ref: rowId === "" ? null : await book.refOf(base, rowId) };
      }),
    );
    const ordinals = pairTwins(current, await book.stored(base));
    for (const [slot, index] of members.entries()) {
      out[index] = `${base}#${String(ordinals.at(slot) ?? 0)}`;
    }
  }
  return out;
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

  /** What one details call's failure means for the pace, the item and the gaps. */
  private failed<T>(code: string, stuck: boolean): DetailOutcome<T> {
    if (!stopsDetails(code)) {
      addGap(this.gaps, this.part, stuck ? "details_stuck" : "details_failed");
      return { read: false, failure: code };
    }
    this.stopped = code;
    // The item keeps its own standing gap if it has one; the rest wait.
    addGap(this.gaps, this.part, stuck ? "details_stuck" : this.stoppedReason());
    // Only the portal failing on this item (a 5xx, a timeout) is a strike
    // against it: a refusal or a dead session says nothing about the item.
    return code === "portal_unreachable"
      ? { read: false, failure: null, stopper: code }
      : { read: false, failure: null };
  }

  /**
  Make one details call, or say why not. `failure` is the call's own error
  code, for storage to hold the item back a day; null when the call was not
  made (the pace or the time was spent, or the details had stopped) or when it
  is what stopped them -- that call's code is `stopper` instead.
  */
  async read<T>(call: () => Promise<T>, stuck = false, recheck = false): Promise<DetailOutcome<T>> {
    // A re-check left out keeps its last read, which is no gap: it is never
    // counted (`backfill_pending` counts only details not read for their
    // current list entry), so the rotation is never a standing backlog.
    const skip = (reason: PageGapReason): DetailOutcome<T> => {
      if (!recheck) addGap(this.gaps, this.part, reason);
      return { read: false, failure: null };
    };
    if (this.stopped !== null) return skip(this.stoppedReason());
    if (this.budget <= 0) return skip("backfill_pending");
    if (this.expired()) return skip("pass_deadline");
    this.budget -= 1;
    try {
      return { read: true, value: await call() };
    } catch (error) {
      return this.failed(isAppError(error) ? error.code : "internal", stuck);
    }
  }

  /** An item skipped because its details failed within the last day: still a gap. */
  failedRecently(stuck = false): void {
    addGap(this.gaps, this.part, stuck ? "details_stuck" : "details_failed");
  }
}
