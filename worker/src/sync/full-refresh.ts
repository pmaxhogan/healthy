/**
The four-hourly full-scope refresh that fills the MCP's read cache.

Everything the owner's record contains, per health system, every four hours,
into `fhir_cache` with an eight-day TTL -- a day longer than a week so a single
missed night never empties the cache the MCP serves from.

Isolation is per (health system, resource type), one level finer than the calendar
sync. That is deliberate: an organisation that exposes Immunization but not
Coverage should produce a cache full of immunizations and one recorded failure,
not an empty cache. `fhir_sync_state` is where those failures live, and it
survives every later success, because the useful question is not "how did last
night go" but "which resource types has this organisation never returned
anything for" -- that is what tells the owner a scope is missing.

Epic-specific behaviour encoded here:

  - **The registry is intersected with the CapabilityStatement.**
    `filterSupported` drops resource types the organisation does not expose and
    prunes search parameters it does not advertise, rather than sending searches
    that come back 4122 or empty.
  - **`DocumentReference` is metadata only, and `Binary` is never searched.**
    Epic caps document queries per day (error 4135), and the attached document
    bodies are fetched lazily when the MCP is actually asked for one.
  - **4135 stops document work for that health system for the rest of the run.** The
    cap is daily, so continuing would spend the remaining quota on failures.
  - **Only `Patient` is read by id by the registry walk.** The other `mode:
    "read"` entries (Practitioner, Location, Organization, Medication, Binary)
    exist to be resolved on demand, and reading them speculatively would be
    unbounded. The one exception is `resolveActors`: the Practitioners that the
    ServiceRequests, DiagnosticReports and DocumentReferences just fetched name
    are resolved through the same paced, cached `resolveReferences` the calendar
    sync uses, because those clinicians may never appear on an Encounter.

### Why this is chunked, and what a chunk is

A refresh of a large record is minutes of wall clock, nearly all of it waiting on
the organisation. That is fine under cron, which gets minutes. It is *not* fine
behind a request: work handed to `ctx.waitUntil` is cancelled about thirty
seconds after the response is written, mid-`await`, with the invocation still
reported as `ok`. That is exactly how a refresh came to leave half a record
cached, `connections.last_full_refresh_at` NULL and a `run_log` row open forever.

So `runFullRefreshChunk` takes a wall-clock `budgetMs` and a `RefreshJob`. When
the budget is spent it stops between two resource types, hands back a job
describing what is left, and leaves the run row open; `runner.ts` stores that job
in a Durable Object and re-arms an alarm, so the next chunk is a fresh invocation
with a fresh budget. `runFullRefresh` is the same thing with no budget, which is
what cron still uses and what the tests drive.

Resuming needs no new table. `fhir_sync_state.last_full_at` is already stamped
per (health system, resource type) on success *and* on failure, so a type whose stamp
is at or after the cycle's start instant is done for this cycle and is skipped --
which also means a type that failed is not retried within one cycle.

Log lines carry health system ids, resource type names, counts and Epic codes. Never
a search URL -- the parameters carry the patient id -- and never a resource.
*/

import { makeRepos } from "../db/index.ts";
import { getAllSettings, setSyncBackoff } from "../db/settings.ts";
import { EPIC_DOCUMENT_CAP } from "../fhir/operation-outcome.ts";
import {
  CLINICAL_SEARCH_TYPES,
  SEARCH_REGISTRY,
  filterSupported,
  withoutCategoryScope,
} from "../fhir/search-registry.ts";
import { isAppError } from "../lib/errors.ts";
import { errorFields } from "../lib/log.ts";

import { noteRunOutcome, noteSyncFailure, noteSyncOk } from "./alerts.ts";
import { backoffUntilSeconds, noteCappedRetryAfter, rateLimitOf } from "./backoff.ts";
import { getCapabilityIndex } from "./discovery.ts";
import { collectPractitionerReferences, resolveReferences } from "./references.ts";
import { emptySummary, record, recordFailure } from "./run.ts";
import { CATEGORY_REJECTED_PREFIX, UNSUPPORTED_ERROR_CODE } from "./sync-state-codes.ts";
import { syncTargets } from "./targets.ts";
import { getFhirClientFor } from "./tokens.ts";

