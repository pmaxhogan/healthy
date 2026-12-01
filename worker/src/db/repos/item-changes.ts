/**
The change registry: when each item of the record was first seen, how it has
changed since, and the append-only log `get_changes` answers from.

Three tables (migration 0023), none of them holding anything clinical:

  - `item_registry`: one row per item ever seen, keyed by the SOURCE table's own
    stored key (a keyed blind), with its last status code, its change digest,
    and its first-seen and last-changed times.
  - `item_changes`: one row per change detected, with `seq` (the cursor) and
    `at` (the server's detection time -- never a clinical date).
  - `item_tracking`: per (health system, type), when tracking began.

### Written with the source, never apart from it

Nothing here commits on its own. A source repo (`fhir-cache.ts` `upsertMany`,
`portal-messages.ts` and `portal-visits.ts` `record`) reads the registry in the
SAME read batch as its own known-rows query ({@link makeItemChangesRepo}
`stateStatements`), decides with `decideChanges`, and puts the registry
and log statements for an item in the same `db.batch` -- the same group of
statements -- as that item's own upsert (`packGroups` never splits a
group). So an item and the record of its change commit together, and a
replayed pass finds the registry already moved and emits nothing twice.

The registry is never purged with the cache: a resource the cache dropped
after an eight-day outage, or after a disconnect, is still registered, so its
return is not "new". Only deleting the health system removes it.

### Baseline

A (health system, type) with no `item_tracking` row is in baseline mode. Its
next successful pass registers what it sees with `first_seen_at` NULL and
emits nothing; the tracking row is then written by whatever knows that a
WHOLE pass succeeded -- `fhirSyncState.record(ok)` for a FHIR type (the hourly
calendar sync's partial Encounter window must never end a baseline), the
record call itself for a portal type, whose one call is one whole read (a
list page's only when it saw its whole list with no gap but a standing one:
`pageReadMayEndBaseline`). A
registry status or digest that is NULL (seeded by the migration) is filled
silently, as is a digest taken under an older {@link CHANGE_DIGEST_REVISION}.

### Kinds

One event per item per pass, by this precedence:

  1. `new` (`new_thread` / `new_message` for a grouped type: a new key in a
     known group is a new message, the first new key of an unknown group a new
     thread, and the rest of that thread's messages are registered silently);
  2. `reappeared`: the source had it flagged missing and it is listed again;
  3. `status_changed` (or, for an `unread` type, `now_unread` when a read item
     is unread again; unread -> read is recorded silently);
  4. `updated`: the digest moved under the same revision.

`no_longer_listed` comes from the source's own missing rule, passed in as a
removal.

### Adding a type

1. One line in `ITEM_TYPES` (`worker/src/db/item-vocabulary.ts`).
2. In the type's own repo `record`: `makeItemChangesRepo(ctx)`; put
   `stateStatements(hs, [type])` in the same read batch as its known-rows
   query, and `parseState` the two results.
3. One `Observation` per item (`worker/src/db/change-decisions.ts`): the stored
   key, `statusCode(...)` of a fixed-vocabulary status, `digest(...)` of a
   stable JSON of the parsed item, `reappeared` when the row was missing; and
   one `Removal` per row the read newly marks missing.
4. `decideChanges`, then `statementsFor` beside each item's own upsert in one
   group, `packGroups`, and `trackingStatement` LAST when
   `!state.tracked.has(type)` -- one `record` call must be one whole read.
5. LEFT JOIN `item_registry` in its read path for the stamps
   (`portal-visits.ts` `STAMPED_SELECT`), and a resolver plus a resource-type
   mapping in `worker/src/mcp/changes.ts` so `get_changes` can find the item
   through its own tool's policy.

`fhir-cache.ts`, `portal-messages.ts` and `portal-visits.ts` are the worked
examples; `portal-page-items.ts` `planItems` is the same for three tables at
once (referrals, upcoming orders, documents), with its digests and baseline
rule in `worker/src/db/portal-page-changes.ts`. A change to what a digest is taken over -- a normalizer's output, or
a portal parser's (a visit's digest is the parsed `PortalVisit` itself) --
needs `CHANGE_DIGEST_REVISION` raised.
*/

import { blinderFor } from "../blind.ts";
import { packGroups as packGroupsOf, parseState } from "../change-decisions.ts";
import { BATCH_CHUNK, all, batch } from "../client.ts";
import { CHANGE_DIGEST_REVISION } from "../item-vocabulary.ts";

import type { Decision, RegistryState } from "../change-decisions.ts";
import type { Ctx } from "../client.ts";
import type { ItemChangeRow, ItemTrackingRow } from "../rows.ts";

export { statusCode } from "../../fhir/change-facts.ts";

export { PORTAL_MESSAGE_TYPE, PORTAL_VISIT_TYPE, isTrackedType } from "../item-vocabulary.ts";
export { changeCounts, decideChanges, entryKey, isCurrentDigest } from "../change-decisions.ts";
export type { Decision, Observation, RegistryState } from "../change-decisions.ts";

