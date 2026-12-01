/**
The write path the three portal-page tables share (`portal_referrals`,
`portal_orders`, `portal_documents`, migration 0025): one read's items in,
the statements that store them out.

It is `portal-messages.ts`'s `record()`, generalised, with two differences that
matter:

 - It PLANS rather than writes. `planItems` returns one statement group per
   item and a report; the caller runs them with whatever else belongs to the
   same read -- the page's sync row, then the change registry's tracking row
   last -- in as few batches as fit, never splitting a group. The registry's
   log and registry rows for an item lead that item's own group, guarded on
   the state this pass read (`item-changes.ts` `statementsFor`). Each statement
   is idempotent, and the sync row goes last, so a read cut short is simply
   written again by the next pass, and its sync row never claims a read that
   did not land.
 - The content hash covers a caller-chosen projection, not the whole payload:
   the portal's fetch handles are per-session tokens, and hashing them would
   make every row look changed after every sign-in. A table that keeps them
   (`PageItemSpec.handles`) stores them sealed apart, with a keyed digest, and
   replaces them in one small UPDATE whenever a read names different ones.

### Never deleted, only flagged

An item is part of the record: rows are kept until the health system is
deleted. A complete read marks an active first-party row it did not return as
`missing`; an incomplete read never marks anything; a copy another organisation
linked to the chart showed (`first_party = 0`) is never marked, because such an
organisation can drop out of a list for a while with no error anywhere (the
messages precedent). A missing row that is read again becomes active. Where a
"complete" read can still be short without any error (`PageItemSpec.confirmAbsence`),
the first complete read that misses a row only counts it (`absent_reads`); the
second in a row flags it, and any read that returns it clears the count.
*/

import { blinderFor } from "../blind.ts";
import { all } from "../client.ts";
import { aadFor, open, seal } from "../crypto.ts";
import { canonicalJson } from "../portal-page-changes.ts";

import { changeCounts, decideChanges, makeItemChangesRepo, statusCode } from "./item-changes.ts";

import type { StoredTwin } from "../../ehr/mychart/index.ts";
import type { Ctx } from "../client.ts";
import type { ItemRegistryRow } from "../rows.ts";
import type { ListingGuard, Observation, RegistryState } from "./item-changes.ts";

type PageItemTable = "portal_referrals" | "portal_orders" | "portal_documents";

/** Each table's key column, as the change registry's listing guard names it. */
const LISTING: Readonly<Record<PageItemTable, ListingGuard>> = {
  portal_referrals: { table: "portal_referrals", keyColumn: "referral_key" },
  portal_orders: { table: "portal_orders", keyColumn: "order_key" },
  portal_documents: { table: "portal_documents", keyColumn: "document_key" },
};

type Plain = string | number | null;

/** One item of a read, ready to store. */
export interface PageItemInput<P> {
  /** The item's identity: blinded into its key, never stored in the clear. */
  identity: string;
  payload: P;
  /** What the content hash covers: the payload without per-session handles. */
  hashed: unknown;
  firstParty: boolean;
  /** The table's own plaintext code columns, in `PageItemSpec.columns` order. */
  values: readonly Plain[];
  /** The fixed-vocabulary status the change registry records (through `statusCode`), or null. */
  status: string | null;
  /**
  What the item's change digest is taken over (`worker/src/db/portal-page-changes.ts`):
  never a per-session token, never the status. Never logged.
  */
  digestInput: string;
  /**
  The portal's fetch handles for this item, as this read named them: stored
  sealed beside the item, outside its content hash, and refreshed whenever a
  read names different ones (`PageItemSpec.handles`).
  */
  handle?: unknown;
  /**
  The portal's own id for the row, as this read named it, or absent: stored
  as a keyed digest (`row_ref`) so its twin numbering survives the next read.
  */
  rowId?: string | undefined;
}

export interface PageItemSpec {
  table: PageItemTable;
  /** The change registry's item type for this table's rows (`worker/src/db/item-vocabulary.ts`). */
  itemType: string;
  /** The table's own plaintext columns besides the shared ones. */
  columns: readonly string[];
  /** The table keeps fetch handles (`handle_digest`, `handle_enc`). */
  handles?: boolean;
  /**
  The table counts absent reads (`absent_reads`): a row this returns true for
  is flagged missing only by the second complete read in a row that did not
  return it. See `portal-pages.ts` on My Documents.
  */
  confirmAbsence?: (row: KnownItem) => boolean;
}