import type { Ctx } from "../db/client.ts";
import type { Repos } from "../db/index.ts";
import type { Settings, SyncWarning } from "../db/schemas.ts";
import type { FhirClient, SearchResult } from "../ehr/epic/fhir-client.ts";
import type { RegistryEntry } from "../fhir/search-registry.ts";
import type { Resource, SearchWarning } from "../fhir/types.ts";
import type { SyncDeps } from "./deps.ts";
import type { RunState, RunStateSnapshot } from "./run.ts";
import type { SyncTarget } from "./targets.ts";
import type { RunKind, RunSummary } from "@shared/types.ts";

/** How long a cached resource stays usable. Eight days, in milliseconds. */
const FULL_REFRESH_TTL_MS = 8 * 24 * 60 * 60 * 1000;

/** Resource types whose retrieval is capped by Epic's daily document quota. */
const DOCUMENT_TYPES: ReadonlySet<string> = new Set(["DocumentReference", "Binary"]);

/** What `fhir_sync_state` records for a document type skipped past that quota. */
const DOCUMENT_CAP_CODE = `epic_${EPIC_DOCUMENT_CAP}`;

/** The category (or other single distinguishing parameter) an entry's parameter set names, for a warning. Never the patient id. */
function categoryOf(params: Record<string, string>): string {
  return params.category ?? "default";
}

/**
How much wall clock one chunk of a chunked refresh may spend.

Twenty seconds against a thirty second cancellation deadline. The check happens
*between* resource types, so a chunk overruns by however long its last type takes
-- a few seconds for everything observed -- and ten seconds of headroom is what
pays for that. Raising this trades margin for fewer alarms and is not worth it.
*/
export const CHUNK_BUDGET_MS = 20_000;

export interface FullRefreshOptions {
  healthSystemIds?: string[];
  trigger?: RunKind;
  deps?: SyncDeps;
}

/**
What one chunk hands the next.

`pending` is the health systems still to walk, `cycleStartedAt` the instant the whole
refresh began (the resume marker against `fhir_sync_state.last_full_at`), and
`runId` plus `state` the one open run row and its counts so far. `runId` is null
only before the first chunk has opened the row.
*/
export interface RefreshJob {
  pending: string[];
  cycleStartedAt: number;
  runId: string | null;
  state: RunStateSnapshot | null;
}

export interface FullRefreshResult {
  summary: RunSummary;
  /** Null when the refresh is done; otherwise what the next chunk needs. */
  job: RefreshJob | null;
}

export interface ChunkOptions extends FullRefreshOptions {
  /** Resume this job rather than starting a refresh. */
  job?: RefreshJob;
  /** Stop between resource types once this much wall clock has gone. */
  budgetMs?: number;
}

/**
Refresh every health system's cached record, start to finish, in this invocation.

Writes one `run_log` row of kind "full" and resolves with its summary. Never
throws. Safe only where the caller has minutes of wall clock -- cron does, a
request's `waitUntil` does not; that path goes through `runner.ts`.
*/
export async function runFullRefresh(
  ctx: Ctx,
  options: FullRefreshOptions = {},
): Promise<RunSummary> {
  const { summary } = await runFullRefreshChunk(ctx, options);
  return summary;
}

