/**
`portal_visits`: the portal pass's own copy of the upcoming visits it saw.

The calendar is not something the MCP can read, and Epic's patient FHIR view
never returns an Encounter before the visit happens -- so without this table a
question about what is coming up has no answer outside the owner's calendar.
The portal pass writes every visit `LoadUpcoming` returned, every run; the MCP
(`worker/src/mcp/appointment-items.ts`) reads them back.

Nothing about the visit is stored in the clear:

  - `csn` is `blindCsn(...)`, a keyed HMAC of the health system and the
    portal's visit number (`worker/src/db/blind.ts`). Still the primary key and
    still an exact match, but a snapshot no longer carries the portal's own
    identifiers, and the same visit listed by two organisations' portals
    blinds to two unrelated values.
  - `payload_enc` is the whole parsed visit, sealed against
    `portal_visits.payload_enc.<healthSystemId>:<csn>` with the stored (blinded)
    `csn` -- the composite row id, because the primary key is composite. The
    real visit number and start time are only in here.
  - `content_hash` is a keyed digest of the plaintext, for the same reason
    `fhir_cache` keeps one: sealing is randomised, so it is the only way to tell
    an unchanged visit from an updated one without re-sealing every row every
    hour. Keyed, because a plain sha256 of a guessable visit is a confirmation
    oracle.
  - There is no start column (0009 dropped it): the visit's start is in the
    payload, and every reader here already opens the payload.
  - `expires_at` is coarsened to a `EXPIRY_BUCKET_SECONDS` boundary. It is a
    year after the visit, so to the second it *was* the visit's start time;
    rounded up to a 30-day boundary it only drives the purge, which does not
    mind running a few weeks late.

The "missing" rule is the calendar's ghost rule, restated for a table: a visit
the portal stops returning while it is still ahead is marked `missing` (as far
as anyone can tell, it was cancelled); one that stops being returned after its
start time is simply over and is left exactly as it was. Deciding that needs the
start of each visit that was *not* returned, so exactly those rows are opened.

One read without a visit is not enough (0027). A portal linked to another
organisation's record lists that organisation's visits on some sessions and
not on others -- in practice, after a fresh sign-in and not on a session
reused from an earlier pass -- so a visit is marked `missing` only after
`ABSENCES_TO_MISS` consecutive reads that could have confirmed its absence:

  - its own organisation's visit (`local: true`): any complete read;
  - a linked organisation's visit, or one stored before `local` was read: only
    a complete read on a session the pass signed in to fresh
    (`freshSession`). Any other read neither counts its absence nor clears it.

A read that lists the visit clears the count. `absent_reads` keeps it: 1 is
pending, `ABSENCES_TO_MISS` is `missing` under this rule, and a `missing` row
at 0 was marked by the rule before it, which flapped; that row's return is
recorded silently (no `reappeared`), because its absence was never news.
*/

import { blindCsn, blinderFor } from "../blind.ts";
import { all, batch, run } from "../client.ts";
import { aadFor, open, seal } from "../crypto.ts";

import {
  PORTAL_VISIT_TYPE,
  changeCounts,
  decideChanges,
  entryKey,
  isCurrentDigest,
  makeItemChangesRepo,
  packGroups,
  statusCode,
} from "./item-changes.ts";

import type { PortalVisit } from "../../ehr/mychart/index.ts";
import type { Blinder } from "../blind.ts";
import type { Ctx } from "../client.ts";
import type { ItemRegistryRow, PortalVisitRow, PortalVisitState } from "../rows.ts";
import type { Decision, ListingGuard, Observation } from "./item-changes.ts";

/** How long a visit is kept after it happens (or after it was last seen, if later). */
const PORTAL_VISIT_RETENTION_SECONDS = 365 * 24 * 3600;

/**
The granularity `expires_at` is rounded up to. Thirty days: coarse enough that
the column no longer dates the visit, fine enough that the purge still runs
within a month of when it would have.
*/
export const EXPIRY_BUCKET_SECONDS = 30 * 24 * 3600;

/** Consecutive confirming reads without a visit before it is marked `missing`. */
const ABSENCES_TO_MISS = 2;

