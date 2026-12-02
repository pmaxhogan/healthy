// The daily full refresh, against real D1.
//
// What is worth proving here is not "it fetches things" but the isolation: a
// resource type the organisation refuses must leave the others cached and one
// recorded failure behind, because that record is how the owner ever finds out a
// scope is missing.

import { beforeEach, describe, expect, it } from "vitest";

import { setSetting } from "../../../src/db/settings.ts";
import { runFullRefresh, runFullRefreshChunk } from "../../../src/sync/full-refresh.ts";

import {
  T0,
  clock,
  encounter,
  fhirServer,
  organization,
  recordingLog,
  referencePool,
  resetSyncDb,
  searchBundle,
  seedConnectedHealthSystem,
  seedSettings,
  stubUpstreams,
  syncCtx,
  syncRepos,
} from "./helpers.ts";

import type { Ctx } from "../../../src/db/client.ts";
import type { FullRefreshResult, RefreshJob } from "../../../src/sync/full-refresh.ts";
import type { FhirServer, Upstreams } from "./helpers.ts";
import type * as fhir4 from "fhir/r4";

beforeEach(resetSyncDb);

const HOST = "fhir.a.example.test";

/** FHIR's own union of resource type names, which the rest resource's `type` is. */
type ResourceTypeName = fhir4.CapabilityStatementRestResource["type"];

/** The resource types this suite asks the organisation to support. */
function searchable(): fhir4.CapabilityStatementRestResource[] {
  const withCategory = (type: ResourceTypeName): fhir4.CapabilityStatementRestResource => ({
    type,
    interaction: [{ code: "read" }, { code: "search-type" }],
    searchParam: [
      { name: "patient", type: "reference" },
      { name: "category", type: "token" },
      { name: "date", type: "date" },
    ],
  });
  const plain = (type: ResourceTypeName): fhir4.CapabilityStatementRestResource => ({
    type,
    interaction: [{ code: "read" }, { code: "search-type" }],
    searchParam: [{ name: "patient", type: "reference" }],
  });
  return [
    withCategory("Condition"),
    withCategory("Observation"),
    withCategory("DocumentReference"),
    plain("Immunization"),
    plain("AllergyIntolerance"),
    { type: "Binary", interaction: [{ code: "read" }] },
  ];
}

function condition(id: string): fhir4.Condition {
  return {
    resourceType: "Condition",
    id,
    subject: { reference: "Patient/patient-a" },
    code: { text: "Test Condition" },
    category: [{ coding: [{ code: "problem-list-item" }] }],
  };
}

function observation(id: string): fhir4.Observation {
  return {
    resourceType: "Observation",
    id,
    status: "final",
    subject: { reference: "Patient/patient-a" },
    code: { text: "Test Observation" },
    category: [{ coding: [{ code: "laboratory" }] }],
    valueQuantity: { value: 1, unit: "mg/dL" },
  };
}

function carePlan(id: string): fhir4.CarePlan {
  return {
    resourceType: "CarePlan",
    id,
    status: "active",
    intent: "plan",
    subject: { reference: "Patient/patient-a" },
  };
}

function immunization(id: string): fhir4.Immunization {
  return {
    resourceType: "Immunization",
    id,
    status: "completed",
    patient: { reference: "Patient/patient-a" },
    vaccineCode: { text: "Test Vaccine" },
    occurrenceDateTime: "2026-01-02",
  };
}

/**
A Bundle whose only entry is an OperationOutcome, as Epic sends for a search
that produced a warning instead of results.
*/
function outcomeBundle(issue: fhir4.OperationOutcomeIssue): fhir4.Bundle {
  const outcome: fhir4.OperationOutcome = { resourceType: "OperationOutcome", issue: [issue] };
  return {
    resourceType: "Bundle",
    type: "searchset",
    entry: [{ search: { mode: "outcome" }, resource: outcome }],
  };
}

