/**
The change registry's decisions, as pure functions: given what the registry
already says and what one pass saw, which rows to write and which changes to
log. No D1 and no bindings, so the rules are unit-tested in plain Node;
`worker/src/db/repos/item-changes.ts` turns the decisions into statements and
explains the registry as a whole.
*/

import { CHANGE_DIGEST_REVISION, ITEM_TYPES } from "./item-vocabulary.ts";

import type { ChangeKind, ItemTypeSpec } from "./item-vocabulary.ts";
import type { ItemRegistryRow, ItemTrackingRow } from "./rows.ts";

/** What the registry already says about one item. */
interface RegistryEntry {
  group: string | null;
  status: string | null;
  digest: string | null;
}

/** The registry for one health system and the types one pass covers. */
export interface RegistryState {
  /** By {@link entryKey}. */
  entries: Map<string, RegistryEntry>;
  /** Every known group, as `type\0group`. */
  groups: Set<string>;
  /** Types with a tracking row: everything else is in baseline mode. */
  tracked: Set<string>;
}

/** One item as a pass saw it. */
export interface Observation {
  type: string;
  /** The source table's stored key. */
  key: string;
  group?: string | null | undefined;
  /** Through {@link statusCode}: a short code, or null. */
  status: string | null;
  /** From `digest()`, or null for a type that has none (a message is its content). */
  digest: string | null;
  /** The source had it flagged missing before this pass. */
  reappeared?: boolean | undefined;
  /** Sorts a new group's members: the lowest is the one `new_thread` names. */
  order?: string | undefined;
}

/** An item the source just flagged missing. */
export interface Removal {
  type: string;
  key: string;
  group?: string | null | undefined;
}

interface ChangeEvent {
  kind: ChangeKind;
  status: string | null;
  previousStatus: string | null;
}

/** What one item needs written. */
export interface Decision {
  type: string;
  key: string;
  /**
  The registry row to write: `upsert` sets group, status and digest (and
  `first_seen_at` on insert only); `touch` only moves `last_changed_at` (a
  removal). Null when the row is already right.
  */
  write:
    | {
        mode: "upsert";
        group: string | null;
        status: string | null;
        digest: string | null;
        /** Only used when the row is new. Null: baseline. */
        firstSeen: boolean;
      }
    | { mode: "touch"; group: string | null }
    | null;
  event: ChangeEvent | null;
  /**
  What the registry held for this item when the pass read it; null when it had
  no row. The statements are guarded on it, so of two passes that read the same
  state and then both commit, only the first writes and logs anything.
  */
  prior: { status: string | null; digest: string | null } | null;
}

export function entryKey(type: string, key: string): string {
  return `${type}\u{0}${key}`;
}

function groupKey(type: string, group: string): string {
  return `${type}\u{0}${group}`;
}

function revisionOf(digest: string): string {
  const colon = digest.indexOf(":");
  return colon === -1 ? "" : digest.slice(0, colon);
}

/** True when the stored digest was taken under the current revision. */
export function isCurrentDigest(digest: string | null): boolean {
  return digest !== null && revisionOf(digest) === String(CHANGE_DIGEST_REVISION);
}

function statusEvent(
  spec: ItemTypeSpec,
  prior: string | null,
  next: string | null,
): ChangeEvent | null {
  // A status nobody stored yet (seeded, or a type that only now has one) is
  // filled silently: no "change" from nothing.
  if (prior === null || next === null || prior === next) return null;
  if (spec.status === "unread") {
    return prior === "read" && next === "unread"
      ? { kind: "now_unread", status: next, previousStatus: prior }
      : null;
  }
  return { kind: "status_changed", status: next, previousStatus: prior };
}

function changeOf(
  spec: ItemTypeSpec,
  prior: RegistryEntry,
  observed: Observation,
): ChangeEvent | null {
  if (observed.reappeared === true) {
    return { kind: "reappeared", status: observed.status, previousStatus: prior.status };
  }
  const status = statusEvent(spec, prior.status, observed.status);
  if (status !== null) return status;
  return observed.digest !== null &&
    prior.digest !== null &&
    isCurrentDigest(prior.digest) &&
    isCurrentDigest(observed.digest) &&
    prior.digest !== observed.digest
    ? { kind: "updated", status: observed.status, previousStatus: prior.status }
    : null;
}

/** The new keys of grouped types, by group: which one each new group's event names. */
function newGroupLeaders(
  state: RegistryState,
  observations: readonly Observation[],
): Map<string, Observation> {
  const leaders = new Map<string, Observation>();
  for (const observed of observations) {
    const spec = ITEM_TYPES.get(observed.type);
    if (
      spec?.arrival !== "group" ||
      observed.group == null ||
      state.entries.has(entryKey(observed.type, observed.key))
    )
      continue;
    const group = groupKey(observed.type, observed.group);
    if (state.groups.has(group)) continue;
    const current = leaders.get(group);
    if (current === undefined || (observed.order ?? "") < (current.order ?? "")) {
      leaders.set(group, observed);
    }
  }
  return leaders;
}

function arrivalEvent(
  spec: ItemTypeSpec,
  state: RegistryState,
  observed: Observation,
  leaders: ReadonlyMap<string, Observation>,
): ChangeEvent | null {
  const status = { status: observed.status, previousStatus: null };
  if (spec.arrival === "item" || observed.group == null) return { kind: "new", ...status };
  const group = groupKey(observed.type, observed.group);
  if (state.groups.has(group)) return { kind: "new_message", ...status };
  return leaders.get(group) === observed ? { kind: "new_thread", ...status } : null;
}