/** A stored row as the planner reads it: the shared columns, the table's own, the sealed payload. */
export interface KnownItem {
  key: string;
  contentHash: string;
  state: "active" | "missing";
  firstParty: boolean;
  /** Unix seconds the row last changed. */
  fetchedAt: number;
  /** The table's own columns, by name. */
  values: ReadonlyMap<string, Plain>;
  /** Complete reads in a row that did not return it (0 where the table does not count). */
  absentReads: number;
  /** The keyed digest of its stored handles, or null (none, or the table keeps none). */
  handleDigest: string | null;
  /** The keyed digest of the row id it was last seen with (`row_ref`), or null. */
  rowRef: string | null;
  payloadEnc: string;
}

/** One item as this read saw it, for the change registry and the tests. Never logged. */
interface PageItemObservation {
  key: string;
  status: string | null;
  /** True when the row was missing before this read. */
  reappeared: boolean;
  /** True when the row was written (new or changed), false when it was already current. */
  changed: boolean;
  /** What its change digest was taken over (`PageItemInput.digestInput`). Never logged. */
  content: string;
}

interface PageItemReport {
  written: number;
  unchanged: number;
  missing: number;
  /** Rows not returned that wait for a second complete read before being flagged. */
  pending: number;
  /** Their keys. */
  pendingKeys: string[];
  /** Unchanged rows whose fetch handles were refreshed. */
  handles: number;
  /** One per item this read returned. */
  observations: PageItemObservation[];
  /** The keys this read marked missing. */
  removals: string[];
  /** Change events this read logs (`item_changes`). */
  changes: number;
}

/**
One item's statements, kept together so a batch boundary never falls inside
them -- and so the change registry's rows for the item can join its group.
`key` is the row's key; "" for statements that belong to no one item.
*/
interface ItemGroup {
  key: string;
  statements: D1PreparedStatement[];
}

export interface PlannedItems {
  /**
  One group per item this read returned or flagged: the change registry's
  guarded statements first, then the item's own (empty when it is current
  and the registry agrees).
  */
  groups: ItemGroup[];
  /**
  The registry's tracking row, when this read ends its type's baseline: what
  the caller commits LAST, after the page's sync row. Empty otherwise.
  */
  tracking: D1PreparedStatement[];
  report: PageItemReport;
}

/** An identity's twin group and ordinal (`<base>#<n>`), or null for one without an ordinal. */
export function twinOf(identity: string): { base: string; ordinal: number } | null {
  const at = identity.lastIndexOf("#");
  const ordinal = at === -1 ? NaN : Number(identity.slice(at + 1));
  return Number.isSafeInteger(ordinal) && ordinal > 0
    ? { base: identity.slice(0, at), ordinal }
    : null;
}

/** A stored row with its registry stamps, as `list` reads them. */
export type StampedItem = KnownItem & {
  firstSeenAt: number | null;
  lastChangedAt: number | null;
};

/**
Which stored rows a read may mark missing when it did not return them. Called
only for active first-party rows; the read's own completeness is the caller's
to fold in.
*/
export type MayMarkMissing = (row: KnownItem) => boolean;