/** Epic's daily document-query cap (4135). */
function documentCapBundle(): fhir4.Bundle {
  return outcomeBundle({
    severity: "warning",
    code: "throttled",
    details: { coding: [{ code: "4135" }], text: "document query cap reached" },
  });
}

interface Harness {
  ctx: Ctx;
  time: ReturnType<typeof clock>;
  server: FhirServer;
  upstreams: Upstreams;
  healthSystemId: string;
  lines: string[];
}

async function setup(): Promise<Harness> {
  const time = clock();
  const { log, lines } = recordingLog();
  const ctx = syncCtx({ now: time.now, log });
  const seeded = await seedConnectedHealthSystem(ctx, { host: HOST });
  await seedSettings(ctx);

  const server = fhirServer({ resources: referencePool() });
  server.capability = {
    ...server.capability,
    rest: [
      {
        mode: "server",
        resource: [...(server.capability.rest?.[0]?.resource ?? []), ...searchable()],
      },
    ],
  };
  server.resources.set("Patient/patient-a", {
    resourceType: "Patient",
    id: "patient-a",
    name: [{ family: "Testperson", given: ["Test"] }],
    birthDate: "1990-01-01",
  });
  server.encounters = searchBundle([encounter({ id: "enc-1", start: "2026-06-29T15:30:00Z" })]);
  server.searches.set("Condition", searchBundle([condition("cond-1"), condition("cond-2")]));
  server.searches.set("Observation", searchBundle([observation("obs-1")]));
  server.searches.set("Immunization", searchBundle([immunization("imm-1")]));

  const upstreams = stubUpstreams({ [HOST]: server });
  return { ctx, time, server, upstreams, lines, healthSystemId: seeded.healthSystemId };
}

