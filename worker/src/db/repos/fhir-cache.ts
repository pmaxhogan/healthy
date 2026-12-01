/**
The read cache of FHIR resources that the MCP serves from.

This is the PHI-bearing table, so `payload_enc` is sealed against
`fhir_cache.payload.<healthSystemId>:<type>:<resource_id>` -- the composite row id,
because the primary key is composite. A payload lifted from one patient's row
to another's fails to open.

`resource_id` is not the upstream id. It is `blindResourceId(...)`, a keyed
HMAC of the health system, the type and the Epic id (`worker/src/db/blind.ts`), so
the cache is still keyed and indexed by it but a D1 snapshot no longer carries
the patient's own FHIR id (the Patient row) or the id-prefix structure of
everything else. Every lookup blinds the id it is given, which is what lets an
MCP tool take a real id as its argument; the real id is only inside the sealed
payload, and that is what `CachedResource.resourceId` reports.

`content_hash` is a keyed digest of the *plaintext*. Sealing is randomised, so
two seals of an unchanged resource differ byte for byte and cannot be
compared; a digest of the plaintext is what lets a daily refresh tell
"unchanged" from "updated" and report a meaningful count. Keyed rather than a
plain sha256, which would be a confirmation oracle for anyone who can guess a
resource, and bound to the health system, so the same document under two
organisations does not link them.
*/

import { fhirDigestInput, fhirStatus } from "../../fhir/change-facts.ts";
import { blindResourceId, blinderFor } from "../blind.ts";
import { all, batch, chunk, one, run, ttlSeconds } from "../client.ts";
import { aadFor, open, seal } from "../crypto.ts";

import {
  changeCounts,
  decideChanges,
  entryKey,
  isCurrentDigest,
  isTrackedType,
  makeItemChangesRepo,
  packGroups,
} from "./item-changes.ts";

import type { Blinder } from "../blind.ts";
import type { Ctx } from "../client.ts";
import type { FhirCacheRow, ItemRegistryRow } from "../rows.ts";
import type { Decision, Observation, RegistryState } from "./item-changes.ts";

/** The little a cache write needs to know about a FHIR resource. */
export interface CacheableResource {
  resourceType: string;
  id: string;
  meta?: { lastUpdated?: string | undefined } | undefined;
  [key: string]: unknown;
}

/** A resource read back out of the cache. */
export interface CachedResource {
  healthSystemId: string;
  resourceType: string;
  resourceId: string;
  /** Unix second from `meta.lastUpdated`, when the org supplied one. */
  lastUpdated: number | null;
  fetchedAt: number;
  resource: unknown;
  /** The stored (blinded) id: the change registry's key. Never returned by a tool. */
  storedId: string;
  /**
  From the change registry: when the item was first seen (null: before
  tracking began, or a type that is not tracked) and last changed.
  */
  firstSeenAt: number | null;
  lastChangedAt: number | null;
}

/** A cache row with its registry stamps, as `listByType` reads it. */
type StampedRow = FhirCacheRow & Pick<ItemRegistryRow, "first_seen_at" | "last_changed_at">;

/**
The AAD for one cached payload.

The column name here is `payload`, but the column is `payload_enc`. That is a
mismatch with every other `aadFor` call in the db layer, and it is deliberate
now: the AAD is part of the ciphertext's authentication tag, so "correcting" it
would make every row already in the cache fail to open. If it is ever worth
fixing it has to be a migration that re-seals, not an edit here.
*/
const fhirCacheAad = (healthSystemId: string, resourceType: string, storedId: string): string =>
  aadFor("fhir_cache", "payload", `${healthSystemId}:${resourceType}:${storedId}`);

/** The stored digest of one plaintext payload. */
function fhirCacheDigest(
  blinder: Blinder,
  healthSystemId: string,
  plaintext: string,
): Promise<string> {
  return blinder.digest("fhir_cache.content_hash", `${healthSystemId}\u{0}${plaintext}`);
}