/** The AAD for one stored visit, by the id the row is stored under. */
const portalVisitAad = (healthSystemId: string, storedCsn: string): string =>
  aadFor("portal_visits", "payload_enc", `${healthSystemId}:${storedCsn}`);

/** The stored digest of one plaintext payload. */
function portalVisitDigest(
  blinder: Blinder,
  healthSystemId: string,
  plaintext: string,
): Promise<string> {
  return blinder.digest("portal_visits.content_hash", `${healthSystemId}\u{0}${plaintext}`);
}

/** `expires_at` for a visit starting at `start`, seen at `now`. */
function portalVisitExpiry(start: number, now: number): number {
  const exact = Math.max(start, now) + PORTAL_VISIT_RETENTION_SECONDS;
  return Math.ceil(exact / EXPIRY_BUCKET_SECONDS) * EXPIRY_BUCKET_SECONDS;
}

/** A stored visit, opened. */
export interface StoredPortalVisit {
  healthSystemId: string;
  /** The portal's real visit number, from the payload. */
  csn: string;
  visit: PortalVisit;
  state: PortalVisitState;
  /** When a future visit first stopped being returned. Null while `active`. */
  missingSince: number | null;
  /**
  Consecutive confirmable reads that did not list it (0027): above 0 on an
  `active` row, an absence counted but not yet confirmed.
  */
  absentReads: number;
  fetchedAt: number;
  /** The stored (blinded) visit number: the change registry's key. Never returned by a tool. */
  key: string;
  /** From the change registry: null first-seen means "there before tracking began". */
  firstSeenAt: number | null;
  lastChangedAt: number | null;
}

/** A visit row with its registry stamps, as the listings read it. */
type StampedRow = PortalVisitRow & Pick<ItemRegistryRow, "first_seen_at" | "last_changed_at">;

/** The listings' query: every live visit, with the registry's stamps. */
const STAMPED_SELECT = `SELECT v.*, r.first_seen_at, r.last_changed_at
   FROM portal_visits v
   LEFT JOIN item_registry r
     ON r.health_system_id = v.health_system_id
    AND r.item_type = 'portal_visit'
    AND r.item_key = v.csn`;

export interface RecordVisitsReport {
  written: number;
  unchanged: number;
  missing: number;
  /** Visits this read did not list whose absence is counted but not yet confirmed. */
  pending: number;
  /** Change events recorded (`item_changes`). */
  changes: number;
}

export interface RecordVisitsOptions {
  /**
  False when the caller knows this list is not everything `LoadUpcoming`
  would have returned, so absence from it proves nothing and no row is
  marked missing. The portal pass always passes `true`: the parse itself
  never truncates, so every call it makes has the whole answer.
  */
  complete: boolean;
  /**
  True when the list was read on a session this pass signed in to itself,
  just before: the only read on which a linked organisation's visit is sure
  to be listed, and so the only one whose silence about it counts. Absent:
  false.
  */
  freshSession?: boolean | undefined;
}

/**
What a visit's change digest is taken over: only what a person would call a
change to the appointment -- when, how long, where, with whom, what kind, by
video or not, and its own instructions. Left out on purpose, because they flip
on their own and would each read as `updated`: `status` (reported as
`status_changed` instead), `confirmed`, `getReady` (pre-visit tasks), `payment`,
`waitlist`, `phone`, `directions` (the department's boilerplate), `external`,
`local` and the portal's own ids. A change to this list moves every visit's digest and
needs CHANGE_DIGEST_REVISION raised.
*/
function visitDigestInput(visit: PortalVisit): string {
  return JSON.stringify({
    start: visit.start,
    end: visit.end ?? null,
    timeZone: visit.timeZone,
    visitType: visit.visitType,
    practitioner: visit.practitioner ?? null,
    department: visit.department ?? null,
    locationName: visit.locationName ?? null,
    address: visit.address ?? null,
    isVideo: visit.isVideo,
    visitInstructions: visit.visitInstructions ?? null,
  });
}