/**
One chunk of a refresh: as many (health system, resource type) passes as the budget
allows, then a job describing the rest.

With no `budgetMs` this is `runFullRefresh` and `job` always comes back null.
*/
export async function runFullRefreshChunk(
  ctx: Ctx,
  options: ChunkOptions = {},
): Promise<FullRefreshResult> {
  const deps = options.deps ?? {};
  const repos = makeRepos(ctx);
  const resuming = options.job;
  const cycleStartedAt = resuming?.cycleStartedAt ?? ctx.now();
  // Null until some chunk has opened the run row, which is also the test for "this
  // is the first chunk": the first chunk of a chunked refresh already carries a job,
  // so asking whether `resuming` exists is the wrong question.
  const openRunId = resuming?.runId ?? null;

  let settings: Settings;
  try {
    settings = await getAllSettings(ctx);
  } catch (error) {
    // A chunk of a chunked refresh is the runner's to retry, like any other chunk
    // that fails (`runner.ts`): one bad read must not end a refresh of many chunks.
    if (resuming !== undefined) throw error;
    // Unreadable settings (a decrypt or D1 error) stop the run before it starts,
    // and that has to show up as a failed run, not as nothing at all: recorded on
    // the row and counted for the alert.
    // Not a chunk of anything, so no row is open yet: this opens and closes one.
    const failed = await recordFailure(ctx, options.trigger ?? "full", error);
    await noteRunOutcome(ctx, "refresh", failed.summary.errors, deps);
    return { summary: failed.summary, job: null };
  }
  if (settings.sync_backoff_until !== null && settings.sync_backoff_until > ctx.now()) {
    ctx.log.info("sync.backoff.skip", {
      secondsRemaining: settings.sync_backoff_until - ctx.now(),
      kind: "full",
    });
    // A backoff set between two chunks -- by the hourly sync meeting a 429, say --
    // ends this refresh, and the row an earlier chunk opened has to be closed here.
    // Left open it would be swept half an hour later as `aborted`, which is not
    // what happened: the counts so far are real and the reason is a rate limit.
    if (openRunId === null) return { summary: { ...emptySummary(), backedOff: true }, job: null };
    const stopped = await record(
      ctx,
      options.trigger ?? "full",
      (state) => {
        state.summary.backedOff = true;
        return Promise.resolve();
      },
      { runId: openRunId, state: resuming?.state ?? null },
    );
    return { summary: stopped.summary, job: null };
  }

  const nowMs = deps.nowMs ?? ((): number => Date.now());
  const budget: Budget = {
    startedMs: nowMs(),
    limitMs: options.budgetMs ?? null,
    nowMs,
    processed: 0,
  };
  // Filled in by the callback when the budget runs out mid-refresh, and read after
  // `record` has returned: the run's own state has nowhere to put it.
  const deferred: { pending: string[] | null } = { pending: null };

  const outcome = await record(
    ctx,
    options.trigger ?? "full",
    async (state) => {
      const targets = await syncTargets(repos, resuming?.pending ?? options.healthSystemIds);
      // Only on the chunk that opens the row. A later chunk sees just what is left
      // of `targets`, so counting again there would report one health system for a
      // refresh of three.
      if (openRunId === null) state.summary.healthSystems = targets.length;
      for (const [index, target] of targets.entries()) {
        try {
          const stopped = await refreshHealthSystem(ctx, repos, target, state, deps, {
            cycleStartedAt,
            chunked: resuming !== undefined,
            budget,
          });
          if (stopped) {
            deferred.pending = targets.slice(index).map((remaining) => remaining.healthSystem.id);
            ctx.log.info("refresh.deferred", {
              healthSystemId: target.healthSystem.id,
              pending: deferred.pending.length,
              types: budget.processed,
            });
            break;
          }
          await repos.connections.recordSync(target.connection.id, "full");
          await noteRefreshOutcome(ctx, repos, target.healthSystem.id, cycleStartedAt, deps);
        } catch (error) {
          state.summary.errors.push({
            healthSystemId: target.healthSystem.id,
            code: codeOf(error),
          });
          await noteSyncFailure(
            ctx,
            { healthSystemId: target.healthSystem.id },
            "refresh",
            codeOf(error),
            deps,
          );
          ctx.log.error("refresh.health_system_failed", {
            healthSystemId: target.healthSystem.id,
            ...errorFields(error),
          });
          const limit = rateLimitOf(error);
          if (limit === null) continue;
          await setBackoff(ctx, limit.retryAfterMs);
          state.summary.backedOff = true;
          // Not deferred: a backoff is a decision to stop, not to come back in
          // twenty seconds. The row is closed and the job is dropped.
          return;
        }
      }
      // Not a return value: see `RunState.unfinished`.
      state.unfinished = deferred.pending !== null;
    },
    { runId: openRunId, state: resuming?.state ?? null },
  );
  // A chunk that is coming back has not finished the run, so it says nothing yet.
  if (!outcome.unfinished) await noteRunOutcome(ctx, "refresh", outcome.summary.errors, deps);

  return {
    summary: outcome.summary,
    job:
      outcome.unfinished && deferred.pending !== null
        ? {
            pending: deferred.pending,
            cycleStartedAt,
            runId: outcome.runId,
            state: outcome.state,
          }
        : null,
  };
}

