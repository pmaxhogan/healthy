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
   make every row look changed after every sign-in.

### Never deleted, only flagged

An item is part of the record: rows are kept until the health system is
deleted. A complete read marks an active first-party row it did not return as
`missing`; an incomplete read never marks anything; a copy another organisation
linked to the chart showed (`first_party = 0`) is never marked, because such an
organisation can drop out of a list for a while with no error anywhere (the
messages precedent). A missing row that is read again becomes active.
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
}

export interface PageItemSpec {
  table: PageItemTable;
  /** The table's own plaintext columns besides the shared ones. */
  columns: readonly string[];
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
    return ctx.db
      .prepare(
        `SELECT ${keyColumn} AS item_key, content_hash, state, first_party, fetched_at${columns},
                payload_enc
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
        payloadEnc: String(cell("payload_enc")),
      });
    }
    return out;
  };

  const known = async (healthSystemId: string): Promise<Map<string, KnownItem>> =>
    parseKnown(await all<Record<string, unknown>>(knownStatement(healthSystemId)));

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
    const own = spec.columns.map((column) => `, ${column}`).join("");
    const ownValues = spec.columns.map(() => ", ?").join("");
    const ownUpdates = spec.columns.map((column) => `${column} = excluded.${column},`).join(" ");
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
      .bind(healthSystemId, key, ...item.values, item.firstParty ? 1 : 0, hash, now, payloadEnc);
  };

  const restore = (healthSystemId: string, key: string, now: number): D1PreparedStatement =>
    ctx.db
      .prepare(
        `UPDATE ${spec.table} SET state = 'active', missing_since = NULL, fetched_at = ?
          WHERE health_system_id = ? AND ${keyColumn} = ?`,
      )
      .bind(now, healthSystemId, key);

  const markMissing = (healthSystemId: string, key: string, now: number): D1PreparedStatement =>
    ctx.db
      .prepare(
        `UPDATE ${spec.table} SET state = 'missing', missing_since = ?
          WHERE health_system_id = ? AND ${keyColumn} = ?`,
      )
      .bind(now, healthSystemId, key);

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
        observations: [],
        removals: [],
      };
      const seen = new Set<string>();
      for (const item of items) {
        const key = await keyOf(healthSystemId, item.identity);
        // The same item twice in one read is one row: the first sighting is it.
        if (seen.has(key)) continue;
        seen.add(key);
        const prior = stored.get(key);
        const hash = await hashOf(healthSystemId, item);
        const reappeared = prior?.state === "missing";
        const current = prior?.contentHash === hash;
        const statements: D1PreparedStatement[] = [];
        if (current && !reappeared) {
          report.unchanged += 1;
        } else if (current) {
          statements.push(restore(healthSystemId, key, now));
          report.unchanged += 1;
        } else {
          statements.push(await upsert(healthSystemId, key, item, hash, now));
          report.written += 1;
        }
        groups.push({ key, statements });
        report.observations.push({
          key,
          status: item.status,
          reappeared,
          changed: !current,
          content: canonicalJson(item.hashed),
        });
      }
      if (mayMarkMissing === null) return { groups, report };
      for (const row of stored.values()) {
        if (seen.has(row.key) || row.state !== "active" || !row.firstParty || !mayMarkMissing(row))
          continue;
        groups.push({ key: row.key, statements: [markMissing(healthSystemId, row.key, now)] });
        report.removals.push(row.key);
        report.missing += 1;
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