/**
Decide what one pass changes. Pure: the caller turns each decision into
statements ({@link makeItemChangesRepo} `statementsFor`) beside its own.

An observation of an untracked type is ignored. A key observed twice keeps the
last sighting, as the source tables do.
*/
export function decideChanges(
  state: RegistryState,
  observations: readonly Observation[],
  removals: readonly Removal[] = [],
): Decision[] {
  const byKey = new Map<string, Observation>();
  for (const observed of observations) {
    if (ITEM_TYPES.has(observed.type)) byKey.set(entryKey(observed.type, observed.key), observed);
  }
  // eslint-disable-next-line unicorn/prefer-iterator-to-array -- Iterator#toArray() needs a lib newer than the ES2022 one this Worker compiles against (see `mergeCoverage` in `worker/src/mcp/coverage.ts`).
  const unique = [...byKey.values()];
  const leaders = newGroupLeaders(state, unique);
  const out: Decision[] = [];
  for (const observed of unique) {
    const decision = decideObserved(state, observed, leaders);
    if (decision !== null) out.push(decision);
  }
  for (const removal of removals) {
    const decision = decideRemoval(state, removal);
    if (decision !== null) out.push(decision);
  }
  return out;
}

/** One observed item: what to write and what to log, or null when the registry is already right. */
function decideObserved(
  state: RegistryState,
  observed: Observation,
  leaders: ReadonlyMap<string, Observation>,
): Decision | null {
  const spec = ITEM_TYPES.get(observed.type);
  if (spec === undefined) return null;
  const baseline = !state.tracked.has(observed.type);
  const group = observed.group ?? null;
  const prior = state.entries.get(entryKey(observed.type, observed.key));
  if (prior === undefined) {
    return {
      type: observed.type,
      key: observed.key,
      write: {
        mode: "upsert",
        group,
        status: observed.status,
        digest: observed.digest,
        firstSeen: !baseline,
      },
      event: baseline ? null : arrivalEvent(spec, state, observed, leaders),
      prior: null,
    };
  }
  const event = baseline ? null : changeOf(spec, prior, observed);
  const moved =
    prior.group !== group ||
    prior.status !== observed.status ||
    (observed.digest !== null && prior.digest !== observed.digest);
  if (event === null && !moved) return null;
  return {
    type: observed.type,
    key: observed.key,
    write: {
      mode: "upsert",
      group,
      status: observed.status,
      // A type with no digest keeps whatever is stored (nothing, in practice).
      digest: observed.digest ?? prior.digest,
      firstSeen: false,
    },
    event,
    prior: { status: prior.status, digest: prior.digest },
  };
}

/** One item the source just flagged missing. Nothing in baseline: nothing is reported then. */
function decideRemoval(state: RegistryState, removal: Removal): Decision | null {
  if (!ITEM_TYPES.has(removal.type) || !state.tracked.has(removal.type)) return null;
  const prior = state.entries.get(entryKey(removal.type, removal.key));
  return {
    type: removal.type,
    key: removal.key,
    write: { mode: "touch", group: removal.group ?? prior?.group ?? null },
    event: { kind: "no_longer_listed", status: prior?.status ?? null, previousStatus: null },
    prior: prior === undefined ? null : { status: prior.status, digest: prior.digest },
  };
}

/** How many events of each kind, and how many items were registered: for a log line. */
export function changeCounts(decisions: readonly Decision[]): {
  changes: number;
  registered: number;
} {
  let changes = 0;
  let registered = 0;
  for (const decision of decisions) {
    if (decision.event !== null) changes += 1;
    if (decision.write !== null) registered += 1;
  }
  return { changes, registered };
}

/**
Pack groups of statements into batches of at most `size`, never splitting a
group: an item's own upsert and its registry and log rows commit together.
*/
export function packGroups<T>(groups: readonly (readonly T[])[], size: number): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  for (const group of groups) {
    if (group.length === 0) continue;
    if (current.length > 0 && current.length + group.length > size) {
      out.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) out.push(current);
  return out;
}

type RegistryRead = Pick<
  ItemRegistryRow,
  "item_type" | "item_key" | "group_key" | "status" | "change_digest"
>;

/** The two results of `stateStatements`, in order, as a state. */
export function parseState(
  registry: readonly unknown[],
  tracking: readonly unknown[],
): RegistryState {
  const state: RegistryState = { entries: new Map(), groups: new Set(), tracked: new Set() };
  for (const row of registry as readonly RegistryRead[]) {
    state.entries.set(entryKey(row.item_type, row.item_key), {
      group: row.group_key,
      status: row.status,
      digest: row.change_digest,
    });
    if (row.group_key !== null) state.groups.add(groupKey(row.item_type, row.group_key));
  }
  for (const row of tracking as readonly Pick<ItemTrackingRow, "item_type">[]) {
    state.tracked.add(row.item_type);
  }
  return state;
}

/**
Gap reasons that are a standing limitation of a portal rather than a failed
read: the same set `worker/src/mcp/message-gaps.ts` calls `expected` (a unit
test holds the two together).
*/
const STANDING_MESSAGE_GAP_REASONS: ReadonlySet<string> = new Set(["external_org_unsummarised"]);

/**
Whether a Message Center read may end its baseline: one that is complete, or
whose only gaps are standing ones. A read that failed to parse a conversation,
or came up short, would make everything it missed look new on the next read.
*/
export function readMayEndBaseline(read: {
  complete: boolean;
  gaps?: readonly { reason: string }[] | undefined;
}): boolean {
  return (
    read.complete ||
    (read.gaps !== undefined &&
      read.gaps.length > 0 &&
      read.gaps.every((gap) => STANDING_MESSAGE_GAP_REASONS.has(gap.reason)))
  );
}