/**
Whether one health system's finished pass counts as a refresh that worked.

`refreshResourceType` never rethrows, so a pass in which every search failed
still comes back as finished: this is the only place that can say it was not
a success. Judged from what the pass itself recorded in `fhir_sync_state`
(rows stamped in this cycle), which is also what makes it right for a chunked
refresh whose types were spread over several invocations.

The line: a pass fails when more of the types it attempted failed than
succeeded. One or two types a vendor rejects every time, with the rest fine,
is a nuisance that `coverage` already reports per type and is not worth a
card; most of the record being unreadable is. A type the organisation does
not offer and a document type past the daily cap were not attempted at all,
so they are on neither side.
*/
async function noteRefreshOutcome(
  ctx: Ctx,
  repos: Repos,
  healthSystemId: string,
  cycleStartedAt: number,
  deps: SyncDeps,
): Promise<void> {
  try {
    const states = await repos.fhirSyncState.listByHealthSystem(healthSystemId);
    // The clinical searches only: the types read by id (Patient, Practitioner,
    // Location, Organization, ...) are recorded ok on every pass, and counting
    // them let a refresh whose every search failed tie the vote and pass.
    const attempted = states.filter(
      (state) =>
        CLINICAL_SEARCH_TYPES.has(state.resourceType) &&
        state.lastFullAt !== null &&
        state.lastFullAt >= cycleStartedAt &&
        state.lastErrorCode !== UNSUPPORTED_ERROR_CODE &&
        state.lastErrorCode !== DOCUMENT_CAP_CODE,
    );
    const failed = attempted.filter((state) => !state.lastOk);
    if (failed.length > attempted.length - failed.length) {
      await noteSyncFailure(ctx, { healthSystemId }, "refresh", commonestCode(failed), deps);
    } else {
      await noteSyncOk(ctx, { healthSystemId }, "refresh", deps);
    }
  } catch (error) {
    // Bookkeeping about a refresh that has already happened: never its failure.
    ctx.log.warn("refresh.outcome_unread", { healthSystemId, ...errorFields(error) });
  }
}

/** The code most of the failed types share, so the alert names the usual cause. */
function commonestCode(failed: readonly { lastErrorCode: string | null }[]): string {
  const counts = new Map<string, number>();
  let best = "internal";
  let bestCount = 0;
  for (const state of failed) {
    const code = state.lastErrorCode ?? "internal";
    const count = (counts.get(code) ?? 0) + 1;
    counts.set(code, count);
    if (count <= bestCount) continue;
    best = code;
    bestCount = count;
  }
  return best;
}

/**
How much wall clock this chunk may still spend.

`processed` is what guarantees forward progress: at least one resource type is
always attempted, so a single slow type can never make a chunk defer everything
and re-arm forever.
*/
interface Budget {
  startedMs: number;
  limitMs: number | null;
  nowMs: () => number;
  processed: number;
}

function budgetSpent(budget: Budget): boolean {
  if (budget.limitMs === null || budget.processed === 0) return false;
  // Named rather than inlined: an early return and a bare comparison are what
  // `unicorn/prefer-ternary` collapses into the ternary the next rule rejects.
  const elapsedMs = budget.nowMs() - budget.startedMs;
  return elapsedMs >= budget.limitMs;
}

/** How this pass resumes and when it must stop. */
interface RefreshPass {
  cycleStartedAt: number;
  /** A chunked run consults `fhir_sync_state` to skip what is already done. */
  chunked: boolean;
  budget: Budget;
}

/**
The resource types this health system has already had refreshed in this cycle.

One query rather than one per entry, and only for a chunked run: an unchunked
refresh has nothing to skip, and asking would make "run it twice in a row"
-- which the tests do, on a fixed clock -- mean "do nothing the second time".
*/
async function completedTypes(
  repos: Repos,
  healthSystemId: string,
  cycleStartedAt: number,
): Promise<ReadonlySet<string>> {
  const states = await repos.fhirSyncState.listByHealthSystem(healthSystemId);
  return new Set(
    states
      .filter((state) => state.lastFullAt !== null && state.lastFullAt >= cycleStartedAt)
      .map((state) => state.resourceType),
  );
}