/** The payload's own `id`, which is the real upstream id. */
function payloadId(resource: unknown): string | null {
  if (typeof resource !== "object" || resource === null || !("id" in resource)) return null;
  const id = (resource as { id?: unknown }).id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** Ids per `listByKeys` read: D1 binds at most 100 parameters to one statement. */
const KEYS_PER_READ = 90;

export interface UpsertReport {
  written: number;
  unchanged: number;
  /** Change events recorded (`item_changes`). */
  changes: number;
}

export function makeFhirCacheRepo(ctx: Ctx) {
  const blinder = blinderFor(ctx.env);
  const blindId = (healthSystemId: string, resourceType: string, resourceId: string) =>
    blindResourceId(blinder, healthSystemId, resourceType, resourceId);

  const changes = makeItemChangesRepo(ctx);

  const decode = async (row: FhirCacheRow | StampedRow): Promise<CachedResource> => {
    const resource: unknown = JSON.parse(
      await open(
        ctx.env,
        row.payload_enc,
        fhirCacheAad(row.health_system_id, row.resource_type, row.resource_id),
      ),
    );
    const realId = payloadId(resource) ?? "";
    return {
      healthSystemId: row.health_system_id,
      resourceType: row.resource_type,
      resourceId: realId,
      lastUpdated: row.last_updated,
      fetchedAt: row.fetched_at,
      resource,
      storedId: row.resource_id,
      firstSeenAt: "first_seen_at" in row ? row.first_seen_at : null,
      lastChangedAt: "last_changed_at" in row ? row.last_changed_at : null,
    };
  };

  /**
  The change registry's view of one resource, or null when the registry
  already knows everything this pass could tell it: the cached content is
  unchanged and the registry holds a digest of the current revision.
  */
  const observe = async (
    state: RegistryState,
    resource: CacheableResource,
    storedId: string,
    sourceUnchanged: boolean,
  ): Promise<Observation | null> => {
    const prior = state.entries.get(entryKey(resource.resourceType, storedId));
    if (sourceUnchanged && prior !== undefined && isCurrentDigest(prior.digest)) return null;
    const input = fhirDigestInput(resource);
    return {
      type: resource.resourceType,
      key: storedId,
      status: fhirStatus(resource),
      digest: input === null ? null : await changes.digest(input),
    };
  };

  const getStored = async (
    healthSystemId: string,
    resourceType: string,
    storedId: string,
  ): Promise<CachedResource | null> => {
    const row = await one<FhirCacheRow>(
      ctx.db
        .prepare(
          `SELECT * FROM fhir_cache
            WHERE health_system_id = ? AND resource_type = ? AND resource_id = ? AND expires_at > ?`,
        )
        .bind(healthSystemId, resourceType, storedId, ctx.now()),
    );
    return row === null ? null : decode(row);
  };

  return {
    /**
    Seal and store a page of resources, extending the expiry of the ones whose
    content has not changed rather than rewriting them.

    Statements are chunked because a full refresh can hand this thousands of
    resources at once and D1 caps a batch.
    */
    async upsertMany(
      healthSystemId: string,
      resources: readonly CacheableResource[],
      ttlMs: number,
    ): Promise<UpsertReport> {
      if (resources.length === 0) return { written: 0, unchanged: 0, changes: 0 };
      const fetchedAt = ctx.now();
      const expiresAt = fetchedAt + ttlSeconds(ttlMs);
      const report: UpsertReport = { written: 0, unchanged: 0, changes: 0 };

      // One read round trip, whatever is tracked: the change registry's rows
      // ride in the same batch as the known-rows query.
      const tracked = [
        ...new Set(resources.map((resource) => resource.resourceType).filter(isTrackedType)),
      ];
      const [known = [], registry = [], tracking = []] = await batch<unknown>(ctx.db, [
        ctx.db
          .prepare(
            "SELECT resource_type, resource_id, content_hash FROM fhir_cache WHERE health_system_id = ?",
          )
          .bind(healthSystemId),
        ...(tracked.length > 0 ? changes.stateStatements(healthSystemId, tracked) : []),
      ]);
      const existing = new Map<string, string>();
      for (const row of known as Pick<
        FhirCacheRow,
        "resource_type" | "resource_id" | "content_hash"
      >[]) {
        existing.set(`${row.resource_type}:${row.resource_id}`, row.content_hash);
      }
      const state = changes.parseState(registry, tracking);

      const items: { source: D1PreparedStatement; type: string; storedId: string }[] = [];
      const observations: Observation[] = [];
      for (const resource of resources) {
        const plaintext = JSON.stringify(resource);
        const hash = await fhirCacheDigest(blinder, healthSystemId, plaintext);
        const storedId = await blindId(healthSystemId, resource.resourceType, resource.id);
        const lastUpdated = parseLastUpdated(resource.meta?.lastUpdated);

        const unchanged = existing.get(`${resource.resourceType}:${storedId}`) === hash;
        if (isTrackedType(resource.resourceType)) {
          const observed = await observe(state, resource, storedId, unchanged);
          if (observed !== null) observations.push(observed);
        }

        if (unchanged) {
          report.unchanged += 1;
          items.push({
            type: resource.resourceType,
            storedId,
            source: ctx.db
              .prepare(
                `UPDATE fhir_cache SET fetched_at = ?, expires_at = ?
                  WHERE health_system_id = ? AND resource_type = ? AND resource_id = ?`,
              )
              .bind(fetchedAt, expiresAt, healthSystemId, resource.resourceType, storedId),
          });
          continue;
        }

        report.written += 1;
        const payloadEnc = await seal(
          ctx.env,
          plaintext,
          fhirCacheAad(healthSystemId, resource.resourceType, storedId),
        );
        items.push({
          type: resource.resourceType,
          storedId,
          source: ctx.db
            .prepare(
              `INSERT INTO fhir_cache
                 (health_system_id, resource_type, resource_id, payload_enc, content_hash,
                  last_updated, fetched_at, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (health_system_id, resource_type, resource_id) DO UPDATE SET
                 payload_enc = excluded.payload_enc,
                 content_hash = excluded.content_hash,
                 last_updated = excluded.last_updated,
                 fetched_at = excluded.fetched_at,
                 expires_at = excluded.expires_at`,
            )
            .bind(
              healthSystemId,
              resource.resourceType,
              storedId,
              payloadEnc,
              hash,
              lastUpdated,
              fetchedAt,
              expiresAt,
            ),
        });
      }

      // Each resource's registry and log rows go in the same batch as its own
      // upsert: they commit together or not at all.
      const decided = decideChanges(state, observations);
      const counts = changeCounts(decided);
      const decisions = new Map<string, Decision>();
      for (const decision of decided)
        decisions.set(entryKey(decision.type, decision.key), decision);
      const groups = items.map((item) => {
        const key = entryKey(item.type, item.storedId);
        const decision = decisions.get(key);
        if (decision === undefined) return [item.source];
        // Once: a resource listed twice in one call is still one change.
        decisions.delete(key);
        // The guarded change statements first: they judge the state this pass read.
        return [...changes.statementsFor(healthSystemId, decision, fetchedAt), item.source];
      });
      for (const page of packGroups(groups)) await batch(ctx.db, page);
      report.changes = counts.changes;
      ctx.log.info("fhir_cache.upserted", {
        healthSystemId,
        ...report,
        registered: counts.registered,
      });
      return report;
    },

    /**
    One resource by its upstream id, or null when it is absent or past its
    expiry. The id is blinded here, on the way in -- which is how an MCP tool
    that takes an id finds it -- and the caller never sees the stored form.
    */
    async get(
      healthSystemId: string,
      resourceType: string,
      resourceId: string,
    ): Promise<CachedResource | null> {
      const storedId = await blindId(healthSystemId, resourceType, resourceId);
      return getStored(healthSystemId, resourceType, storedId);
    },

    /**
    One resource by its *stored* id: what `calendar_events.encounter_id` holds,
    which is the same blind this table keys the Encounter by.
    */
    async getByStoredId(
      healthSystemId: string,
      resourceType: string,
      storedId: string,
    ): Promise<CachedResource | null> {
      return getStored(healthSystemId, resourceType, storedId);
    },

    /**
    Every live resource of one type, optionally for a single health system.

    `healthSystemId: null` is how a cross-health system MCP tool asks for all of them.
    `since` filters on the org's own `meta.lastUpdated` where it gave one,
    falling back to when we fetched it. `limit` is omitted by every caller in
    this codebase -- an MCP tool's own `limit` argument is applied later, in
    `respond()`, after the policy filter -- so there is no `LIMIT` clause at
    all unless a caller actually wants one: the owner's whole record is what
    "every live resource of one type" means.
    */
    async listByType(
      healthSystemId: string | null,
      resourceType: string,
      options: { since?: number; limit?: number } = {},
    ): Promise<CachedResource[]> {
      const clauses = ["f.resource_type = ?", "f.expires_at > ?"];
      const values: unknown[] = [resourceType, ctx.now()];
      if (healthSystemId !== null) {
        clauses.push("f.health_system_id = ?");
        values.push(healthSystemId);
      }
      if (options.since !== undefined) {
        clauses.push("COALESCE(f.last_updated, f.fetched_at) >= ?");
        values.push(options.since);
      }
      const limitClause = options.limit === undefined ? "" : " LIMIT ?";
      if (options.limit !== undefined) values.push(options.limit);
      // The registry's stamps ride along: one primary-key lookup per row.
      const rows = await all<StampedRow>(
        ctx.db
          .prepare(
            `SELECT f.*, r.first_seen_at, r.last_changed_at
               FROM fhir_cache f
               LEFT JOIN item_registry r
                 ON r.health_system_id = f.health_system_id
                AND r.item_type = f.resource_type
                AND r.item_key = f.resource_id
              WHERE ${clauses.join(" AND ")}
              ORDER BY COALESCE(f.last_updated, f.fetched_at) DESC, f.resource_id${limitClause}`,
          )
          .bind(...values),
      );
      return Promise.all(rows.map((row) => decode(row)));
    },

    /**
    The live resources of one type for one health system with these stored ids,
    with their stamps: what `get_changes` reads, so it opens only the items that
    changed. Chunked to stay under D1's bound-parameter limit.
    */
    async listByKeys(
      healthSystemId: string,
      resourceType: string,
      storedIds: readonly string[],
    ): Promise<CachedResource[]> {
      const out: CachedResource[] = [];
      const pages = chunk([...new Set(storedIds)], KEYS_PER_READ);
      for (const ids of pages) {
        const marks = ids.map(() => "?").join(", ");
        const rows = await all<StampedRow>(
          ctx.db
            .prepare(
              `SELECT f.*, r.first_seen_at, r.last_changed_at
                 FROM fhir_cache f
                 LEFT JOIN item_registry r
                   ON r.health_system_id = f.health_system_id
                  AND r.item_type = f.resource_type
                  AND r.item_key = f.resource_id
                WHERE f.health_system_id = ? AND f.resource_type = ? AND f.expires_at > ?
                  AND f.resource_id IN (${marks})`,
            )
            .bind(healthSystemId, resourceType, ctx.now(), ...ids),
        );
        out.push(...(await Promise.all(rows.map((row) => decode(row)))));
      }
      return out;
    },

    /** Drop everything past its expiry. Called from the scheduled handler. */
    async purgeExpired(): Promise<number> {
      const { changes } = await run(
        ctx.db.prepare("DELETE FROM fhir_cache WHERE expires_at <= ?").bind(ctx.now()),
      );
      return changes;
    },

    /** Live row counts per health system and type. Feeds the overview and get_health_summary. */
    async countsByType(): Promise<
      { healthSystemId: string; resourceType: string; count: number }[]
    > {
      const rows = await all<{ health_system_id: string; resource_type: string; n: number }>(
        ctx.db
          .prepare(
            `SELECT health_system_id, resource_type, COUNT(*) AS n FROM fhir_cache
              WHERE expires_at > ?
              GROUP BY health_system_id, resource_type
              ORDER BY health_system_id, resource_type`,
          )
          .bind(ctx.now()),
      );
      return rows.map((row) => ({
        healthSystemId: row.health_system_id,
        resourceType: row.resource_type,
        count: row.n,
      }));
    },

    /** Forget everything cached for one health system, e.g. on disconnect. */
    async clearHealthSystem(healthSystemId: string): Promise<number> {
      const { changes } = await run(
        ctx.db.prepare("DELETE FROM fhir_cache WHERE health_system_id = ?").bind(healthSystemId),
      );
      return changes;
    },
  };
}

function parseLastUpdated(value: string | undefined): number | null {
  if (value === undefined) return null;
  const ms = Date.parse(value);
  // A malformed meta.lastUpdated is the org's problem, not a reason to drop the
  // resource: the column simply stays null and fetched_at is used instead.
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}
