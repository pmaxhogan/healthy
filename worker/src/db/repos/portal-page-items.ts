/**
The write path the three portal-page tables share (`portal_referrals`,
`portal_orders`, `portal_documents`, migration 0025): one read's items in,
the statements that store them out.

It is `portal-messages.ts`'s `record()`, generalised, with two differences that
matter:

 - It PLANS rather than writes. `planItems` returns one statement group per
   item and a report; the caller runs them with whatever else belongs to the
   same read -- the page's sync row last, and later the change registry's rows,
   each joining its item's group (see `PageItemReport.observations`) -- in as
   few batches as fit, never splitting a group. Each statement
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

import type { Ctx } from "../client.ts";

type PageItemTable = "portal_referrals" | "portal_orders" | "portal_documents";

const KEY_COLUMN: Readonly<Record<PageItemTable, string>> = {
  portal_referrals: "referral_key",
  portal_orders: "order_key",
  portal_documents: "document_key",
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
  /** The fixed-vocabulary status the change registry would record, or null. */
  status: string | null;
  /**
  The portal's fetch handles for this item, as this read named them: stored
  sealed beside the item, outside its content hash, and refreshed whenever a
  read names different ones (`PageItemSpec.handles`).
  */
  handle?: unknown;
}

export interface PageItemSpec {
  table: PageItemTable;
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
  payloadEnc: string;
}

/**
One item as this read saw it: what the change registry's `Observation` takes
(`worker/src/db/repos/item-changes.ts` on the change-registry branch). Never logged.
*/
interface PageItemObservation {
  key: string;
  status: string | null;
  /** True when the row was missing before this read. */
  reappeared: boolean;
  /** True when the row was written (new or changed), false when it was already current. */
  changed: boolean;
  /**
  The item's change-relevant content, canonical JSON without portal handles:
  what the change registry's `digest()` is computed over. Never logged.
  */
  content: string;
}

interface PageItemReport {
  written: number;
  unchanged: number;
  missing: number;
  /** Rows not returned that wait for a second complete read before being flagged. */
  pending: number;
  /** Unchanged rows whose fetch handles were refreshed. */
  handles: number;
  /** One per item this read returned. */
  observations: PageItemObservation[];
  /** The keys this read marked missing. */
  removals: string[];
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
  /** One group per item this read returned (empty when it is current) or flagged. */
  groups: ItemGroup[];
  report: PageItemReport;
}

/**
Which stored rows a read may mark missing when it did not return them. Called
only for active first-party rows; the read's own completeness is the caller's
to fold in.
*/
export type MayMarkMissing = (row: KnownItem) => boolean;

/**
JSON with every object's keys in sorted order, so two equal items hash equal
however their fields were assembled (a referral's details merged back in from
storage arrive in a different order than a fresh read's).
*/
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry: unknown) => sortKeys(entry));
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
  return Object.fromEntries(entries.map(([key, entry]) => [key, sortKeys(entry)]));
}

export function makePageItemStore(ctx: Ctx, spec: PageItemSpec) {
  const blinder = blinderFor(ctx.env);
  const keyColumn = KEY_COLUMN[spec.table];
  const aad = (healthSystemId: string, key: string): string =>
    aadFor(spec.table, "payload_enc", `${healthSystemId}:${key}`);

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
  const knownStatement = (healthSystemId: string): D1PreparedStatement => {
    const columns = spec.columns.map((column) => `, ${column}`).join("");
    const absent = spec.confirmAbsence === undefined ? "" : ", absent_reads";
    const handle = spec.handles === true ? ", handle_digest" : "";
    return ctx.db
      .prepare(
        `SELECT ${keyColumn} AS item_key, content_hash, state, first_party,
                fetched_at${columns}${absent}${handle}, payload_enc
           FROM ${spec.table} WHERE health_system_id = ?`,
      )
      .bind(healthSystemId);
  };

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
      content: canonicalJson(item.hashed),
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
      return { key: row.key, statements: [markAbsent(healthSystemId, row.key)] };
    }
    report.removals.push(row.key);
    report.missing += 1;
    return { key: row.key, statements: [markMissing(healthSystemId, row.key, now)] };
  };

  return {
    keyOf,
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
    The statements one read needs, and what it did. `mayMarkMissing` is null
    for a read that cannot prove it saw everything: then nothing is marked.
    */
    async planItems(
      healthSystemId: string,
      items: readonly PageItemInput<unknown>[],
      stored: ReadonlyMap<string, KnownItem>,
      mayMarkMissing: MayMarkMissing | null,
    ): Promise<PlannedItems> {
      const now = ctx.now();
      const groups: ItemGroup[] = [];
      const report: PageItemReport = {
        written: 0,
        unchanged: 0,
        missing: 0,
        pending: 0,
        handles: 0,
        observations: [],
        removals: [],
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
      return { groups, report };
    },

    /** Every stored row of one health system, payloads still sealed. */
    async list(healthSystemId: string): Promise<KnownItem[]> {
      const rows = await known(healthSystemId);
      // eslint-disable-next-line unicorn/prefer-iterator-to-array -- Iterator#toArray() needs a lib newer than the ES2022 one this Worker compiles against (see `mergeCoverage` in `worker/src/mcp/coverage.ts`).
      return [...rows.values()];
    },

    /** The statement that forgets every row of one health system. */
    clearStatement(healthSystemId: string): D1PreparedStatement {
      return ctx.db
        .prepare(`DELETE FROM ${spec.table} WHERE health_system_id = ?`)
        .bind(healthSystemId);
    },
  };
}