/**
One registry entry's outcome for one health system: an unsupported search
type is just recorded, a document type past the daily cap is recorded and
skipped, and everything else is actually fetched.
*/
async function processRegistryEntry(
  ctx: Ctx,
  repos: Repos,
  session: { client: FhirClient; patientId: string },
  target: SyncTarget,
  registryEntry: RegistryEntry,
  entry: RegistryEntry | undefined,
  state: RunState,
  documentCap: { reached: boolean },
): Promise<void> {
  const healthSystemId = target.healthSystem.id;
  if (entry === undefined) {
    // Not supported by this organisation's CapabilityStatement: nothing to
    // fetch, just the record that tells `get_sync_status` and the MCP coverage
    // layer this is not a gap.
    await repos.fhirSyncState.record(healthSystemId, registryEntry.resourceType, {
      ok: false,
      errorCode: UNSUPPORTED_ERROR_CODE,
    });
    return;
  }
  if (documentCap.reached && DOCUMENT_TYPES.has(entry.resourceType)) {
    ctx.log.info("refresh.documents.capped", { healthSystemId, resourceType: entry.resourceType });
    await repos.fhirSyncState.record(healthSystemId, entry.resourceType, {
      ok: false,
      errorCode: DOCUMENT_CAP_CODE,
    });
    return;
  }
  await refreshResourceType(ctx, repos, session, target, entry, state, documentCap);
}

/** True when the budget ran out and this health system still has resource types left. */
async function refreshHealthSystem(
  ctx: Ctx,
  repos: Repos,
  target: SyncTarget,
  state: RunState,
  deps: SyncDeps,
  pass: RefreshPass,
): Promise<boolean> {
  const healthSystemId = target.healthSystem.id;
  const done = pass.chunked
    ? await completedTypes(repos, healthSystemId, pass.cycleStartedAt)
    : new Set<string>();
  const session = await getFhirClientFor(ctx, healthSystemId, deps);
  const capabilities = await getCapabilityIndex(
    ctx,
    repos,
    target.healthSystem,
    session.adapter,
    await session.getAccessToken(),
  );
  // A missing CapabilityStatement means "try the whole registry": the alternative
  // is to fetch nothing, and an unsupported search costs one 4122 warning.
  const supported =
    capabilities === null ? [...SEARCH_REGISTRY] : filterSupported(SEARCH_REGISTRY, capabilities);
  const entries = session.adapter.categoryScopedSearches
    ? supported
    : withoutCategoryScope(supported);
  const byType = new Map(entries.map((entry) => [entry.resourceType, entry]));

  // Set once a 4135 is seen, and honoured for the rest of this health system's pass.
  // Deliberately *not* carried across a chunk boundary: the only entry that reads
  // it and is not itself a document type is `Binary`, which is mode "read" and
  // therefore never searched, so a fresh chunk starting with `reached: false`
  // cannot spend any of the daily document quota it would have saved.
  const documentCap = { reached: false };
  // Walked in the registry's own order, not `entries`': a search type dropped by
  // `filterSupported` still gets one budget-respecting step here -- recorded as
  // `unsupported` rather than left with no row at all, so it is told apart from
  // "the refresh has not reached it yet". Only when the CapabilityStatement was
  // actually read: a null `capabilities` means "unknown", not "unsupported", and
  // is left exactly as before -- silently skipped, costing nothing.
  for (const registryEntry of SEARCH_REGISTRY) {
    if (done.has(registryEntry.resourceType)) continue;
    const entry = byType.get(registryEntry.resourceType);
    const unsupported =
      entry === undefined && registryEntry.mode === "search" && capabilities !== null;
    if (entry === undefined && !unsupported) continue;

    if (budgetSpent(pass.budget)) return true;
    pass.budget.processed += 1;
    await processRegistryEntry(
      ctx,
      repos,
      session,
      target,
      registryEntry,
      entry,
      state,
      documentCap,
    );
  }
  return false;
}

