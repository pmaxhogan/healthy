/**
Resolving the Practitioner, Location and Organization an Encounter points at.

Epic routinely omits `Reference.display`, so an appointment whose references
are not resolved has no practitioner name, no clinic address and no
organisation -- which is most of the calendar event. The normalizers are pure
and take a synchronous `RefResolver`, so everything has to be in hand before
they run: that is what this module assembles.

Three deliberate limits:

  - **30-day cache.** A practitioner's name and a clinic's address change on a
    scale of years. Re-reading them hourly would be the single largest source of
    upstream requests in the whole app.
  - **50 reads per health system per run -- a pace, not a ceiling.** This is the
    hourly cron pass, which gets one invocation and no alarm to resume in (the
    Durable Object chunking `full-refresh.ts` uses does not apply here). A first
    sync of a long history, or a wide `window_past_days`, can reference hundreds
    of clinicians in one pass; without a per-run cap the run would spend its
    whole CPU budget on `Practitioner.Read` calls and never write an event. What
    it defers is not lost: `collectEncounterReferences` recomputes the same
    references from the same encounters next hour, so a deferred name or
    address resolves within a few runs rather than never -- and every run that
    defers any says so loudly, both in the logs (`sync.refs.deferred` at `warn`)
    and in the run's own warnings (`references_deferred`), never silently.
  - **A failed read is a miss, not a failure.** An organisation that refuses one
    Practitioner (Epic's 4118, or a 404 for a clinician who has left) must not
    fail the appointment that mentions them -- the event is simply written
    without that name.

`parseReference` is local rather than imported because `refs.ts` keeps its
equivalent private. It handles the three forms Epic sends: a relative
`Practitioner/123`, an absolute URL under the FHIR base, and either with a
`/_history/N` suffix.
*/

import { isAppError } from "../lib/errors.ts";
import { errorFields } from "../lib/log.ts";

import { rateLimitOf } from "./backoff.ts";

import type { Ctx } from "../db/client.ts";
import type { Repos } from "../db/index.ts";
import type { FhirClient } from "../ehr/epic/fhir-client.ts";
import type { Encounter, Resource } from "../fhir/types.ts";
import type * as fhir4 from "fhir/r4";

/** How long a resolved reference stays usable. 30 days, in milliseconds. */
const REFERENCE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
How long a reference the organisation would not give is left alone before it is
asked for again: a clinician who has left (a 404) or one this app is not allowed to
read stays that way for far longer than a day, and asking every run would spend
the whole read budget on the same answers.
*/
const REFERENCE_MISS_TTL_MS = 24 * 60 * 60 * 1000;

/** The synthetic `fhir_cache` type a remembered miss is stored under. Never a FHIR resource. */
const REFERENCE_MISS_TYPE = "_reference_miss";

/** Reads one health system may make in one run. See the module comment. */
const MAX_REFERENCE_READS = 50;

/**
Reference targets worth resolving for a calendar event.

`PractitionerRole` is absent on purpose: nothing in the appointment view reads
it, and fetching it would spend reads for no visible change.
*/
const RESOLVABLE: ReadonlySet<string> = new Set(["Practitioner", "Location", "Organization"]);

export interface ParsedReference {
  resourceType: string;
  id: string;
  /** `ResourceType/id`, matching what `mapResolver` keys on. */
  key: string;
}

/** Split a FHIR reference into its type and id, or null when it is not one. */
function parseReference(reference: string | undefined): ParsedReference | null {
  if (reference === undefined || reference === "") return null;
  const withoutHistory = reference.split("/_history/", 1)[0] ?? reference;
  const segments = withoutHistory.split("/").filter((segment) => segment !== "");
  const id = segments.at(-1);
  const resourceType = segments.at(-2);
  return id === undefined || resourceType === undefined
    ? null
    : { resourceType, id, key: `${resourceType}/${id}` };
}

/** Every distinct reference the given Encounters point at, in first-seen order. */
export function collectEncounterReferences(encounters: readonly Encounter[]): ParsedReference[] {
  const seen = new Set<string>();
  const out: ParsedReference[] = [];
  const add = (reference: fhir4.Reference | undefined): void => {
    const parsed = parseReference(reference?.reference);
    if (parsed === null || !RESOLVABLE.has(parsed.resourceType) || seen.has(parsed.key)) return;
    seen.add(parsed.key);
    out.push(parsed);
  };
  for (const encounter of encounters) {
    const participants = encounter.participant ?? [];
    const locations = encounter.location ?? [];
    for (const participant of participants) add(participant.individual);
    for (const location of locations) add(location.location);
    add(encounter.serviceProvider);
  }
  return out;
}

/**
The Practitioners a batch of orders, reports and documents names, in first-seen
order: ServiceRequest `requester` and `performer`, DiagnosticReport `performer`
and `resultsInterpreter`, DocumentReference `author`.

Only Practitioner, on purpose. The names of these actors are what the clinical
tools render through `refs.display`, and an organisation that leaves out
`Reference.display` leaves a requester who never sat on an Encounter without a
name, because the Encounter pass above is otherwise the only thing that caches a
Practitioner. A resource of any other type is ignored here.
*/
export function collectPractitionerReferences(resources: readonly Resource[]): ParsedReference[] {
  const seen = new Set<string>();
  const out: ParsedReference[] = [];
  const actors = resources.flatMap((resource) => actorReferences(resource));
  for (const actor of actors) {
    const parsed = parseReference(actor.reference);
    if (parsed?.resourceType !== "Practitioner" || seen.has(parsed.key)) continue;
    seen.add(parsed.key);
    out.push(parsed);
  }
  return out;
}