/** {@link packGroupsOf} at the batch size every repo uses. */
export function packGroups(
  groups: readonly (readonly D1PreparedStatement[])[],
): D1PreparedStatement[][] {
  return packGroupsOf(groups, BATCH_CHUNK);
}

/** One log row, as `get_changes` reads it. */
export interface ItemChange {
  seq: number;
  at: number;
  healthSystemId: string;
  itemType: string;
  itemKey: string;
  kind: string;
  status: string | null;
  previousStatus: string | null;
}

/** When tracking began for one (health system, type). */
export interface ItemTracking {
  healthSystemId: string;
  itemType: string;
  trackingSince: number;
}

export interface ChangeLogQuery {
  /** Exclusive: rows after this seq. Takes precedence over `sinceAt`. */
  afterSeq?: number | undefined;
  /** Inclusive: rows detected at or after this unix second. */
  sinceAt?: number | undefined;
}

export interface ChangeLog {
  rows: ItemChange[];
  /** The highest seq in the whole log when it was read (0 when empty): read in the same snapshot. */
  maxSeq: number;
}

function changeOfRow(row: ItemChangeRow): ItemChange {
  return {
    seq: row.seq,
    at: row.at,
    healthSystemId: row.health_system_id,
    itemType: row.item_type,
    itemKey: row.item_key,
    kind: row.kind,
    status: row.status,
    previousStatus: row.previous_status,
  };
}

/**
The source table a listing change (`no_longer_listed`, `reappeared`) is
guarded on: the row must still be in the state this pass read it in.
*/
export type ListingGuard =
  | { table: "portal_messages"; keyColumn: "message_key" }
  | { table: "portal_visits"; keyColumn: "csn" }
  | { table: "portal_referrals"; keyColumn: "referral_key" }
  | { table: "portal_orders"; keyColumn: "order_key" }
  | { table: "portal_documents"; keyColumn: "document_key" };

interface Guard {
  clause: string;
  binds: unknown[];
}

const REGISTRY_ROW = `SELECT 1 FROM item_registry
  WHERE health_system_id = ? AND item_type = ? AND item_key = ?`;

/** The condition this pass's view of the item must still hold for it to write anything. */
function guardFor(
  decision: Decision,
  key: readonly [string, string, string],
  listing: ListingGuard | undefined,
): Guard {
  const base: Guard =
    decision.prior === null
      ? { clause: `NOT EXISTS (${REGISTRY_ROW})`, binds: [...key] }
      : {
          clause: `EXISTS (${REGISTRY_ROW} AND status IS ? AND change_digest IS ?)`,
          binds: [...key, decision.prior.status, decision.prior.digest],
        };
  const kind = decision.event?.kind;
  if (listing === undefined || (kind !== "reappeared" && kind !== "no_longer_listed")) {
    return base;
  }
  // The table and column come from a closed union, never from input.
  const listed = `EXISTS (SELECT 1 FROM ${listing.table}
    WHERE health_system_id = ? AND ${listing.keyColumn} = ? AND state = ?)`;
  const want = kind === "reappeared" ? "missing" : "active";
  // A removal may have no registry row (an item registered before the
  // registry knew it); the listing state alone decides it.
  return kind === "no_longer_listed"
    ? { clause: listed, binds: [key[0], key[2], want] }
    : { clause: `${base.clause} AND ${listed}`, binds: [...base.binds, key[0], key[2], want] };
}