/** One (health system, resource type) pass. Failures are recorded, never rethrown. */
async function refreshResourceType(
  ctx: Ctx,
  repos: Repos,
  session: { client: FhirClient; patientId: string },
  target: SyncTarget,
  entry: RegistryEntry,
  state: RunState,
  documentCap: { reached: boolean },
): Promise<void> {
  const healthSystemId = target.healthSystem.id;
  // Set only once the type is fetched, cached and recorded ok; read after the try so
  // that what the actors lookup throws (a rate limit) never rewrites that outcome.
  let fetchedResources: readonly Resource[] = [];
  try {
    const { resources, warnings } = await fetchEntry(ctx, session, entry);
    if (warnings.some((warning) => warning.epicCode === EPIC_DOCUMENT_CAP)) {
      documentCap.reached = true;
    }
    state.summary.warnings += warnings.length;
    for (const warning of warnings) {
      if (warning.epicCode !== null) state.warningCodes.add(warning.epicCode);
    }
    if (resources.length > 0) {
      const report = await repos.fhirCache.upsertMany(
        healthSystemId,
        resources.map((resource) => ({
          ...resource,
          resourceType: resource.resourceType,
          id: resource.id ?? "",
        })),
        FULL_REFRESH_TTL_MS,
      );
      state.summary.resourcesCached += report.written + report.unchanged;
    }
    await repos.fhirSyncState.record(healthSystemId, entry.resourceType, {
      ok: true,
      errorCode: null,
      warnings: countCodes(warnings),
    });
    ctx.log.info("refresh.type", {
      healthSystemId,
      resourceType: entry.resourceType,
      count: resources.length,
      warnings: warnings.length,
    });
    fetchedResources = resources;
  } catch (error) {
    if (epicCodesOf(error).includes(EPIC_DOCUMENT_CAP)) documentCap.reached = true;
    const code = codeOf(error);
    await repos.fhirSyncState.record(healthSystemId, entry.resourceType, {
      ok: false,
      errorCode: code,
    });
    ctx.log.warn("refresh.type_failed", {
      healthSystemId,
      resourceType: entry.resourceType,
      ...errorFields(error),
    });
    // A rate limit is the one failure that must escape this level: it concerns
    // every resource type and every health system, not just this pass.
    if (rateLimitOf(error) !== null) throw error;
  }
  await resolveActors(ctx, repos, session, healthSystemId, fetchedResources, state);
}

/**
Cache the Practitioners the type just fetched names, so a requester, performer or
author gets a name in the MCP's output even when no Encounter points at them.

After the type's own outcome is recorded and never a failure of it: the resources
are already cached, and a name that is not found now is simply a missing name
(one the organisation refused is remembered for a day, the rest are tried again by
the next refresh, which collects the same references from the same resources). The
pace is the one `resolveReferences` already has, 30-day cache included, so a
clinician costs one read per month. Only a rate limit escapes, for the refresh's
backoff.
*/
async function resolveActors(
  ctx: Ctx,
  repos: Repos,
  session: { client: FhirClient },
  healthSystemId: string,
  resources: readonly Resource[],
  state: RunState,
): Promise<void> {
  const references = collectPractitionerReferences(resources);
  if (references.length === 0) return;
  try {
    const resolved = await resolveReferences(
      ctx,
      repos,
      healthSystemId,
      references,
      session.client,
    );
    state.summary.resourcesCached += resolved.read;
    if (resolved.deferred > 0) {
      state.summary.warnings += 1;
      state.warningCodes.add("references_deferred");
    }
  } catch (error) {
    // A rate limit concerns every type and every health system: let the refresh's
    // own backoff see it. Anything else is a name that is missing for now.
    if (rateLimitOf(error) !== null) throw error;
    ctx.log.warn("refresh.refs_failed", { healthSystemId, ...errorFields(error) });
  }
}

/** One parameter set's search, tried once: a result, or the error it threw. */
type SetOutcome = { ok: true; result: SearchResult<Resource> } | { ok: false; error: unknown };