export function makePageItemStore(ctx: Ctx, spec: PageItemSpec) {
  const blinder = blinderFor(ctx.env);
  const changes = makeItemChangesRepo(ctx);
  const listing = LISTING[spec.table];
  const keyColumn = listing.keyColumn;
  const aad = (healthSystemId: string, key: string): string =>
    aadFor(spec.table, "payload_enc", `${healthSystemId}:${key}`);

  /** The keyed blind a twin group is stored as (`twin_group`). */
  const groupOf = (healthSystemId: string, base: string): Promise<string> =>
    blinder.digest(`${spec.table}.twin_group`, `${healthSystemId}\u{0}${base}`);

  /** The keyed digest a row id is stored as: the same for every row of the table. */
  const refOf = (healthSystemId: string, rowId: string): Promise<string> =>
    blinder.digest(`${spec.table}.row_ref`, `${healthSystemId}\u{0}${rowId}`);

  const rowRefOf = (
    healthSystemId: string,
    item: PageItemInput<unknown>,
  ): Promise<string | null> =>
    item.rowId === undefined || item.rowId === ""
      ? Promise.resolve(null)
      : refOf(healthSystemId, item.rowId);

  const keyOf = (healthSystemId: string, identity: string): Promise<string> =>
    blinder.id(`${spec.table}.key`, `${healthSystemId}\u{0}${identity}`);

  const hashOf = (healthSystemId: string, item: PageItemInput<unknown>): Promise<string> =>
    blinder.digest(
      `${spec.table}.content_hash`,
      `${healthSystemId}\u{0}${canonicalJson([item.hashed, item.values, item.firstParty])}`,
    );

  /**
  The stored rows of one health system, as a statement: what a caller puts in
  one batch with whatever else it reads first (the change registry's state).
  */
  /** The columns a planner or a reader needs, from the table aliased `t`. */
  const selected = (): string => {
    const own = [
      ...spec.columns,
      ...(spec.confirmAbsence === undefined ? [] : ["absent_reads"]),
      ...(spec.handles === true ? ["handle_digest"] : []),
    ];
    return [
      `t.${keyColumn} AS item_key`,
      "t.content_hash",
      "t.state",
      "t.first_party",
      "t.fetched_at",
      "t.row_ref",
      ...own.map((column) => `t.${column}`),
      "t.payload_enc",
    ].join(", ");
  };

  const knownStatement = (healthSystemId: string): D1PreparedStatement =>
    ctx.db
      .prepare(`SELECT ${selected()} FROM ${spec.table} t WHERE t.health_system_id = ?`)
      .bind(healthSystemId);

  /** `knownStatement`'s rows, by key. */
  const parseKnown = (rows: readonly Record<string, unknown>[]): Map<string, KnownItem> => {
    const out = new Map<string, KnownItem>();
    for (const row of rows) {
      const cell = (column: string): unknown => Reflect.get(row, column);
      const values = new Map<string, Plain>();
      for (const column of spec.columns) values.set(column, cell(column) as Plain);
      out.set(String(cell("item_key")), {
        key: String(cell("item_key")),
        contentHash: String(cell("content_hash")),
        state: cell("state") === "missing" ? "missing" : "active",
        firstParty: cell("first_party") === 1,
        fetchedAt: Number(cell("fetched_at")),
        values,
        absentReads: typeof cell("absent_reads") === "number" ? Number(cell("absent_reads")) : 0,
        handleDigest:
          typeof cell("handle_digest") === "string" ? String(cell("handle_digest")) : null,
        rowRef: typeof cell("row_ref") === "string" ? String(cell("row_ref")) : null,
        payloadEnc: String(cell("payload_enc")),
      });
    }
    return out;
  };

  const known = async (healthSystemId: string): Promise<Map<string, KnownItem>> =>
    parseKnown(await all<Record<string, unknown>>(knownStatement(healthSystemId)));

  const handleAad = (healthSystemId: string, key: string): string =>
    aadFor(spec.table, "handle_enc", `${healthSystemId}:${key}`);

  /** The keyed digest of one item's handles, or null when it has none. */
  const handleDigestOf = (
    healthSystemId: string,
    key: string,
    item: PageItemInput<unknown>,
  ): Promise<string | null> =>
    item.handle === undefined
      ? Promise.resolve(null)
      : blinder.digest(
          `${spec.table}.handle_digest`,
          `${healthSystemId}\u{0}${key}\u{0}${canonicalJson(item.handle)}`,
        );

  /** One item's handles, sealed, or null when it has none. */
  const sealHandle = (
    healthSystemId: string,
    key: string,
    item: PageItemInput<unknown>,
  ): Promise<string | null> =>
    item.handle === undefined
      ? Promise.resolve(null)
      : seal(ctx.env, canonicalJson(item.handle), handleAad(healthSystemId, key));

  const upsert = async (
    healthSystemId: string,
    key: string,
    item: PageItemInput<unknown>,
    hash: string,
    now: number,
  ): Promise<D1PreparedStatement> => {
    // Padded: a payload's exact length is a fingerprint of what it says.
    const payloadEnc = await seal(ctx.env, JSON.stringify(item.payload), aad(healthSystemId, key), {
      pad: true,
    });
    const extra = spec.columns.map((column, index): [string, Plain] => [
      column,
      item.values[index] ?? null,
    ]);
    if (spec.confirmAbsence !== undefined) extra.push(["absent_reads", 0]);
    extra.push(["row_ref", await rowRefOf(healthSystemId, item)]);
    const twin = twinOf(item.identity);
    extra.push(
      ["twin_group", twin === null ? null : await groupOf(healthSystemId, twin.base)],
      ["twin_ordinal", twin?.ordinal ?? null],
    );
    if (spec.handles === true) {
      extra.push(
        ["handle_digest", await handleDigestOf(healthSystemId, key, item)],
        ["handle_enc", await sealHandle(healthSystemId, key, item)],
      );
    }
    const own = extra.map(([column]) => `, ${column}`).join("");
    const ownValues = extra.map(() => ", ?").join("");
    const ownUpdates = extra.map(([column]) => `${column} = excluded.${column},`).join(" ");
    return ctx.db
      .prepare(
        `INSERT INTO ${spec.table}
           (health_system_id, ${keyColumn}${own}, first_party, content_hash, state,
            missing_since, fetched_at, payload_enc)
         VALUES (?, ?${ownValues}, ?, ?, 'active', NULL, ?, ?)
         ON CONFLICT (health_system_id, ${keyColumn}) DO UPDATE SET
           ${ownUpdates}
           first_party = excluded.first_party,
           content_hash = excluded.content_hash,
           state = 'active',
           missing_since = NULL,
           fetched_at = excluded.fetched_at,
           payload_enc = excluded.payload_enc`,
      )
      .bind(
        healthSystemId,
        key,
        ...extra.map(([, value]) => value),
        item.firstParty ? 1 : 0,
        hash,
        now,
        payloadEnc,
      );
  };

  /**
  An unchanged row's bookkeeping: back to active when it was missing, its
  absent count cleared, its fetch handles replaced when this read named
  others. One small UPDATE, or none when nothing moved.
  */
  const touch = async (
    healthSystemId: string,
    item: PageItemInput<unknown>,
    prior: KnownItem,
    now: number,
  ): Promise<{ statement: D1PreparedStatement | null; handle: boolean }> => {
    const sets: string[] = [];
    const binds: Plain[] = [];
    if (prior.state === "missing") {
      sets.push("state = 'active'", "missing_since = NULL", "fetched_at = ?");
      binds.push(now);
    }
    if (prior.absentReads > 0) sets.push("absent_reads = 0");
    const ref = await rowRefOf(healthSystemId, item);
    if (ref !== null && ref !== prior.rowRef) {
      // The row id this read paired the item with (`pairTwins`): a new session's.
      sets.push("row_ref = ?");
      binds.push(ref);
    }
    let handle = false;
    if (spec.handles === true && item.handle !== undefined) {
      const digest = await handleDigestOf(healthSystemId, prior.key, item);
      if (digest !== prior.handleDigest) {
        sets.push("handle_digest = ?", "handle_enc = ?");
        binds.push(digest, await sealHandle(healthSystemId, prior.key, item));
        handle = true;
      }
    }
    if (sets.length === 0) return { statement: null, handle };
    return {
      statement: ctx.db
        .prepare(
          `UPDATE ${spec.table} SET ${sets.join(", ")}
            WHERE health_system_id = ? AND ${keyColumn} = ?`,
        )
        .bind(...binds, healthSystemId, prior.key),
      handle,
    };
  };

  const markMissing = (healthSystemId: string, key: string, now: number): D1PreparedStatement =>
    ctx.db
      .prepare(
        `UPDATE ${spec.table} SET state = 'missing', missing_since = ?
          WHERE health_system_id = ? AND ${keyColumn} = ?`,
      )
      .bind(now, healthSystemId, key);

  /** One more complete read that did not return the row: see `PageItemSpec.confirmAbsence`. */
  const markAbsent = (healthSystemId: string, key: string): D1PreparedStatement =>
    ctx.db
      .prepare(
        `UPDATE ${spec.table} SET absent_reads = absent_reads + 1
          WHERE health_system_id = ? AND ${keyColumn} = ?`,
      )
      .bind(healthSystemId, key);

  /** The read's observations as the change registry takes them. */
  const observationsOf = (report: PageItemReport): Promise<Observation[]> =>
    Promise.all(
      report.observations.map(async (observed): Promise<Observation> => ({
        type: spec.itemType,
        key: observed.key,
        status: statusCode(observed.status),
        digest: await changes.digest(observed.content),
        reappeared: observed.reappeared,
      })),
    );

  /** One returned item's statements, counted into `report`. */
  const planOne = async (
    healthSystemId: string,
    key: string,
    item: PageItemInput<unknown>,
    prior: KnownItem | undefined,
    report: PageItemReport,
    now: number,
  ): Promise<ItemGroup> => {
    const hash = await hashOf(healthSystemId, item);
    const current = prior?.contentHash === hash;
    const statements: D1PreparedStatement[] = [];
    if (prior !== undefined && current) {
      const touched = await touch(healthSystemId, item, prior, now);
      if (touched.statement !== null) statements.push(touched.statement);
      if (touched.handle) report.handles += 1;
      report.unchanged += 1;
    } else {
      statements.push(await upsert(healthSystemId, key, item, hash, now));
      report.written += 1;
    }
    report.observations.push({
      key,
      status: item.status,
      reappeared: prior?.state === "missing",
      changed: !current,
      content: item.digestInput,
    });
    return { key, statements };
  };

  /** One active row a complete read did not return: counted (`confirmAbsence`) or flagged. */
  const planAbsent = (
    healthSystemId: string,
    row: KnownItem,
    report: PageItemReport,
    now: number,
  ): ItemGroup => {
    if (spec.confirmAbsence?.(row) === true && row.absentReads < 1) {
      // The first complete read to disagree: counted, not flagged.
      report.pending += 1;
      report.pendingKeys.push(row.key);
      return { key: row.key, statements: [markAbsent(healthSystemId, row.key)] };
    }
    report.removals.push(row.key);
    report.missing += 1;
    return { key: row.key, statements: [markMissing(healthSystemId, row.key, now)] };
  };

  return {
    keyOf,
    refOf,
    known,
    knownStatement,
    parseKnown,

    /** Open one stored row's payload. */
    async openPayload<P>(
      healthSystemId: string,
      row: Pick<KnownItem, "key" | "payloadEnc">,
    ): Promise<P> {
      return JSON.parse(await open(ctx.env, row.payloadEnc, aad(healthSystemId, row.key))) as P;
    },

    /**
    The reads one pass needs, for one batch with whatever else the caller
    reads (one round trip): the stored rows, then the change registry's state
    for this table's type (`item-changes.ts` `stateStatements`).
    */
    readStatements(healthSystemId: string): D1PreparedStatement[] {
      return [
        knownStatement(healthSystemId),
        ...changes.stateStatements(healthSystemId, [spec.itemType]),
      ];
    },

    /** `readStatements`' three results, in order. */
    parseRead(results: readonly (readonly unknown[])[]): {
      stored: Map<string, KnownItem>;
      state: RegistryState;
    } {
      const [rows = [], registry = [], tracking = []] = results;
      return {
        stored: parseKnown(rows as Record<string, unknown>[]),
        state: changes.parseState(registry, tracking),
      };
    },

    /**
    The statements one read needs, and what it did. `mayMarkMissing` is null
    for a read that cannot prove it saw everything: then nothing is marked.

    The change registry rides along: one observation per returned item, one
    removal per row actually flagged (a row only counted toward
    `confirmAbsence` is not one), each decision's guarded log and registry
    statements put FIRST in its item's group, and -- when `endsBaseline` and
    the type is still in baseline -- the tracking row, for the caller to commit
    last (`PlannedItems.tracking`).
    */
    async planItems(
      healthSystemId: string,
      items: readonly PageItemInput<unknown>[],
      stored: ReadonlyMap<string, KnownItem>,
      mayMarkMissing: MayMarkMissing | null,
      registry: { state: RegistryState; endsBaseline: boolean },
    ): Promise<PlannedItems> {
      const now = ctx.now();
      const groups: ItemGroup[] = [];
      const report: PageItemReport = {
        written: 0,
        unchanged: 0,
        missing: 0,
        pending: 0,
        pendingKeys: [],
        handles: 0,
        observations: [],
        removals: [],
        changes: 0,
      };
      const seen = new Set<string>();
      for (const item of items) {
        const key = await keyOf(healthSystemId, item.identity);
        // The same item twice in one read is one row: the first sighting is it.
        if (seen.has(key)) continue;
        seen.add(key);
        groups.push(await planOne(healthSystemId, key, item, stored.get(key), report, now));
      }
      if (mayMarkMissing !== null) {
        // eslint-disable-next-line unicorn/prefer-iterator-to-array -- Iterator#toArray() needs a lib newer than the ES2022 one this Worker compiles against (see `mergeCoverage` in `worker/src/mcp/coverage.ts`).
        const unseen = [...stored.values()].filter(
          (row) =>
            !seen.has(row.key) && row.state === "active" && row.firstParty && mayMarkMissing(row),
        );
        groups.push(...unseen.map((row) => planAbsent(healthSystemId, row, report, now)));
      }
      const decided = decideChanges(
        registry.state,
        await observationsOf(report),
        report.removals.map((key) => ({ type: spec.itemType, key })),
      );
      report.changes = changeCounts(decided).changes;
      const decisions = new Map(decided.map((decision) => [decision.key, decision]));
      for (const group of groups) {
        const decision = decisions.get(group.key);
        if (decision === undefined) continue;
        // The guarded change statements first: they judge the state this pass read.
        group.statements = [
          ...changes.statementsFor(healthSystemId, decision, now, listing),
          ...group.statements,
        ];
      }
      const tracking =
        registry.endsBaseline && !registry.state.tracked.has(spec.itemType)
          ? [changes.trackingStatement(healthSystemId, spec.itemType, now)]
          : [];
      return { groups, tracking, report };
    },

    /**
    The stored twins of one health system, by group, for numbering twins
    (`worker/src/ehr/mychart/pages.ts` `pairTwins`): every row's ordinal,
    row ref and whether it is still listed. A light read, no payloads.
    */
    async twins(healthSystemId: string): Promise<Map<string, StoredTwin[]>> {
      const rows = await all<{
        twin_group: string;
        twin_ordinal: number;
        row_ref: string | null;
        state: string;
        absent_reads: number | null;
      }>(
        ctx.db
          .prepare(
            `SELECT twin_group, twin_ordinal, row_ref, state, ${
              spec.confirmAbsence === undefined ? "0" : "absent_reads"
            } AS absent_reads
               FROM ${spec.table}
              WHERE health_system_id = ? AND twin_group IS NOT NULL`,
          )
          .bind(healthSystemId),
      );
      const out = new Map<string, StoredTwin[]>();
      for (const row of rows) {
        const group = out.get(row.twin_group) ?? [];
        group.push({
          ordinal: row.twin_ordinal,
          ref: row.row_ref,
          active: row.state === "active" && (row.absent_reads ?? 0) === 0,
        });
        out.set(row.twin_group, group);
      }
      return out;
    },

    groupOf,

    /**
    Every stored row of one health system, payloads still sealed, with the
    change registry's stamps (LEFT JOIN: a row the registry has not seen yet
    reads as null, null).
    */
    async list(healthSystemId: string): Promise<StampedItem[]> {
      const rows = await all<Record<string, unknown>>(
        ctx.db
          .prepare(
            `SELECT ${selected()}, r.first_seen_at, r.last_changed_at
               FROM ${spec.table} t
               LEFT JOIN item_registry r
                 ON r.health_system_id = t.health_system_id
                AND r.item_type = ?
                AND r.item_key = t.${keyColumn}
              WHERE t.health_system_id = ?`,
          )
          .bind(spec.itemType, healthSystemId),
      );
      const stamps = new Map(
        rows.map((row) => [
          String(row.item_key),
          row as Pick<ItemRegistryRow, "first_seen_at" | "last_changed_at">,
        ]),
      );
      return Array.from(parseKnown(rows).values(), (item) => ({
        ...item,
        firstSeenAt: stamps.get(item.key)?.first_seen_at ?? null,
        lastChangedAt: stamps.get(item.key)?.last_changed_at ?? null,
      }));
    },

    /** The statement that forgets every row of one health system. */
    clearStatement(healthSystemId: string): D1PreparedStatement {
      return ctx.db
        .prepare(`DELETE FROM ${spec.table} WHERE health_system_id = ?`)
        .bind(healthSystemId);
    },
  };
}