describe("runFullRefresh", () => {
  it("fills the cache and reports what it cached", async () => {
    const h = await setup();

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    expect(summary.healthSystems).toBe(1);
    expect(summary.errors).toStrictEqual([]);
    expect(summary.resourcesCached).toBeGreaterThanOrEqual(6);

    const cached = await syncRepos(h.ctx).fhirCache.countsByType();
    const counts = new Map(cached.map((row) => [row.resourceType, row.count]));
    expect(counts.get("Patient")).toBe(1);
    expect(counts.get("Encounter")).toBe(1);
    expect(counts.get("Condition")).toBe(2);
    expect(counts.get("Observation")).toBe(1);
    expect(counts.get("Immunization")).toBe(1);
  });

  it("records the outcome per resource type", async () => {
    const h = await setup();

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const states = await syncRepos(h.ctx).fhirSyncState.listByHealthSystem(h.healthSystemId);
    const byType = new Map(states.map((state) => [state.resourceType, state]));
    expect(byType.get("Condition")).toMatchObject({ lastOk: true, lastFullAt: T0 });
    expect(byType.get("Observation")?.lastOk).toBe(true);
    // A type the organisation returned nothing for is still a success: "no rows"
    // is an answer, and it is how the owner tells it apart from a refusal.
    expect(byType.get("AllergyIntolerance")).toMatchObject({ lastOk: true });
  });

  it("records, but never asks for, a resource type the organisation does not expose", async () => {
    const h = await setup();
    const callsBefore = h.server.searchCalls;

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    // Recorded as `unsupported` rather than left with no row at all: a bare
    // absence would read exactly like "the refresh has not reached it yet".
    const states = await syncRepos(h.ctx).fhirSyncState.listByHealthSystem(h.healthSystemId);
    const byType = new Map(states.map((state) => [state.resourceType, state]));
    expect(byType.get("Coverage")).toMatchObject({ lastOk: false, lastErrorCode: "unsupported" });
    expect(byType.get("MedicationRequest")).toMatchObject({
      lastOk: false,
      lastErrorCode: "unsupported",
    });
    // Never actually searched for: the eleven calls the next test counts do not
    // include Coverage or MedicationRequest.
    expect(h.server.searchCalls - callsBefore).toBe(11);
  });

  it("runs one search per category for a category-scoped type", async () => {
    // Epic's patient-facing Condition search returns only the category asked for,
    // so three categories means three searches.
    const h = await setup();
    const before = h.server.searchCalls;

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    // Condition (3) + Observation (4) + DocumentReference (1) + Immunization (1)
    // + AllergyIntolerance (1) + Encounter (1).
    expect(h.server.searchCalls - before).toBe(11);
  });

  it("de-duplicates a resource returned by more than one category search", async () => {
    const h = await setup();
    // The same Condition comes back for every category.
    h.server.searches.set("Condition", searchBundle([condition("cond-dupe")]));

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const counts = await syncRepos(h.ctx).fhirCache.countsByType();
    expect(counts.find((row) => row.resourceType === "Condition")?.count).toBe(1);
  });

  it("searches CarePlan per category, paginates one to the end, dedupes across categories, and tolerates one rejected category", async () => {
    const h = await setup();
    h.server.capability = {
      ...h.server.capability,
      rest: [
        {
          mode: "server",
          resource: [
            ...(h.server.capability.rest?.[0]?.resource ?? []),
            {
              type: "CarePlan",
              interaction: [{ code: "search-type" }],
              searchParam: [
                { name: "patient", type: "reference" },
                { name: "category", type: "token" },
              ],
            },
          ],
        },
      ],
    };
    const page2Url = `https://${HOST}/api/FHIR/R4/CarePlan?patient=patient-a&category=assess-plan&page=2`;
    // assess-plan pages: cp-1 on page one (with a `next` link), cp-2 on page two.
    h.server.categorySearches.set("CarePlan:assess-plan:1", {
      resourceType: "Bundle",
      type: "searchset",
      entry: [{ resource: carePlan("cp-1"), search: { mode: "match" } }],
      link: [{ relation: "next", url: page2Url }],
    });
    h.server.categorySearches.set("CarePlan:assess-plan:2", searchBundle([carePlan("cp-2")]));
    // longitudinal lists cp-1 again -- the same plan under a different category.
    h.server.categorySearches.set("CarePlan:longitudinal:1", searchBundle([carePlan("cp-1")]));
    // encounter is rejected outright: a fatal issue with no benign Epic code.
    h.server.categorySearches.set(
      "CarePlan:encounter:1",
      outcomeBundle({ severity: "error", code: "invalid", diagnostics: "category not supported" }),
    );

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    // The rejected category did not fail the type or the run.
    expect(summary.errors).toStrictEqual([]);
    const counts = await syncRepos(h.ctx).fhirCache.countsByType();
    // cp-1 (from both assess-plan page one and longitudinal) and cp-2 (assess-plan
    // page two), deduped by id to two, not three or four.
    expect(counts.find((row) => row.resourceType === "CarePlan")?.count).toBe(2);

    const states = await syncRepos(h.ctx).fhirSyncState.listByHealthSystem(h.healthSystemId);
    const carePlanState = states.find((state) => state.resourceType === "CarePlan");
    expect(carePlanState?.lastOk).toBe(true);
    expect(carePlanState?.warnings).toContainEqual({
      code: "category_rejected:encounter",
      count: 1,
    });
  });

  it("isolates a failing resource type from the rest", async () => {
    const h = await setup();
    h.server.searches.set(
      "Observation",
      outcomeBundle({
        severity: "error",
        code: "forbidden",
        details: { coding: [{ code: "4118" }], text: "not authorized" },
      }),
    );

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    // The run itself is a success: one resource type is not the record.
    expect(summary.errors).toStrictEqual([]);
    const states = await syncRepos(h.ctx).fhirSyncState.listByHealthSystem(h.healthSystemId);
    const observation_ = states.find((state) => state.resourceType === "Observation");
    expect(observation_?.lastOk).toBe(false);
    expect(observation_?.lastErrorCode).toBe("upstream_auth:4118");
    // Everything else still landed.
    const counts = await syncRepos(h.ctx).fhirCache.countsByType();
    expect(counts.find((row) => row.resourceType === "Condition")?.count).toBe(2);
  });

  it("stops document work for the day when Epic reports its cap", async () => {
    const h = await setup();
    h.server.searches.set("DocumentReference", documentCapBundle());

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const states = await syncRepos(h.ctx).fhirSyncState.listByHealthSystem(h.healthSystemId);
    const binary = states.find((state) => state.resourceType === "Binary");
    expect(binary).toMatchObject({ lastOk: false, lastErrorCode: "epic_4135" });
  });

  it("records the 4135 warning against DocumentReference too", async () => {
    const h = await setup();
    h.server.searches.set("DocumentReference", documentCapBundle());

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    expect(summary.warnings).toBeGreaterThan(0);
    const runs = await syncRepos(h.ctx).runLog.listRecent();
    expect(runs[0]?.summary.warnings).toContain("4135");
  });

  it("writes a run_log row of kind full", async () => {
    const h = await setup();

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const runs = await syncRepos(h.ctx).runLog.listRecent();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: "full", ok: true });
    expect(runs[0]?.summary.resources).toBeGreaterThan(0);
  });

  it("stamps the connection's own full-refresh clock", async () => {
    const h = await setup();

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const connection = await syncRepos(h.ctx).connections.getForHealthSystem(h.healthSystemId);
    expect(connection?.last_full_refresh_at).toBe(T0);
  });

  it("re-caches an unchanged resource without rewriting it", async () => {
    const h = await setup();
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    h.time.advance(86_400);
    const second = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    // Same count, and the TTL moved: `upsertMany` extends rather than rewrites
    // when the plaintext hash is unchanged.
    expect(second.resourcesCached).toBeGreaterThan(0);
    const cached = await syncRepos(h.ctx).fhirCache.get(h.healthSystemId, "Condition", "cond-1");
    expect(cached?.fetchedAt).toBe(T0 + 86_400);
  });

  it("caches a resource whose content changed", async () => {
    const h = await setup();
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
    h.server.searches.set(
      "Condition",
      searchBundle([{ ...condition("cond-1"), code: { text: "Changed" } }, condition("cond-2")]),
    );

    h.time.advance(86_400);
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const cached = await syncRepos(h.ctx).fhirCache.get(h.healthSystemId, "Condition", "cond-1");
    expect((cached?.resource as fhir4.Condition).code?.text).toBe("Changed");
  });

  it("backs off and stops when the organisation returns 429", async () => {
    const h = await setup();
    h.server.encounterStatus = 429;

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    expect(summary.backedOff).toBe(true);
    expect(summary.errors.map((error) => error.healthSystemId)).toStrictEqual([h.healthSystemId]);
  });

  it("skips entirely while a backoff stands", async () => {
    const h = await setup();
    await setSetting(h.ctx, "sync_backoff_until", T0 + 3600);

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    expect(summary.backedOff).toBe(true);
    expect(h.server.searchCalls).toBe(0);
    await expect(syncRepos(h.ctx).runLog.listRecent()).resolves.toStrictEqual([]);
  });

  it("tries the whole registry when the CapabilityStatement cannot be read", async () => {
    // A capability fetch that fails leaves the index null; `getCapabilityIndex`
    // swallows it rather than failing the run, and the refresh falls back to
    // asking for everything -- an unsupported search costs one warning.
    const h = await setup();
    h.server.capabilityStatus = 403;
    h.server.searches.set("Organization", searchBundle([organization("org-9", "Another Example")]));

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const states = await syncRepos(h.ctx).fhirSyncState.listByHealthSystem(h.healthSystemId);
    expect(states.some((state) => state.resourceType === "MedicationRequest")).toBe(true);
    expect(summary.errors).toStrictEqual([]);
  });

  it("asks for nothing when the organisation lists no resource types", async () => {
    // An empty CapabilityStatement is an answer, not a failure: the spec says to
    // skip the types an organisation does not list, and it lists none.
    const h = await setup();
    h.server.capability = { resourceType: "CapabilityStatement" } as fhir4.CapabilityStatement;

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    expect(h.server.searchCalls).toBe(0);
    expect(summary.resourcesCached).toBe(0);
    expect(summary.errors).toStrictEqual([]);
  });
});