async function runOneSet(
  session: { client: FhirClient; patientId: string },
  resourceType: string,
  params: Record<string, string>,
): Promise<SetOutcome> {
  try {
    return { ok: true, result: await session.client.search(resourceType, params) };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Add resources not already seen (by `resourceType/id`) to `resources`, in place. */
function mergeUnique(resources: Resource[], seen: Set<string>, found: readonly Resource[]): void {
  for (const resource of found) {
    const key = `${resource.resourceType}/${resource.id ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resources.push(resource);
  }
}

/**
Run every parameter set an entry asks for, or read the Patient by id.

An entry with several parameter sets (`byCategory`) runs each independently:
Epic rejecting one category outright (a 400 whose body is a single
OperationOutcome issue, thrown by `assertIssuesUsable` as `upstream_error` --
59109 among the codes observed) must not discard every other category's
results. Before this, one rejected category failed the whole type and cached
nothing, even when the others paged fine -- exactly what happened to CarePlan.
Only that one failure mode is tolerated per set -- an auth failure, a rate
limit or an unavailable upstream is not category-specific, applies to every
set alike, and is left to fail (and, for a rate limit, escape) the whole
entry exactly as it always has.

When every set fails this throws the last failure, so a single-set entry
(everything but the `byCategory` ones) behaves exactly as before: one
failure is the type's failure.
*/
async function fetchEntry(
  ctx: Ctx,
  session: { client: FhirClient; patientId: string },
  entry: RegistryEntry,
): Promise<{ resources: Resource[]; warnings: SearchWarning[] }> {
  if (entry.mode === "read") {
    if (entry.resourceType !== "Patient") return { resources: [], warnings: [] };
    const patient = await session.client.read("Patient", session.patientId);
    return { resources: patient === null ? [] : [patient], warnings: [] };
  }
  const resources: Resource[] = [];
  const warnings: SearchWarning[] = [];
  const seen = new Set<string>();
  const rejectedCategories: string[] = [];
  let succeeded = 0;
  let lastFailure: unknown;
  // `sinceIso` is deliberately omitted: the cache is the owner's whole record.
  // The search itself pages to the end with no ceiling; the only thing that
  // stops it early is a repeated `next` link, which surfaces as a thrown
  // error and is recorded below as this resource type's failure for the day.
  for (const params of entry.params(session.patientId)) {
    const outcome = await runOneSet(session, entry.resourceType, params);
    if (!outcome.ok) {
      if (!isAppError(outcome.error) || outcome.error.code !== "upstream_error")
        throw outcome.error;
      const category = categoryOf(params);
      rejectedCategories.push(category);
      lastFailure = outcome.error;
      // Category and Epic code only -- never the params object, which carries
      // the patient id.
      ctx.log.warn("refresh.category_rejected", {
        resourceType: entry.resourceType,
        category,
        ...errorFields(outcome.error),
      });
      continue;
    }
    succeeded += 1;
    warnings.push(...outcome.result.warnings);
    mergeUnique(resources, seen, outcome.result.resources);
  }
  if (succeeded === 0 && rejectedCategories.length > 0) {
    // Nothing to salvage: fails exactly as a single-set entry always has.
    throw lastFailure;
  }
  for (const category of rejectedCategories) {
    warnings.push({
      resourceType: entry.resourceType,
      severity: "warning",
      code: `${CATEGORY_REJECTED_PREFIX}${category}`,
      epicCode: `${CATEGORY_REJECTED_PREFIX}${category}`,
      diagnostics: null,
    });
  }
  return { resources, warnings };
}

/** Epic numeric codes on an AppError's details, when it carried any. */
function epicCodesOf(error: unknown): string[] {
  if (!isAppError(error)) return [];
  const codes = error.details?.epicCodes;
  return Array.isArray(codes)
    ? codes.filter((code): code is string => typeof code === "string")
    : [];
}

/** Collapse search warnings into the `{code, count}` rows the state table holds. */
function countCodes(warnings: readonly SearchWarning[]): SyncWarning[] {
  const counts = new Map<string, number>();
  for (const warning of warnings) {
    const code = warning.epicCode ?? warning.code;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts].map(([code, count]) => ({ code, count }));
}

async function setBackoff(ctx: Ctx, retryAfterMs: number | undefined): Promise<void> {
  await setSyncBackoff(ctx, backoffUntilSeconds(ctx.now(), retryAfterMs));
  noteCappedRetryAfter(ctx.log, retryAfterMs);
  ctx.log.warn("sync.backoff.set", { kind: "full", retryAfterMs: retryAfterMs ?? null });
}

/**
A stable code for `fhir_sync_state.last_error_code`.

Epic's numeric code is appended when there is one, because "upstream_error"
alone does not distinguish "you are not registered for this" from "the daily
document cap is reached".
*/
function codeOf(error: unknown): string {
  if (!isAppError(error)) return "internal";
  const epic = epicCodesOf(error)[0];
  return epic === undefined ? error.code : `${error.code}:${epic}`;
}