/** The references to people that one ServiceRequest, DiagnosticReport or DocumentReference carries. */
function actorReferences(resource: Resource): fhir4.Reference[] {
  // `Resource` is the base interface, not FHIR's union, so each arm narrows by hand.
  switch (resource.resourceType) {
    case "ServiceRequest": {
      const order = resource as fhir4.ServiceRequest;
      return [...(order.requester ? [order.requester] : []), ...(order.performer ?? [])];
    }
    case "DiagnosticReport": {
      const report = resource as fhir4.DiagnosticReport;
      return [...(report.performer ?? []), ...(report.resultsInterpreter ?? [])];
    }
    case "DocumentReference": {
      return (resource as fhir4.DocumentReference).author ?? [];
    }
    default: {
      return [];
    }
  }
}

export interface ResolveReport {
  /** Everything resolved, whether from the cache or freshly read. */
  resources: Resource[];
  /** Resources served from `fhir_cache`. */
  fromCache: number;
  /** Upstream reads actually performed. */
  read: number;
  /** References left unresolved because the cap was reached. */
  deferred: number;
  /** References not asked for because the organisation refused them recently. */
  remembered: number;
}

/**
Resolve references through `fhir_cache`, reading the misses upstream.

Newly read resources are written back with a 30-day TTL, so the next run's
misses are only the genuinely new ones. A reference the organisation answers
with "not found" or "not allowed" is remembered for a day (a `_reference_miss`
row, a code and no content) and costs no read until then, so a clinician who will
never resolve cannot use up the run's reads and starve the ones that would. A
rate limit is not a miss: it is thrown, for the caller's backoff to see. Any other
failure is a miss for this run only, and is asked again next time.
*/
export async function resolveReferences(
  ctx: Ctx,
  repos: Repos,
  healthSystemId: string,
  references: readonly ParsedReference[],
  client: FhirClient,
  options: { maxReads?: number } = {},
): Promise<ResolveReport> {
  const maxReads = options.maxReads ?? MAX_REFERENCE_READS;
  const report: ResolveReport = {
    resources: [],
    fromCache: 0,
    read: 0,
    deferred: 0,
    remembered: 0,
  };
  const fetched: Resource[] = [];
  const misses: { resourceType: string; id: string; reason: string }[] = [];

  for (const reference of references) {
    const cached = await repos.fhirCache.get(healthSystemId, reference.resourceType, reference.id);
    if (cached !== null) {
      report.fromCache += 1;
      report.resources.push(cached.resource as Resource);
      continue;
    }
    const refused = await repos.fhirCache.get(healthSystemId, REFERENCE_MISS_TYPE, reference.key);
    if (refused !== null) {
      report.remembered += 1;
      continue;
    }
    if (report.read >= maxReads) {
      report.deferred += 1;
      continue;
    }
    report.read += 1;
    const outcome = await readOne(ctx, client, reference);
    if (outcome.kind === "found") {
      report.resources.push(outcome.resource);
      fetched.push(outcome.resource);
    } else if (outcome.kind === "refused") {
      misses.push({ resourceType: REFERENCE_MISS_TYPE, id: reference.key, reason: outcome.reason });
    }
  }

  if (fetched.length > 0) {
    await repos.fhirCache.upsertMany(
      healthSystemId,
      fetched.map((resource) => ({
        ...resource,
        resourceType: resource.resourceType,
        // A resource with no id cannot be cached under a key; `read` never
        // returns one, but the FHIR type says it may.
        id: resource.id ?? "",
      })),
      REFERENCE_TTL_MS,
    );
  }
  if (misses.length > 0) {
    await repos.fhirCache.upsertMany(healthSystemId, misses, REFERENCE_MISS_TTL_MS);
  }
  if (report.deferred > 0) {
    // `warn`, not `info`: a deferred reference is a name or an address this run
    // did not have time to fetch, not a routine event. It is not lost -- the same
    // reference is collected again from next hour's encounters and resolved then,
    // one `MAX_REFERENCE_READS` batch at a time -- but the caller has to be able
    // to see that it happened rather than notice only that an event is missing a
    // practitioner's name.
    ctx.log.warn("sync.refs.deferred", { healthSystemId, deferred: report.deferred, maxReads });
  }
  return report;
}

/** What one read came to. */
type ReadOutcome =
  | { kind: "found"; resource: Resource }
  /** The organisation said no (not found, or not allowed): remembered for a day. */
  | { kind: "refused"; reason: "not_found" | "refused" }
  /** Anything else that went wrong: this run's miss, asked again next time. */
  | { kind: "failed" };

/**
One read. A failure is a miss, not a failure of the caller (see the module comment),
except a rate limit, which is thrown so the caller's backoff sees it.
*/
async function readOne(
  ctx: Ctx,
  client: FhirClient,
  reference: ParsedReference,
): Promise<ReadOutcome> {
  try {
    const resource = await client.read(reference.resourceType, reference.id);
    return resource === null
      ? { kind: "refused", reason: "not_found" }
      : { kind: "found", resource };
  } catch (error) {
    if (rateLimitOf(error) !== null) throw error;
    ctx.log.warn("sync.refs.read_failed", {
      resourceType: reference.resourceType,
      ...errorFields(error),
    });
    // Epic's "this app may not read that" (4118 and kin) is the organisation's
    // answer and is not going to change by tomorrow; a 5xx or a timeout might.
    const refusedByOrganisation =
      isAppError(error) && (error.code === "upstream_error" || error.code === "upstream_auth");
    return refusedByOrganisation ? { kind: "refused", reason: "refused" } : { kind: "failed" };
  }
}