const FOUR_HOURS = 4 * 3600;

/** The `alerts.subject` of the harness's health system. */
function subject(h: Harness): string {
  return `health_system:${h.healthSystemId}`;
}

/**
Refuse the appointment search and every clinical search this suite's
organisation supports. What still answers is the handful of reference types
(the patient, organisations, practitioners, locations), so more of the
refresh fails than works.
*/
function refuseMost(h: Harness): void {
  h.server.encounterStatus = 403;
  for (const resource of searchable()) h.server.searchStatus.set(resource.type, 403);
}

// Whether a refresh counts as failing, for the alert that says a sync keeps
// failing (worker/src/sync/alerts.ts). The line is "more of what it attempted
// failed than worked": one type a vendor refuses every time is not a card.
describe("a refresh that keeps failing", () => {
  it("is not one resource type failing while the rest succeed", async () => {
    const h = await setup();
    h.server.searchStatus.set("Observation", 403);

    for (let run = 0; run < 3; run++) {
      if (run > 0) h.time.advance(FOUR_HOURS);
      await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
    }

    const repos = syncRepos(h.ctx);
    const states = await repos.fhirSyncState.listByHealthSystem(h.healthSystemId);
    expect(states.find((state) => state.resourceType === "Observation")?.lastOk).toBe(false);
    await expect(repos.syncFailures.listForSubject(subject(h))).resolves.toStrictEqual([]);
    await expect(repos.alerts.listOpen()).resolves.toStrictEqual([]);
  });

  it("is not the types the organisation does not offer, or documents past the daily cap", async () => {
    const h = await setup();
    h.server.searches.set("DocumentReference", documentCapBundle());

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const repos = syncRepos(h.ctx);
    const states = await repos.fhirSyncState.listByHealthSystem(h.healthSystemId);
    const notOk = states.filter((state) => !state.lastOk);
    // The precondition that makes this a test: counted naively, this healthy
    // refresh has more rows that are not ok than rows that are.
    expect(notOk.length).toBeGreaterThan(states.length - notOk.length);
    expect(new Set(notOk.map((state) => state.lastErrorCode))).toStrictEqual(
      new Set(["unsupported", "epic_4135"]),
    );
    await expect(repos.syncFailures.listForSubject(subject(h))).resolves.toStrictEqual([]);
  });

  it("is most of what it attempted failing, and alerts on the third refresh in a row", async () => {
    const h = await setup();
    refuseMost(h);

    const first = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    // Still not an error on the run: each type's failure is its own row.
    expect(first.errors).toStrictEqual([]);
    const repos = syncRepos(h.ctx);
    await expect(repos.syncFailures.listForSubject(subject(h))).resolves.toMatchObject([
      { check_name: "refresh", failures: 1, last_error_code: "upstream_auth" },
    ]);
    await expect(repos.alerts.listOpen()).resolves.toStrictEqual([]);

    h.time.advance(FOUR_HOURS);
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
    await expect(repos.alerts.listOpen()).resolves.toStrictEqual([]);
    h.time.advance(FOUR_HOURS);
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    await expect(repos.alerts.listOpen()).resolves.toMatchObject([
      { kind: "sync_failing", subject: subject(h), reason_code: "upstream_auth" },
    ]);

    // And a fourth opens nothing more.
    h.time.advance(FOUR_HOURS);
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
    await expect(repos.alerts.listRecent()).resolves.toHaveLength(1);
  });

  it("is most of the clinical searches failing, however many reads by id still answer", async () => {
    const h = await setup();
    // Four of the six searches refused; Patient and the reference types read by
    // id still answer. Counted with the reads, this refresh tied and passed.
    h.server.encounterStatus = 403;
    for (const type of ["Condition", "Observation", "Immunization"]) {
      h.server.searchStatus.set(type, 403);
    }

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const repos = syncRepos(h.ctx);
    const states = await repos.fhirSyncState.listByHealthSystem(h.healthSystemId);
    const okRows = states.filter((state) => state.lastOk).length;
    const failedRows = states.filter(
      (state) => !state.lastOk && state.lastErrorCode === "upstream_auth",
    ).length;
    // The precondition: with every row counted, this refresh does not lose.
    expect(okRows).toBeGreaterThanOrEqual(failedRows);
    await expect(repos.syncFailures.listForSubject(subject(h))).resolves.toMatchObject([
      { check_name: "refresh", failures: 1, last_error_code: "upstream_auth" },
    ]);
  });

  it("closes the alert on the next refresh that mostly works", async () => {
    const h = await setup();
    refuseMost(h);
    for (let run = 0; run < 3; run++) {
      if (run > 0) h.time.advance(FOUR_HOURS);
      await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
    }
    const repos = syncRepos(h.ctx);
    await expect(repos.alerts.listOpen()).resolves.toHaveLength(1);

    h.server.encounterStatus = null;
    h.server.searchStatus.clear();
    // One type still refused: the refresh works again all the same.
    h.server.searchStatus.set("Observation", 403);
    h.time.advance(FOUR_HOURS);
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    await expect(repos.alerts.listOpen()).resolves.toStrictEqual([]);
    await expect(repos.syncFailures.listForSubject(subject(h))).resolves.toStrictEqual([]);
  });

  it("counts a refresh that throws for the health system, by its code", async () => {
    const h = await setup();
    h.server.tokenStatus = 500;
    // Past the seeded token's life, so the refresh has to ask for a new one.
    h.time.advance(2 * 3600);

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    expect(summary.errors).toStrictEqual([
      { healthSystemId: h.healthSystemId, code: "upstream_unavailable" },
    ]);
    await expect(syncRepos(h.ctx).syncFailures.listForSubject(subject(h))).resolves.toMatchObject([
      { check_name: "refresh", failures: 1, last_error_code: "upstream_unavailable" },
    ]);
  });

  it("says nothing about a chunk that is coming back", async () => {
    const h = await setup();
    refuseMost(h);

    const result = await runFullRefreshChunk(h.ctx, {
      deps: oneTypePerChunk(h.upstreams),
      budgetMs: ONE_TYPE_BUDGET_MS,
    });

    expect(result.job).not.toBeNull();
    await expect(syncRepos(h.ctx).syncFailures.listForSubject(subject(h))).resolves.toStrictEqual(
      [],
    );
  });
});