export function makeItemChangesRepo(ctx: Ctx) {
  const blinder = blinderFor(ctx.env);

  /**
  The two reads one pass needs, for the caller's own read batch (one round
  trip with its known-rows query): the registry rows of these types, and
  which of them are tracked.
  */
  const stateStatements = (
    healthSystemId: string,
    types: readonly string[],
  ): D1PreparedStatement[] => {
    const marks = types.map(() => "?").join(", ");
    return [
      ctx.db
        .prepare(
          `SELECT item_type, item_key, group_key, status, change_digest FROM item_registry
            WHERE health_system_id = ? AND item_type IN (${marks})`,
        )
        .bind(healthSystemId, ...types),
      ctx.db
        .prepare(
          `SELECT item_type FROM item_tracking WHERE health_system_id = ? AND item_type IN (${marks})`,
        )
        .bind(healthSystemId, ...types),
    ];
  };

  /** The registry side of one decision, under the same guard as its log row. */
  const registryWrites = (
    decision: Decision,
    key: readonly [string, string, string],
    now: number,
    guard: Guard,
  ): D1PreparedStatement[] => {
    const { write } = decision;
    if (write === null) return [];
    const changedAt = decision.event === null ? null : now;
    if (write.mode === "touch") {
      return [
        ctx.db
          .prepare(
            `INSERT OR IGNORE INTO item_registry
               (health_system_id, item_type, item_key, group_key, status, change_digest,
                first_seen_at, last_changed_at)
             VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
          )
          .bind(...key, write.group),
        ctx.db
          .prepare(
            `UPDATE item_registry SET last_changed_at = ?
              WHERE health_system_id = ? AND item_type = ? AND item_key = ? AND ${guard.clause}`,
          )
          .bind(changedAt, ...key, ...guard.binds),
      ];
    }
    if (decision.prior === null) {
      return [
        ctx.db
          .prepare(
            `INSERT INTO item_registry
               (health_system_id, item_type, item_key, group_key, status, change_digest,
                first_seen_at, last_changed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (health_system_id, item_type, item_key) DO NOTHING`,
          )
          .bind(
            ...key,
            write.group,
            write.status,
            write.digest,
            write.firstSeen ? now : null,
            changedAt,
          ),
      ];
    }
    return [
      ctx.db
        .prepare(
          `UPDATE item_registry
              SET group_key = ?, status = ?, change_digest = ?,
                  last_changed_at = COALESCE(?, last_changed_at)
            WHERE health_system_id = ? AND item_type = ? AND item_key = ?
              AND ${guard.clause}`,
        )
        // The same guard as the log row's (for `reappeared`, the source row
        // still missing too), so a pass that logs nothing writes nothing.
        .bind(write.group, write.status, write.digest, changedAt, ...key, ...guard.binds),
    ];
  };

  return {
    stateStatements,
    parseState,

    /** Read the state on its own: one round trip. */
    async readState(healthSystemId: string, types: readonly string[]): Promise<RegistryState> {
      const [registry = [], tracking = []] = await batch<unknown>(
        ctx.db,
        stateStatements(healthSystemId, types),
      );
      return parseState(registry, tracking);
    },

    /** The stored digest of a digest input: keyed, prefixed with the revision. */
    async digest(input: string): Promise<string> {
      const value = await blinder.digest("item_registry.change_digest", input);
      return `${String(CHANGE_DIGEST_REVISION)}:${value}`;
    },

    /**
    The log and registry statements one decision needs. Put them in the same
    group as the item's own write, BEFORE it: every one of them is guarded on
    the state this pass read (no registry row yet; the registry still holding
    the status and digest it read; the source row still listed or still
    missing), so of two overlapping passes that read the same state, only the
    first to commit logs or writes anything. The guard sees only what a pass
    read FROM THE REGISTRY: a pass that fetched upstream early but read the
    registry after another pass committed can still log a backwards change
    (which the next pass then logs forward again). `listing` names the source
    table a `no_longer_listed` / `reappeared` is guarded on.
    */
    statementsFor(
      healthSystemId: string,
      decision: Decision,
      now: number,
      listing?: ListingGuard,
    ): D1PreparedStatement[] {
      const key = [healthSystemId, decision.type, decision.key] as const;
      const guard = guardFor(decision, key, listing);
      const out: D1PreparedStatement[] = [];
      if (decision.event !== null) {
        out.push(
          ctx.db
            .prepare(
              `INSERT INTO item_changes
                 (at, health_system_id, item_type, item_key, kind, status, previous_status)
               SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard.clause}`,
            )
            .bind(
              now,
              ...key,
              decision.event.kind,
              decision.event.status,
              decision.event.previousStatus,
              ...guard.binds,
            ),
        );
      }
      out.push(...registryWrites(decision, key, now, guard));
      return out;
    },

    /**
    Begin tracking one (health system, type): its baseline is over. Idempotent.
    Put it LAST in the batch of the pass that proved the baseline complete.
    */
    trackingStatement(healthSystemId: string, type: string, now: number): D1PreparedStatement {
      return ctx.db
        .prepare(
          `INSERT OR IGNORE INTO item_tracking (health_system_id, item_type, tracking_since)
           VALUES (?, ?, ?)`,
        )
        .bind(healthSystemId, type, now);
    },

    /**
    The log after a cursor (or since a time), oldest first, with the log's
    highest seq read in the same batch -- one snapshot, so a cursor built from
    it never skips a row that committed between two reads.
    */
    async log(query: ChangeLogQuery): Promise<ChangeLog> {
      const rows =
        query.afterSeq === undefined
          ? ctx.db
              .prepare("SELECT * FROM item_changes WHERE at >= ? ORDER BY seq")
              .bind(query.sinceAt ?? 0)
          : ctx.db
              .prepare("SELECT * FROM item_changes WHERE seq > ? ORDER BY seq")
              .bind(query.afterSeq);
      const [found = [], top = []] = await batch<unknown>(ctx.db, [
        rows,
        ctx.db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM item_changes"),
      ]);
      const [maxRow] = top as { max_seq: number }[];
      return {
        rows: (found as ItemChangeRow[]).map((row) => changeOfRow(row)),
        maxSeq: maxRow?.max_seq ?? 0,
      };
    },

    /** Every tracking row. */
    async tracking(): Promise<ItemTracking[]> {
      const rows = await all<ItemTrackingRow>(
        ctx.db.prepare("SELECT * FROM item_tracking ORDER BY health_system_id, item_type"),
      );
      return rows.map((row) => ({
        healthSystemId: row.health_system_id,
        itemType: row.item_type,
        trackingSince: row.tracking_since,
      }));
    },
  };
}