/** Unix seconds from a visit's ISO start, or null when it does not parse. */
function startSeconds(visit: PortalVisit): number | null {
  const ms = Date.parse(visit.start);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

/** Earliest first, then by visit number: what `ORDER BY start_at, csn` used to say. */
function byStart(a: StoredPortalVisit, b: StoredPortalVisit): number {
  const apart = (startSeconds(a.visit) ?? 0) - (startSeconds(b.visit) ?? 0);
  if (apart !== 0) return apart;
  if (a.healthSystemId !== b.healthSystemId) return a.healthSystemId < b.healthSystemId ? -1 : 1;
  if (a.csn === b.csn) return 0;
  return a.csn < b.csn ? -1 : 1;
}

/** What a listing change here is guarded on (see `item-changes.ts` `statementsFor`). */
const LISTING: ListingGuard = { table: "portal_visits", keyColumn: "csn" };

export function makePortalVisitsRepo(ctx: Ctx) {
  const blinder = blinderFor(ctx.env);
  const changes = makeItemChangesRepo(ctx);

  const openPayload = async (
    row: Pick<PortalVisitRow, "health_system_id" | "csn" | "payload_enc">,
  ) =>
    JSON.parse(
      await open(ctx.env, row.payload_enc, portalVisitAad(row.health_system_id, row.csn)),
    ) as PortalVisit;

  const decode = async (row: StampedRow): Promise<StoredPortalVisit> => {
    const visit = await openPayload(row);
    return {
      healthSystemId: row.health_system_id,
      csn: visit.csn,
      visit,
      state: row.state,
      missingSince: row.missing_since,
      absentReads: row.absent_reads,
      fetchedAt: row.fetched_at,
      key: row.csn,
      firstSeenAt: row.first_seen_at,
      lastChangedAt: row.last_changed_at,
    };
  };

  /**
  The rows whose visit is still ahead and whose absence this read can count.
  Only the rows that went quiet are opened: their start decides between
  "cancelled" and "over", and whose visit it is decides whether this read's
  silence about it means anything; both are nowhere but in the payload.
  */
  const countableAbsences = async <
    Row extends Pick<PortalVisitRow, "health_system_id" | "csn" | "payload_enc">,
  >(
    rows: readonly Row[],
    now: number,
    freshSession: boolean,
  ): Promise<Row[]> => {
    const countable: Row[] = [];
    for (const row of rows) {
      const visit = await openPayload(row);
      const start = startSeconds(visit);
      if (start === null || start <= now) continue;
      if (freshSession || visit.local === true) countable.push(row);
    }
    return countable;
  };

  /**
  The absences one complete read counts, as writes: each guarded on the count
  this pass read, so two overlapping passes count one absence once. The rows
  it confirms (`ABSENCES_TO_MISS`) are marked missing and returned as removals.
  */
  const absenceWrites = async (
    healthSystemId: string,
    quiet: readonly Pick<
      PortalVisitRow,
      "health_system_id" | "csn" | "absent_reads" | "payload_enc"
    >[],
    now: number,
    freshSession: boolean,
  ): Promise<{
    items: { key: string; statements: D1PreparedStatement[] }[];
    removals: { type: string; key: string }[];
    pending: number;
  }> => {
    const items: { key: string; statements: D1PreparedStatement[] }[] = [];
    const removals: { type: string; key: string }[] = [];
    const countable = await countableAbsences(quiet, now, freshSession);
    for (const row of countable) {
      const count = row.absent_reads + 1;
      const confirmed = count >= ABSENCES_TO_MISS;
      const statement = confirmed
        ? ctx.db
            .prepare(
              `UPDATE portal_visits SET state = 'missing', missing_since = ?, absent_reads = ?
                WHERE health_system_id = ? AND csn = ? AND state = 'active' AND absent_reads = ?`,
            )
            .bind(now, ABSENCES_TO_MISS, healthSystemId, row.csn, row.absent_reads)
        : ctx.db
            .prepare(
              `UPDATE portal_visits SET absent_reads = ?
                WHERE health_system_id = ? AND csn = ? AND state = 'active' AND absent_reads = ?`,
            )
            .bind(count, healthSystemId, row.csn, row.absent_reads);
      if (confirmed) removals.push({ type: PORTAL_VISIT_TYPE, key: row.csn });
      items.push({ key: row.csn, statements: [statement] });
    }
    return { items, removals, pending: items.length - removals.length };
  };

  return {
    /**
    Store every visit one `LoadUpcoming` returned, and count an absence for
    each future one it did not return, when this read can (see the module
    comment): the second in a row marks it missing.

    A visit that is back after being missing is `active` again. An unchanged
    visit only has its timestamps moved (and any pending absence cleared).
    */
    async record(
      healthSystemId: string,
      visits: readonly PortalVisit[],
      options: RecordVisitsOptions,
    ): Promise<RecordVisitsReport> {
      const now = ctx.now();
      const report: RecordVisitsReport = {
        written: 0,
        unchanged: 0,
        missing: 0,
        pending: 0,
        changes: 0,
      };
      // One read round trip: the change registry rides with the known rows.
      const [rows = [], registry = [], tracking = []] = await batch<unknown>(ctx.db, [
        ctx.db
          .prepare(
            `SELECT health_system_id, csn, content_hash, state, absent_reads, payload_enc
               FROM portal_visits WHERE health_system_id = ?`,
          )
          .bind(healthSystemId),
        ...changes.stateStatements(healthSystemId, [PORTAL_VISIT_TYPE]),
      ]);
      const known = rows as Pick<
        PortalVisitRow,
        "health_system_id" | "csn" | "content_hash" | "state" | "absent_reads" | "payload_enc"
      >[];
      const state = changes.parseState(registry, tracking);
      const existing = new Map(known.map((row) => [row.csn, row]));

      // One row per CSN, the last sighting winning: a visit can in principle sit in
      // two buckets of the same payload, and two upserts of one key in a batch
      // would only make the report lie. Keyed by the stored (blinded) number.
      const byCsn = new Map<string, PortalVisit>();
      for (const visit of visits)
        byCsn.set(await blindCsn(blinder, healthSystemId, visit.csn), visit);

      const items: { key: string; statements: D1PreparedStatement[] }[] = [];
      const observations: Observation[] = [];
      for (const [storedCsn, visit] of byCsn) {
        const start = startSeconds(visit);
        if (start === null) continue;
        const expiresAt = portalVisitExpiry(start, now);
        const plaintext = JSON.stringify(visit);
        const hash = await portalVisitDigest(blinder, healthSystemId, plaintext);
        const prior = existing.get(storedCsn);
        const sourceUnchanged = prior?.content_hash === hash;
        const registered = state.entries.get(entryKey(PORTAL_VISIT_TYPE, storedCsn));
        // The digest is the parsed visit itself (not the served view, which
        // depends on the other visits' directions): skipped when the stored
        // copy and the registry already agree.
        if (!(
          sourceUnchanged &&
          prior.state === "active" &&
          isCurrentDigest(registered?.digest ?? null)
        )) {
          observations.push({
            type: PORTAL_VISIT_TYPE,
            key: storedCsn,
            status: statusCode(visit.status),
            digest: await changes.digest(visitDigestInput(visit)),
            // A row the old rule marked missing (count 0) comes back silently:
            // that rule flapped, so its absence was never news.
            reappeared: prior?.state === "missing" && prior.absent_reads > 0,
          });
        }

        if (sourceUnchanged && prior.state === "active") {
          report.unchanged += 1;
          items.push({
            key: storedCsn,
            statements: [
              ctx.db
                .prepare(
                  `UPDATE portal_visits SET fetched_at = ?, expires_at = ?, absent_reads = 0
                    WHERE health_system_id = ? AND csn = ?`,
                )
                .bind(now, expiresAt, healthSystemId, storedCsn),
            ],
          });
          continue;
        }

        report.written += 1;
        const payloadEnc = await seal(
          ctx.env,
          plaintext,
          portalVisitAad(healthSystemId, storedCsn),
        );
        items.push({
          key: storedCsn,
          statements: [
            ctx.db
              .prepare(
                `INSERT INTO portal_visits
                   (health_system_id, csn, payload_enc, content_hash, status, state,
                    missing_since, fetched_at, expires_at)
                 VALUES (?, ?, ?, ?, ?, 'active', NULL, ?, ?)
                 ON CONFLICT (health_system_id, csn) DO UPDATE SET
                   payload_enc = excluded.payload_enc,
                   content_hash = excluded.content_hash,
                   status = excluded.status,
                   state = 'active',
                   missing_since = NULL,
                   absent_reads = 0,
                   fetched_at = excluded.fetched_at,
                   expires_at = excluded.expires_at`,
              )
              .bind(healthSystemId, storedCsn, payloadEnc, hash, visit.status, now, expiresAt),
          ],
        });
      }

      const removals: { type: string; key: string }[] = [];
      if (options.complete) {
        const absences = await absenceWrites(
          healthSystemId,
          known.filter((row) => row.state === "active" && !byCsn.has(row.csn)),
          now,
          options.freshSession === true,
        );
        items.push(...absences.items);
        removals.push(...absences.removals);
        report.missing += absences.removals.length;
        report.pending += absences.pending;
      }

      // Each visit's registry and log rows go in the same batch as its own
      // write; the tracking row, which ends a baseline, goes last. One call is
      // one whole read of the visit list, so it may end the baseline itself.
      const decided = decideChanges(state, observations, removals);
      const counts = changeCounts(decided);
      report.changes = counts.changes;
      const decisions = new Map<string, Decision>(decided.map((d) => [d.key, d]));
      const groups = items.map(({ key, statements }) => {
        const decision = decisions.get(key);
        return decision === undefined
          ? statements
          : // The guarded change statements first: they judge the state this pass read.
            [...changes.statementsFor(healthSystemId, decision, now, LISTING), ...statements];
      });
      if (!state.tracked.has(PORTAL_VISIT_TYPE)) {
        groups.push([changes.trackingStatement(healthSystemId, PORTAL_VISIT_TYPE, now)]);
      }
      for (const page of packGroups(groups)) await batch(ctx.db, page);
      ctx.log.info("portal_visits.recorded", {
        healthSystemId,
        ...report,
        registered: counts.registered,
      });
      return report;
    },

    /** Every live visit for one health system, earliest first. */
    async list(healthSystemId: string): Promise<StoredPortalVisit[]> {
      const rows = await all<StampedRow>(
        ctx.db
          .prepare(`${STAMPED_SELECT} WHERE v.health_system_id = ? AND v.expires_at > ?`)
          .bind(healthSystemId, ctx.now()),
      );
      const decoded = await Promise.all(rows.map((row) => decode(row)));
      // Sorted in place: `decoded` is this call's own array. The start is sealed, so
      // the order `ORDER BY start_at` used to give is applied here.
      decoded.sort(byStart);
      return decoded;
    },

    /**
    Every live visit of every health system but one: what the portal pass compares a
    health system's visits against to find the ones another organisation's record
    already covers (`worker/src/sync/portal-dedupe.ts`).
    */
    async listExcept(healthSystemId: string): Promise<StoredPortalVisit[]> {
      const rows = await all<StampedRow>(
        ctx.db
          .prepare(`${STAMPED_SELECT} WHERE v.health_system_id <> ? AND v.expires_at > ?`)
          .bind(healthSystemId, ctx.now()),
      );
      const decoded = await Promise.all(rows.map((row) => decode(row)));
      // Sorted in place: `decoded` is this call's own array. The start is sealed, so
      // the order `ORDER BY start_at` used to give is applied here.
      decoded.sort(byStart);
      return decoded;
    },

    /** Drop everything past its expiry. Called from the scheduled handler. */
    async purgeExpired(): Promise<number> {
      const { changes } = await run(
        ctx.db.prepare("DELETE FROM portal_visits WHERE expires_at <= ?").bind(ctx.now()),
      );
      return changes;
    },

    /** Forget every stored visit for one health system, e.g. on disconnect. */
    async clearHealthSystem(healthSystemId: string): Promise<number> {
      const { changes } = await run(
        ctx.db.prepare("DELETE FROM portal_visits WHERE health_system_id = ?").bind(healthSystemId),
      );
      return changes;
    },
  };
}