/**
A wall clock that jumps by a fixed step every time it is read.

The budget is measured in milliseconds and `Ctx.now()` is whole seconds, so the
chunk clock is its own injected dep. Stepping it by more than the budget makes
"one resource type per chunk" exact instead of a race against the machine.
*/
function steppedMs(step: number): () => number {
  const state = { at: 0 };
  return () => {
    state.at += step;
    return state.at;
  };
}

/** Deps that make every budget check after the first one report "spent". */
function oneTypePerChunk(upstreams: Upstreams): Upstreams["deps"] {
  return { ...upstreams.deps, nowMs: steppedMs(1000) };
}

const ONE_TYPE_BUDGET_MS = 500;

describe("runFullRefreshChunk", () => {
  it("never asks to be resumed when it was given no budget", async () => {
    const h = await setup();

    const result = await runFullRefreshChunk(h.ctx, { deps: h.upstreams.deps });

    expect(result.job).toBeNull();
    expect(result.summary.errors).toStrictEqual([]);
  });

  it("stops between resource types once the budget is spent, leaving the row open", async () => {
    const h = await setup();

    const result = await runFullRefreshChunk(h.ctx, {
      deps: oneTypePerChunk(h.upstreams),
      budgetMs: ONE_TYPE_BUDGET_MS,
      job: { pending: [h.healthSystemId], cycleStartedAt: T0, runId: null, state: null },
    });

    expect(result.job?.pending).toStrictEqual([h.healthSystemId]);
    const repos = syncRepos(h.ctx);
    // Exactly one (health system, resource type) pass happened: a chunk always makes
    // progress, and a spent budget stops it after the first.
    const states = await repos.fhirSyncState.listByHealthSystem(h.healthSystemId);
    expect(states).toHaveLength(1);
    // The row is deliberately still open, and it is the one the job carries.
    const runs = await repos.runLog.listRecent({ kind: "full" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.finishedAt).toBeNull();
    expect(result.job?.runId).toBe(runs[0]?.id);
    // And the health system is not stamped as refreshed, because it is not.
    const connection = await repos.connections.getForHealthSystem(h.healthSystemId);
    expect(connection?.last_full_refresh_at).toBeNull();
  });

  it("closes the open row when a backoff lands between two chunks", async () => {
    const h = await setup();
    const { job } = await runFullRefreshChunk(h.ctx, {
      deps: oneTypePerChunk(h.upstreams),
      budgetMs: ONE_TYPE_BUDGET_MS,
      job: { pending: [h.healthSystemId], cycleStartedAt: T0, runId: null, state: null },
    });
    if (job === null) throw new Error("the budgeted first chunk should have deferred");

    // Something else -- the hourly sync meeting a 429 -- set a backoff while this
    // refresh was between alarms.
    await setSetting(h.ctx, "sync_backoff_until", T0 + 3600);
    const second = await runFullRefreshChunk(h.ctx, {
      deps: oneTypePerChunk(h.upstreams),
      budgetMs: ONE_TYPE_BUDGET_MS,
      job,
    });

    // The refresh stops, and the row does not sit open waiting to be swept as
    // `aborted` half an hour later: it says what actually happened.
    expect(second.job).toBeNull();
    expect(second.summary.backedOff).toBe(true);
    const runs = await syncRepos(h.ctx).runLog.listRecent({ kind: "full" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.finishedAt).toBe(T0);
    expect(runs[0]?.summary.backedOff).toBe(true);
  });

  it("resumes where it stopped, asking for nothing twice, and closes one run row", async () => {
    const h = await setup();
    const unchunked = h.server.searchCalls;
    let job: RefreshJob = {
      pending: [h.healthSystemId],
      cycleStartedAt: T0,
      runId: null,
      state: null,
    };
    let result: FullRefreshResult;
    let chunks = 0;
    do {
      result = await runFullRefreshChunk(h.ctx, {
        deps: oneTypePerChunk(h.upstreams),
        budgetMs: ONE_TYPE_BUDGET_MS,
        job,
      });
      chunks += 1;
      if (result.job !== null) job = result.job;
    } while (result.job !== null && chunks < 30);

    expect(result.job).toBeNull();
    // More than one chunk, or the budget proved nothing.
    expect(chunks).toBeGreaterThan(1);
    // The resume marker is `fhir_sync_state.last_full_at`, and this is the
    // assertion that it works: eleven searches is what one unchunked refresh of
    // this organisation costs, so nothing was walked twice.
    expect(h.server.searchCalls - unchunked).toBe(11);

    const repos = syncRepos(h.ctx);
    const runs = await repos.runLog.listRecent({ kind: "full" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.finishedAt).toBe(T0);
    expect(runs[0]?.ok).toBe(true);
    // Counts survived every chunk boundary rather than restarting at zero.
    expect(runs[0]?.summary.resources).toBe(result.summary.resourcesCached);
    expect(result.summary.healthSystems).toBe(1);
    const cached = await repos.fhirCache.countsByType();
    const counts = new Map(cached.map((row) => [row.resourceType, row.count]));
    expect(counts.get("Condition")).toBe(2);
    expect(counts.get("Patient")).toBe(1);
    // Only the chunk that finished the health system stamps its clock.
    const connection = await repos.connections.getForHealthSystem(h.healthSystemId);
    expect(connection?.last_full_refresh_at).toBe(T0);
  });
});

/** Adds ServiceRequest to what the organisation exposes, and one order and one note that name clinicians. */
async function setupWithOrders(): Promise<Harness> {
  const h = await setup();
  const rest = h.server.capability.rest?.[0]?.resource ?? [];
  h.server.capability = {
    ...h.server.capability,
    rest: [
      {
        mode: "server",
        resource: [
          ...rest,
          {
            type: "ServiceRequest",
            interaction: [{ code: "read" }, { code: "search-type" }],
            searchParam: [{ name: "patient", type: "reference" }],
          },
        ],
      },
    ],
  };
  h.server.searches.set(
    "ServiceRequest",
    searchBundle([
      {
        resourceType: "ServiceRequest",
        id: "sr-1",
        status: "active",
        intent: "order",
        subject: { reference: "Patient/patient-a" },
        code: { text: "Synthetic referral" },
        authoredOn: "2026-11-20T14:05:00Z",
        // Never on an Encounter: only this pass can give them a name.
        requester: { reference: "Practitioner/prac-1" },
        performer: [{ reference: "Practitioner/prac-2" }],
      },
    ]),
  );
  h.server.searches.set(
    "DocumentReference",
    searchBundle([
      {
        resourceType: "DocumentReference",
        id: "doc-1",
        status: "current",
        content: [{ attachment: { url: "Binary/b1" } }],
        author: [{ reference: "Practitioner/prac-2" }, { reference: "Practitioner/gone" }],
      },
    ]),
  );
  return h;
}

describe("resolving the clinicians that orders and documents name", () => {
  it("caches each named Practitioner once, so the order and the note get a name", async () => {
    const h = await setupWithOrders();

    const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    expect(summary.errors).toStrictEqual([]);
    const repos = syncRepos(h.ctx);
    expect(await repos.fhirCache.get(h.healthSystemId, "Practitioner", "prac-1")).not.toBeNull();
    expect(await repos.fhirCache.get(h.healthSystemId, "Practitioner", "prac-2")).not.toBeNull();
    // The Patient, then prac-1 and prac-2 (named twice, read once) and the "gone" miss.
    expect(h.server.readCalls).toBe(4);
  });

  it("treats a clinician the organisation will not return as a missing name, not a failure", async () => {
    const h = await setupWithOrders();

    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });

    const states = await syncRepos(h.ctx).fhirSyncState.listByHealthSystem(h.healthSystemId);
    const byType = new Map(states.map((state) => [state.resourceType, state]));
    expect(byType.get("ServiceRequest")).toMatchObject({ lastOk: true, lastErrorCode: null });
    expect(byType.get("DocumentReference")).toMatchObject({ lastOk: true, lastErrorCode: null });
    expect(
      await syncRepos(h.ctx).fhirCache.get(h.healthSystemId, "Practitioner", "gone"),
    ).toBeNull();
  });

  it("reads a cached clinician again only for the ones it never got, and not one refused today", async () => {
    const h = await setupWithOrders();
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
    const afterFirst = h.server.readCalls;

    h.time.advance(4 * 3600);
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
    // The Patient is read every run; prac-1 and prac-2 come from the 30-day cache and
    // "gone", which the organisation refused, is remembered for a day.
    expect(h.server.readCalls - afterFirst).toBe(1);

    h.time.advance(24 * 3600);
    const afterSecond = h.server.readCalls;
    await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
    // A day on, the refusal is asked about again.
    expect(h.server.readCalls - afterSecond).toBe(2);
  });
});
