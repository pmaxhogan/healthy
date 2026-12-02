// The change registry, end to end in real workerd and real D1: the full refresh
// and the portal repos write it in the same batches as the caches they fill,
// and `get_changes` reads it back through the real tool deps.
//
// What this proves is the promise to a stateless daily assistant: a change is
// reported once, at the time the sync detected it, whatever its clinical date,
// however long the sync was down -- and nothing already there is reported as
// new: not at first sync, not after the cache expired, not after a reconnect.
//
// Every resource, message and visit here is synthetic.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { decideChanges } from "../../../src/db/change-decisions.ts";
import { makeToolDeps } from "../../../src/mcp/deps-d1.ts";
import { registerTools } from "../../../src/mcp/tools/index.ts";
import { runFullRefresh } from "../../../src/sync/full-refresh.ts";

import {
  T0,
  clock,
  fhirServer,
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
import type { CacheableResource } from "../../../src/db/repos/fhir-cache.ts";
import type { PlannedItems } from "../../../src/db/repos/portal-page-items.ts";
import type {
  PageGap,
  PageLoad,
  PortalDocument,
  PortalDocumentsLoad,
  PortalOrder,
  PortalReferral,
  PortalThread,
  PortalVisit,
} from "../../../src/ehr/mychart/index.ts";
import type { FhirServer, Upstreams } from "./helpers.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type * as fhir4 from "fhir/r4";

beforeEach(resetSyncDb);

const HOST = "fhir.a.example.test";
const DAY = 86_400;

type ResourceTypeName = fhir4.CapabilityStatementRestResource["type"];

function searchable(): fhir4.CapabilityStatementRestResource[] {
  const withCategory = (type: ResourceTypeName): fhir4.CapabilityStatementRestResource => ({
    type,
    interaction: [{ code: "read" }, { code: "search-type" }],
    searchParam: [
      { name: "patient", type: "reference" },
      { name: "category", type: "token" },
    ],
  });
  return [withCategory("Condition"), withCategory("Observation")];
}

function condition(id: string, text: string, recorded: string): fhir4.Condition {
  return {
    resourceType: "Condition",
    id,
    subject: { reference: "Patient/patient-a" },
    clinicalStatus: { coding: [{ code: "active" }] },
    code: { text },
    category: [{ coding: [{ code: "problem-list-item" }] }],
    recordedDate: recorded,
  };
}

function observation(status: fhir4.Observation["status"], updated: string): fhir4.Observation {
  return {
    resourceType: "Observation",
    id: "obs-1",
    meta: { lastUpdated: updated },
    status,
    subject: { reference: "Patient/patient-a" },
    code: { text: "Example analyte" },
    category: [{ coding: [{ code: "laboratory" }] }],
    valueQuantity: { value: 1, unit: "mg/dL" },
    effectiveDateTime: "2026-05-01T00:00:00Z",
  };
}

interface Harness {
  ctx: Ctx;
  time: ReturnType<typeof clock>;
  server: FhirServer;
  upstreams: Upstreams;
  healthSystemId: string;
}

async function setup(): Promise<Harness> {
  const time = clock();
  const ctx = syncCtx({ now: time.now });
  // A token good for the whole test, outages included.
  const seeded = await seedConnectedHealthSystem(ctx, { host: HOST, accessTtlSeconds: 60 * DAY });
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
  });
  setConditions(server, [condition("cond-1", "Example condition one", "2026-01-01")]);
  server.searches.set(
    "Observation",
    searchBundle([observation("preliminary", "2026-05-02T00:00:00Z")]),
  );
  return {
    ctx,
    time,
    server,
    upstreams: stubUpstreams({ [HOST]: server }),
    healthSystemId: seeded.healthSystemId,
  };
}

function setConditions(server: FhirServer, conditions: fhir4.Condition[]): void {
  server.searches.set("Condition", searchBundle(conditions));
}

async function refresh(h: Harness): Promise<void> {
  const summary = await runFullRefresh(h.ctx, { deps: h.upstreams.deps });
  expect(summary.errors).toStrictEqual([]);
}

interface ChangeRow {
  seq: number;
  at: number;
  item_type: string;
  kind: string;
  status: string | null;
  previous_status: string | null;
}

async function changeRows(): Promise<ChangeRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT seq, at, item_type, kind, status, previous_status FROM item_changes ORDER BY seq",
  ).all<ChangeRow>();
  return results;
}

/** A client over the real tool deps, reading the same D1 at the harness's clock. */
async function connect(h: Harness): Promise<Client> {
  const server = new McpServer({ name: "Healthy", version: "test" });
  registerTools(
    server,
    makeToolDeps({
      env: h.ctx.env,
      caller: { clientId: "client-int", grantId: "grant-int" },
      now: h.time.now,
    }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown> & { items: Record<string, unknown>[]; warnings: string[] }> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  return JSON.parse(first?.type === "text" ? first.text : "{}") as Record<string, unknown> & {
    items: Record<string, unknown>[];
    warnings: string[];
  };
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

describe("the full refresh and the change registry", () => {
  it("treats the first pass as the baseline: registered, no first-seen time, nothing reported", async () => {
    const h = await setup();
    await refresh(h);

    expect(await changeRows()).toStrictEqual([]);
    const { results } = await env.DB.prepare(
      "SELECT item_type, first_seen_at FROM item_registry WHERE item_type IN ('Condition', 'Observation')",
    ).all<{ item_type: string; first_seen_at: number | null }>();
    expect(results).toHaveLength(2);
    expect(results.every((row) => row.first_seen_at === null)).toBe(true);

    const client = await connect(h);
    const conditions = await call(client, "get_conditions");
    expect(conditions.items[0]).toMatchObject({ firstSeenAt: null, lastChangedAt: null });
    const coverage = conditions.coverage as { resourceType: string; trackingSince: unknown }[];
    expect(coverage.find((entry) => entry.resourceType === "Condition")?.trackingSince).toBe(
      iso(T0),
    );
  });

  it("reports a new resource and a status change once each, and an unchanged pass not at all", async () => {
    const h = await setup();
    await refresh(h);

    h.time.advance(4 * 3600);
    setConditions(h.server, [
      condition("cond-1", "Example condition one", "2026-01-01"),
      condition("cond-2", "Example condition two", "2026-02-01"),
    ]);
    // The organisation also rewrote meta.lastUpdated on the unchanged condition's
    // neighbour; only its status moved.
    h.server.searches.set(
      "Observation",
      searchBundle([observation("final", "2026-06-20T00:00:00Z")]),
    );
    await refresh(h);
    const detected = h.time.now();

    expect(await changeRows()).toMatchObject([
      { item_type: "Condition", kind: "new", status: "active", at: detected },
      {
        item_type: "Observation",
        kind: "status_changed",
        status: "final",
        previous_status: "preliminary",
        at: detected,
      },
    ]);

    // Again, with only meta.lastUpdated moving: nothing.
    h.time.advance(4 * 3600);
    h.server.searches.set(
      "Observation",
      searchBundle([observation("final", "2026-06-29T00:00:00Z")]),
    );
    await refresh(h);
    expect(await changeRows()).toHaveLength(2);

    const client = await connect(h);
    const conditions = await call(client, "get_conditions");
    const byId = new Map(conditions.items.map((item) => [item.id, item]));
    expect(byId.get("cond-1")).toMatchObject({ firstSeenAt: null, lastChangedAt: null });
    expect(byId.get("cond-2")).toMatchObject({
      firstSeenAt: iso(detected),
      lastChangedAt: iso(detected),
    });
  });

  it("survives an outage longer than the cache: nothing old is new, and a late arrival is dated by detection", async () => {
    const h = await setup();
    await refresh(h);

    // Ten days with no sync: the eight-day cache expires and is purged.
    h.time.advance(10 * DAY);
    expect(await syncRepos(h.ctx).fhirCache.purgeExpired()).toBeGreaterThan(0);
    // Meanwhile a condition dated weeks ago appeared upstream.
    setConditions(h.server, [
      condition("cond-1", "Example condition one", "2026-01-01"),
      condition("cond-late", "Example late arrival", "2026-05-15"),
    ]);
    await refresh(h);
    const detected = h.time.now();

    expect(await changeRows()).toMatchObject([
      { item_type: "Condition", kind: "new", at: detected },
    ]);

    const client = await connect(h);
    const answer = await call(client, "get_changes", { since: iso(detected - 3600) });
    expect(answer.items).toHaveLength(1);
    expect(answer.items[0]).toMatchObject({
      type: "Condition",
      id: "cond-late",
      label: "Example late arrival",
      kind: "new",
      at: iso(detected),
      firstSeenAt: iso(detected),
      tool: "get_conditions",
      found: true,
    });
  });

  it("does not flood after a disconnect and reconnect", async () => {
    const h = await setup();
    await refresh(h);

    await syncRepos(h.ctx).fhirCache.clearHealthSystem(h.healthSystemId);
    h.time.advance(DAY);
    await refresh(h);

    expect(await changeRows()).toStrictEqual([]);
  });

  it("hides a change from a caller whose policy denies its item", async () => {
    const h = await setup();
    await refresh(h);
    h.time.advance(3600);
    setConditions(h.server, [
      condition("cond-1", "Example condition one", "2026-01-01"),
      condition("cond-2", "Example condition two", "2026-02-01"),
    ]);
    await refresh(h);

    await syncRepos(h.ctx).mcpPolicy.add("resource", "Condition");
    const client = await connect(h);
    const answer = await call(client, "get_changes", { since: iso(T0) });

    expect(answer.items).toStrictEqual([]);
    expect(JSON.stringify(answer)).not.toContain("Example condition two");
  });
});

function thread(subject: string, messages: PortalThread["messages"]): PortalThread {
  return { subject, folder: "conversations", external: false, practitioners: [], messages };
}

function msg(sent: string, body: string, unread?: boolean): PortalThread["messages"][number] {
  return {
    sent,
    role: "practitioner",
    body,
    attachments: [],
    ...(unread !== undefined && { unread }),
  };
}

function visit(csn: string, status: PortalVisit["status"]): PortalVisit {
  return {
    csn,
    start: "2026-07-20T15:00:00Z",
    timeZone: "UTC",
    visitType: "Example visit",
    isVideo: false,
    status,
  };
}

describe("the portal repos and the change registry", () => {
  it("reports a new thread, a reply, an unread flip, a removal and a return, once each", async () => {
    const h = await setup();
    const repos = syncRepos(h.ctx);
    const first = msg("2026-06-01T10:00:00Z", "First invented message.", false);
    const complete = { complete: true };

    // Baseline.
    await repos.portalMessages.record(h.healthSystemId, [thread("Subject A", [first])], complete);
    expect(await changeRows()).toStrictEqual([]);

    // A new thread of two messages: one new_thread. A reply in the old one: one new_message.
    h.time.advance(3600);
    const reply = msg("2026-06-02T10:00:00Z", "An invented reply.", true);
    const fresh = [
      msg("2026-06-02T11:00:00Z", "New thread, first.", true),
      msg("2026-06-02T12:00:00Z", "New thread, second.", true),
    ];
    await repos.portalMessages.record(
      h.healthSystemId,
      [thread("Subject A", [first, reply]), thread("Subject B", fresh)],
      complete,
    );
    const afterGrowth = await changeRows();
    expect(afterGrowth.map((row) => [row.kind, row.status])).toStrictEqual([
      ["new_message", "unread"],
      ["new_thread", "unread"],
    ]);

    // The first message read -> unread: now_unread. Thread B no longer listed: no_longer_listed.
    h.time.advance(3600);
    const unreadAgain = { ...first, unread: true };
    await repos.portalMessages.record(
      h.healthSystemId,
      [thread("Subject A", [unreadAgain, reply])],
      complete,
    );
    // Thread B back: reappeared.
    h.time.advance(3600);
    await repos.portalMessages.record(
      h.healthSystemId,
      [thread("Subject A", [unreadAgain, reply]), thread("Subject B", fresh)],
      complete,
    );
    // An identical read: nothing.
    await repos.portalMessages.record(
      h.healthSystemId,
      [thread("Subject A", [unreadAgain, reply]), thread("Subject B", fresh)],
      complete,
    );

    const afterFlips = await changeRows();
    expect(afterFlips.slice(2).map((row) => row.kind)).toStrictEqual([
      "now_unread",
      "no_longer_listed",
      "no_longer_listed",
      "reappeared",
      "reappeared",
    ]);

    const client = await connect(h);
    const answer = await call(client, "get_changes", {
      since: iso(T0),
      kinds: ["new_thread"],
    });
    expect(answer.items).toHaveLength(1);
    expect(answer.items[0]).toMatchObject({
      type: "portal_message",
      label: "Subject B",
      tool: "get_messages",
      status: "unread",
    });
    const threads = await call(client, "get_messages");
    const subjectA = threads.items.find((item) => item.subject === "Subject A");
    // The thread was there at baseline; its reply came later.
    expect(subjectA).toMatchObject({ firstSeenAt: null });
    expect(subjectA?.lastChangedAt).toBe(iso(T0 + 7200));
  });

  it("reports a new visit and a status change, and keeps the first sighting", async () => {
    const h = await setup();
    const repos = syncRepos(h.ctx);
    const complete = { complete: true };

    await repos.portalVisits.record(h.healthSystemId, [visit("v-1", "scheduled")], complete);
    h.time.advance(3600);
    await repos.portalVisits.record(
      h.healthSystemId,
      [visit("v-1", "canceled"), visit("v-2", "scheduled")],
      complete,
    );

    const visitRows = await changeRows();
    expect(visitRows.map((row) => [row.kind, row.status, row.previous_status])).toStrictEqual([
      ["status_changed", "canceled", "scheduled"],
      ["new", "scheduled", null],
    ]);

    const client = await connect(h);
    const answer = await call(client, "get_changes", { since: iso(T0), types: ["portal_visit"] });
    expect(answer.items.map((item) => [item.kind, item.label, item.tool])).toStrictEqual([
      ["status_changed", "Example visit", "get_appointments"],
      ["new", "Example visit", "get_appointments"],
    ]);
  });
});

describe("get_changes cursor over real D1", () => {
  it("hands every change over exactly once, page by page", async () => {
    const h = await setup();
    await refresh(h);
    h.time.advance(3600);
    setConditions(h.server, [
      condition("cond-1", "Example condition one", "2026-01-01"),
      condition("cond-2", "Example condition two", "2026-02-01"),
      condition("cond-3", "Example condition three", "2026-02-02"),
    ]);
    h.server.searches.set(
      "Observation",
      searchBundle([observation("final", "2026-05-02T00:00:00Z")]),
    );
    await refresh(h);
    expect(await changeRows()).toHaveLength(3);

    const client = await connect(h);
    const seen: unknown[] = [];
    let answer = await call(client, "get_changes", { since: iso(T0), limit: 1 });
    for (let page = 0; page < 10 && answer.items.length > 0; page++) {
      seen.push(...answer.items.map((item) => item.changeId));
      answer = await call(client, "get_changes", { cursor: answer.cursor, limit: 1 });
    }
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });
});

/** Migration 0023's INSERTs, with its wall clock replaced by the harness's. */
function seedingStatements(now: number): string[] {
  const migration = env.TEST_MIGRATIONS.find((entry) => entry.name.startsWith("0023_"));
  if (migration === undefined) throw new Error("migration 0023 is missing");
  return migration.queries
    .map((query) => query.replaceAll(/--[^\n]*/gu, "").trim())
    .filter((query) => query.startsWith("INSERT OR IGNORE"))
    .map((query) => query.split("CAST(strftime('%s', 'now') AS INTEGER)").join(String(now)));
}

/** Forget the registry, as before 0023, and run its seeding at the harness's clock. */
async function reseed(h: Harness): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM item_changes"),
    env.DB.prepare("DELETE FROM item_registry"),
    env.DB.prepare("DELETE FROM item_tracking"),
  ]);
  for (const query of seedingStatements(h.time.now())) await env.DB.prepare(query).run();
}

async function trackedTypes(healthSystemId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT item_type FROM item_tracking WHERE health_system_id = ? ORDER BY item_type",
  )
    .bind(healthSystemId)
    .all<{ item_type: string }>();
  return results.map((row) => row.item_type);
}

describe("migration 0023's seeding", () => {
  it("registers what is cached as the baseline, so the next refresh reports nothing", async () => {
    const h = await setup();
    await refresh(h);
    h.time.advance(3600);
    await reseed(h);

    expect(await trackedTypes(h.healthSystemId)).toEqual(
      expect.arrayContaining(["Condition", "Observation", "Patient"]),
    );
    h.time.advance(3600);
    await refresh(h);

    expect(await changeRows()).toStrictEqual([]);
  });

  it("leaves a health system whose cache is gone in baseline, so it does not flood", async () => {
    const h = await setup();
    await refresh(h);
    // Disconnected before the migration: the cache is cleared, the sync state is not.
    await syncRepos(h.ctx).fhirCache.clearHealthSystem(h.healthSystemId);
    h.time.advance(3600);
    await reseed(h);

    expect(await trackedTypes(h.healthSystemId)).toStrictEqual([]);
    h.time.advance(3600);
    await refresh(h);

    expect(await changeRows()).toStrictEqual([]);
    expect(await trackedTypes(h.healthSystemId)).toEqual(expect.arrayContaining(["Condition"]));
  });

  it("leaves a cache an outage let expire in baseline too", async () => {
    const h = await setup();
    await refresh(h);
    h.time.advance(10 * DAY);
    await reseed(h);

    expect(await trackedTypes(h.healthSystemId)).toStrictEqual([]);
  });
});

async function tableCount(table: string, healthSystemId: string): Promise<number> {
  // The table name comes from this file's own literals.
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE health_system_id = ?`)
    .bind(healthSystemId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

function plainThread(subject: string, messages: PortalThread["messages"]): PortalThread {
  return { subject, folder: "conversations", external: false, practitioners: [], messages };
}

function plainMessage(sent: string, body: string): PortalThread["messages"][number] {
  return { sent, role: "practitioner", body, attachments: [], unread: false };
}

describe("where a baseline may end", () => {
  const first = plainThread("Subject A", [plainMessage("2026-06-01T10:00:00Z", "One.")]);
  const second = plainThread("Subject B", [plainMessage("2026-06-01T11:00:00Z", "Two.")]);

  it("starts message tracking on a read whose only gaps are the standing kind", async () => {
    const h = await setup();
    const repos = syncRepos(h.ctx);
    await repos.portalMessages.record(h.healthSystemId, [first], {
      complete: false,
      gaps: [{ folder: "conversations", reason: "external_org_unsummarised", count: 1 }],
    });

    expect(await trackedTypes(h.healthSystemId)).toStrictEqual(["portal_message"]);
  });

  it("does not on a read that failed to parse part of the inbox, so the rest is not new later", async () => {
    const h = await setup();
    const repos = syncRepos(h.ctx);
    await repos.portalMessages.record(h.healthSystemId, [first], {
      complete: false,
      gaps: [{ folder: "conversations", reason: "thread_unparsed", count: 1 }],
    });
    expect(await trackedTypes(h.healthSystemId)).toStrictEqual([]);

    // The next read parses everything: still the baseline, so nothing is new.
    h.time.advance(3600);
    await repos.portalMessages.record(h.healthSystemId, [first, second], { complete: true });

    expect(await changeRows()).toStrictEqual([]);
    expect(await trackedTypes(h.healthSystemId)).toStrictEqual(["portal_message"]);
  });

  it("does not start FHIR tracking on a pass the document cap cut short, but does past a refused category", async () => {
    const h = await setup();
    const repos = syncRepos(h.ctx);
    await repos.fhirSyncState.record(h.healthSystemId, "DocumentReference", {
      ok: true,
      warnings: [{ code: "4135", count: 1 }],
    });
    await repos.fhirSyncState.record(h.healthSystemId, "CarePlan", {
      ok: true,
      warnings: [{ code: "category_rejected:assess-plan", count: 1 }],
    });

    expect(await trackedTypes(h.healthSystemId)).toStrictEqual(["CarePlan"]);
  });
});

describe("overlapping passes", () => {
  it("log one change when two passes read the same state and both commit", async () => {
    const h = await setup();
    await refresh(h);
    const repos = syncRepos(h.ctx);
    const conditions = [
      condition("cond-1", "Example condition one", "2026-01-01"),
      condition("cond-2", "Example condition two", "2026-02-01"),
    ].map((resource) => ({ ...resource, id: resource.id ?? "" }));
    h.time.advance(3600);
    // Both passes read the registry before either commits.
    await Promise.all([
      repos.fhirCache.upsertMany(h.healthSystemId, conditions, 8 * DAY * 1000),
      repos.fhirCache.upsertMany(h.healthSystemId, conditions, 8 * DAY * 1000),
    ]);

    const logged = await changeRows();
    expect(logged.map((row) => row.kind)).toStrictEqual(["new"]);
  });

  it("log one status change, and never a backwards one, when the slower pass commits second", async () => {
    const h = await setup();
    await refresh(h);
    const repos = syncRepos(h.ctx);
    const state = await repos.itemChanges.readState(h.healthSystemId, ["portal_visit"]);
    // Two passes decided from the same state: the item is new to both.
    const [decision] = decideChanges({ ...state, tracked: new Set(["portal_visit"]) }, [
      { type: "portal_visit", key: "v-race", status: "scheduled", digest: null },
    ]);
    if (decision === undefined) throw new Error("a decision");
    const now = h.time.now();
    await env.DB.batch(repos.itemChanges.statementsFor(h.healthSystemId, decision, now));
    await env.DB.batch(repos.itemChanges.statementsFor(h.healthSystemId, decision, now));
    const logged = await changeRows();
    expect(logged.map((row) => row.kind)).toStrictEqual(["new"]);

    // Two passes that both read "scheduled": one says canceled, one (stale) says arrived.
    const read = await repos.itemChanges.readState(h.healthSystemId, ["portal_visit"]);
    const tracked = { ...read, tracked: new Set(["portal_visit"]) };
    const [cancel] = decideChanges(tracked, [
      { type: "portal_visit", key: "v-race", status: "canceled", digest: null },
    ]);
    const [stale] = decideChanges(tracked, [
      { type: "portal_visit", key: "v-race", status: "arrived", digest: null },
    ]);
    if (cancel === undefined || stale === undefined) throw new Error("two decisions");
    await env.DB.batch(repos.itemChanges.statementsFor(h.healthSystemId, cancel, now));
    await env.DB.batch(repos.itemChanges.statementsFor(h.healthSystemId, stale, now));

    const raced = await changeRows();
    expect(raced.map((row) => [row.kind, row.status])).toStrictEqual([
      ["new", "scheduled"],
      ["status_changed", "canceled"],
    ]);
  });
});

describe("a raced reappearance", () => {
  it("logs once and leaves the registry as the first pass wrote it", async () => {
    const h = await setup();
    const repos = syncRepos(h.ctx);
    const visit: PortalVisit = {
      csn: "v-back",
      start: "2026-07-20T15:00:00Z",
      timeZone: "UTC",
      visitType: "Example visit",
      isVideo: false,
      local: true,
      status: "scheduled",
    };
    await repos.portalVisits.record(h.healthSystemId, [visit], { complete: true });
    // Two complete reads without it while it is still ahead: no longer listed.
    for (let read = 0; read < 2; read += 1) {
      h.time.advance(3600);
      await repos.portalVisits.record(h.healthSystemId, [], { complete: true });
    }
    h.time.advance(3600);
    // Both passes read the registry while the source row is still missing...
    await Promise.all([
      repos.portalVisits.record(h.healthSystemId, [visit], { complete: true }),
      repos.portalVisits.record(h.healthSystemId, [visit], { complete: true }),
    ]);
    const firstBack = h.time.now();

    const logged = await changeRows();
    expect(logged.map((row) => row.kind)).toStrictEqual(["no_longer_listed", "reappeared"]);
    const row = await env.DB.prepare(
      "SELECT last_changed_at FROM item_registry WHERE health_system_id = ? AND item_type = 'portal_visit'",
    )
      .bind(h.healthSystemId)
      .first<{ last_changed_at: number }>();
    expect(row?.last_changed_at).toBe(firstBack);
  });

  it("does not move last_changed_at for the pass that lost", async () => {
    const h = await setup();
    const repos = syncRepos(h.ctx);
    const visit: PortalVisit = {
      csn: "v-lost",
      start: "2026-07-20T15:00:00Z",
      timeZone: "UTC",
      visitType: "Example visit",
      isVideo: false,
      local: true,
      status: "scheduled",
    };
    await repos.portalVisits.record(h.healthSystemId, [visit], { complete: true });
    for (let read = 0; read < 2; read += 1) {
      h.time.advance(3600);
      await repos.portalVisits.record(h.healthSystemId, [], { complete: true });
    }
    const read = await repos.itemChanges.readState(h.healthSystemId, ["portal_visit"]);
    const [entry] = read.entries.keys();
    if (entry === undefined) throw new Error("a registry row");
    const key = entry.split("\u{0}", 2)[1] ?? "";
    const [decision] = decideChanges(read, [
      { type: "portal_visit", key, status: "scheduled", digest: null, reappeared: true },
    ]);
    if (decision === undefined) throw new Error("a decision");
    const listing = { table: "portal_visits", keyColumn: "csn" } as const;

    // The first pass logs, writes the registry, and restores the source row...
    h.time.advance(3600);
    const first = h.time.now();
    await env.DB.batch([
      ...repos.itemChanges.statementsFor(h.healthSystemId, decision, first, listing),
      env.DB.prepare(
        "UPDATE portal_visits SET state = 'active', missing_since = NULL WHERE health_system_id = ? AND csn = ?",
      ).bind(h.healthSystemId, key),
    ]);
    // ...and the second, decided from the same read, writes nothing at all.
    h.time.advance(3600);
    await env.DB.batch(
      repos.itemChanges.statementsFor(h.healthSystemId, decision, h.time.now(), listing),
    );

    const logged = await changeRows();
    expect(logged.map((row) => row.kind)).toStrictEqual(["no_longer_listed", "reappeared"]);
    const row = await env.DB.prepare(
      "SELECT last_changed_at FROM item_registry WHERE health_system_id = ? AND item_key = ?",
    )
      .bind(h.healthSystemId, key)
      .first<{ last_changed_at: number }>();
    expect(row?.last_changed_at).toBe(first);
  });
});

describe("the registry's lifetime", () => {
  it("survives a reconnect that clears the sync state as well as the cache", async () => {
    const h = await setup();
    await refresh(h);
    await syncRepos(h.ctx).fhirCache.clearHealthSystem(h.healthSystemId);
    await env.DB.prepare("DELETE FROM fhir_sync_state WHERE health_system_id = ?")
      .bind(h.healthSystemId)
      .run();
    h.time.advance(DAY);
    await refresh(h);

    expect(await changeRows()).toStrictEqual([]);
  });

  it("goes with its health system when that is deleted", async () => {
    const h = await setup();
    await refresh(h);
    h.time.advance(3600);
    setConditions(h.server, [
      condition("cond-1", "Example condition one", "2026-01-01"),
      condition("cond-2", "Example condition two", "2026-02-01"),
    ]);
    await refresh(h);
    for (const table of ["item_registry", "item_changes", "item_tracking"]) {
      expect(await tableCount(table, h.healthSystemId), table).toBeGreaterThan(0);
    }

    await env.DB.prepare("DELETE FROM health_systems WHERE id = ?").bind(h.healthSystemId).run();

    for (const table of ["item_registry", "item_changes", "item_tracking"]) {
      expect(await tableCount(table, h.healthSystemId), table).toBe(0);
    }
  });
});

describe("get_changes across a commit between pages", () => {
  it("hands over a change detected mid-walk exactly once", async () => {
    const h = await setup();
    await refresh(h);
    h.time.advance(3600);
    setConditions(h.server, [
      condition("cond-1", "Example condition one", "2026-01-01"),
      condition("cond-2", "Example condition two", "2026-02-01"),
      condition("cond-3", "Example condition three", "2026-02-02"),
    ]);
    await refresh(h);

    const client = await connect(h);
    const seen: unknown[] = [];
    const firstPage = await call(client, "get_changes", { since: iso(T0), limit: 1 });
    seen.push(...firstPage.items.map((item) => item.changeId));

    // A refresh commits a new change between the two pages.
    h.time.advance(3600);
    setConditions(h.server, [
      condition("cond-1", "Example condition one", "2026-01-01"),
      condition("cond-2", "Example condition two", "2026-02-01"),
      condition("cond-3", "Example condition three", "2026-02-02"),
      condition("cond-4", "Example condition four", "2026-02-03"),
    ]);
    await refresh(h);

    let page = await call(client, "get_changes", { cursor: firstPage.cursor, limit: 1 });
    for (let step = 0; step < 10 && page.items.length > 0; step++) {
      seen.push(...page.items.map((item) => item.changeId));
      page = await call(client, "get_changes", { cursor: page.cursor, limit: 1 });
    }

    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
  });
});

describe("a visit's digest", () => {
  it("does not call a flipped confirmation or payment flag an update", async () => {
    const h = await setup();
    const repos = syncRepos(h.ctx);
    const visit: PortalVisit = {
      csn: "v-flags",
      start: "2026-07-20T15:00:00Z",
      timeZone: "UTC",
      visitType: "Example visit",
      isVideo: false,
      status: "scheduled",
      confirmed: false,
    };
    await repos.portalVisits.record(h.healthSystemId, [visit], { complete: true });
    h.time.advance(3600);
    await repos.portalVisits.record(h.healthSystemId, [{ ...visit, confirmed: true }], {
      complete: true,
    });
    expect(await changeRows()).toStrictEqual([]);

    h.time.advance(3600);
    await repos.portalVisits.record(
      h.healthSystemId,
      [{ ...visit, confirmed: true, start: "2026-07-21T15:00:00Z" }],
      { complete: true },
    );
    const updated = await changeRows();
    expect(updated.map((row) => row.kind)).toStrictEqual(["updated"]);
  });
});

// --- the portal's list pages ----------------------------------------------------------

/** The change log, each row as `pick` projects it. */
async function loggedAs(pick: (row: ChangeRow) => unknown): Promise<unknown[]> {
  const rows = await changeRows();
  return rows.map((row) => pick(row));
}

function referralRead(statusCode: string, number = "300000001"): PortalReferral {
  return {
    identity: `rfl:${number}`,
    listDigest: `list-${number}-${statusCode}`,
    referralNumber: number,
    statusCode,
    validFrom: "2026-05-01",
    validThrough: "2026-11-01",
    specialty: "Invented Care Line",
    referredBy: { name: "Dr. Ada Example" },
    authorizationVisible: false,
    detailed: true,
    services: [{ code: "10001", description: "INVENTED SERVICE EXAMPLE" }],
  };
}

function orderRead(name: string): PortalOrder {
  return {
    identity: `ord:${name}#1`,
    name,
    orderedOn: "2026-05-02",
    anytime: false,
    approximate: false,
    standing: false,
    external: false,
  };
}

function documentRead(n: number, unread: boolean, session = "a"): PortalDocument {
  return {
    identity: `doc:invented-${String(n)}#1`,
    kind: "document",
    title: `Invented paperwork ${String(n)}`,
    docType: "Invented Form Type",
    date: "2026-05-03",
    unread,
    fileExtension: "PDF",
    external: false,
    handle: { dcsId: `WP-24${session}-${String(n)}-24x`, organizationId: "" },
  };
}

function pageRead<T>(items: T[], gaps: PageGap[] = [], complete = true): PageLoad<T> {
  return { items, complete, gaps, requests: 1 };
}

function documentsRead(items: PortalDocument[], gaps: PageGap[] = []): PortalDocumentsLoad {
  return {
    items,
    complete: true,
    gaps,
    requests: 1,
    partComplete: { letter: true, document: true, result_scan: true },
    results: [],
  };
}

/** One page's read stored the way `portal-pages-sync.ts` stores it: items, sync row, tracking last. */
async function storePage(
  h: Harness,
  page: "referrals" | "orders" | "documents",
  planned: PlannedItems,
  read: { complete: boolean; gaps: PageGap[]; items: unknown[] },
): Promise<PlannedItems["report"]> {
  const pages = syncRepos(h.ctx).portalPages;
  await pages.commit([
    ...planned.groups.map((group) => group.statements),
    [
      pages.syncStatement(h.healthSystemId, page, {
        ok: true,
        complete: read.complete,
        count: read.items.length,
        gaps: read.gaps,
      }),
    ],
    planned.tracking,
  ]);
  return planned.report;
}

async function storeReferrals(h: Harness, read: PageLoad<PortalReferral>) {
  const planned = await syncRepos(h.ctx).portalPages.planReferrals(h.healthSystemId, read);
  return storePage(h, "referrals", planned, read);
}

async function storeOrders(h: Harness, read: PageLoad<PortalOrder>) {
  const planned = await syncRepos(h.ctx).portalPages.planOrders(h.healthSystemId, read);
  return storePage(h, "orders", planned, read);
}

async function storeDocuments(h: Harness, read: PortalDocumentsLoad) {
  const planned = await syncRepos(h.ctx).portalPages.planDocuments(h.healthSystemId, read);
  return storePage(h, "documents", planned, read);
}

describe("the portal's list pages and the change registry", () => {
  it("registers a first read as the baseline and reports nothing", async () => {
    const h = await setup();
    await storeReferrals(h, pageRead([referralRead("2")]));
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL")]));
    await storeDocuments(h, documentsRead([documentRead(1, true)]));

    expect(await changeRows()).toStrictEqual([]);
    expect(await trackedTypes(h.healthSystemId)).toStrictEqual([
      "portal_document",
      "portal_order",
      "portal_referral",
    ]);
    const client = await connect(h);
    const referrals = await call(client, "get_referrals");
    expect(referrals.items[0]).toMatchObject({ firstSeenAt: null, lastChangedAt: null });
    const coverage = referrals.coverage as Record<string, unknown>[];
    expect(coverage[0]?.trackingSince).toBe(iso(T0));
  });

  it("reports a new referral, order and document once each, through each one's own tool", async () => {
    const h = await setup();
    await storeReferrals(h, pageRead([referralRead("2")]));
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL")]));
    await storeDocuments(h, documentsRead([documentRead(1, false)]));

    h.time.advance(3600);
    await storeReferrals(h, pageRead([referralRead("2"), referralRead("2", "300000002")]));
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL"), orderRead("SECOND PANEL")]));
    await storeDocuments(h, documentsRead([documentRead(1, false), documentRead(2, true)]));
    // The same reads again, on a new session's tokens: nothing more.
    h.time.advance(3600);
    await storeReferrals(h, pageRead([referralRead("2"), referralRead("2", "300000002")]));
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL"), orderRead("SECOND PANEL")]));
    await storeDocuments(
      h,
      documentsRead([documentRead(1, false, "b"), documentRead(2, true, "b")]),
    );

    expect(await loggedAs((row) => [row.item_type, row.kind, row.status])).toStrictEqual([
      ["portal_referral", "new", "open"],
      ["portal_order", "new", "upcoming"],
      ["portal_document", "new", "unread"],
    ]);
    const client = await connect(h);
    const answer = await call(client, "get_changes", { since: iso(T0) });
    expect(answer.items.map((item) => [item.type, item.tool, item.label])).toStrictEqual([
      ["portal_referral", "get_referrals", "Invented Care Line"],
      ["portal_order", "get_portal_orders", "SECOND PANEL"],
      ["portal_document", "get_portal_documents", "Invented paperwork 2"],
    ]);
    // Each change's id is the id its own tool hands out, with the same stamps.
    const orders = await call(client, "get_portal_orders");
    const second = orders.items.find((item) => item.name === "SECOND PANEL");
    expect(answer.items[1]?.id).toBe(second?.id);
    expect(second).toMatchObject({ firstSeenAt: iso(T0 + 3600), lastChangedAt: iso(T0 + 3600) });
    expect(orders.items.find((item) => item.name === "EXAMPLE PANEL")).toMatchObject({
      firstSeenAt: null,
    });
  });

  it("reports a referral's status change", async () => {
    const h = await setup();
    await storeReferrals(h, pageRead([referralRead("2")]));
    h.time.advance(3600);
    await storeReferrals(h, pageRead([referralRead("6")]));

    expect(await loggedAs((row) => [row.kind, row.status, row.previous_status])).toStrictEqual([
      ["status_changed", "closed", "open"],
    ]);
  });

  it("reports a document turning unread again, and its reading silently", async () => {
    const h = await setup();
    await storeDocuments(h, documentsRead([documentRead(1, true)]));
    h.time.advance(3600);
    await storeDocuments(h, documentsRead([documentRead(1, false)]));
    expect(await changeRows()).toStrictEqual([]);
    h.time.advance(3600);
    await storeDocuments(h, documentsRead([documentRead(1, true)]));

    expect(await loggedAs((row) => [row.kind, row.status])).toStrictEqual([
      ["now_unread", "unread"],
    ]);
  });

  it("logs no removal from an incomplete read, and one from a complete read", async () => {
    const h = await setup();
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL"), orderRead("SECOND PANEL")]));
    h.time.advance(3600);
    await storeOrders(
      h,
      pageRead(
        [orderRead("EXAMPLE PANEL")],
        [{ part: "list", reason: "unparsed", count: 1 }],
        false,
      ),
    );
    expect(await changeRows()).toStrictEqual([]);

    // Two complete reads in a row must agree before it is no longer listed.
    h.time.advance(3600);
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL")]));
    expect(await changeRows()).toStrictEqual([]);
    h.time.advance(3600);
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL")]));
    h.time.advance(3600);
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL"), orderRead("SECOND PANEL")]));
    expect(await loggedAs((row) => row.kind)).toStrictEqual(["no_longer_listed", "reappeared"]);
  });

  it("logs a change once when two passes read the same state and both commit", async () => {
    const h = await setup();
    await storeOrders(h, pageRead([orderRead("EXAMPLE PANEL")]));
    h.time.advance(3600);
    const read = pageRead([orderRead("EXAMPLE PANEL"), orderRead("SECOND PANEL")]);
    const pages = syncRepos(h.ctx).portalPages;
    // Both plan from the same state before either commits.
    const [first, second] = await Promise.all([
      pages.planOrders(h.healthSystemId, read),
      pages.planOrders(h.healthSystemId, read),
    ]);
    await storePage(h, "orders", first, read);
    await storePage(h, "orders", second, read);

    expect(await loggedAs((row) => row.kind)).toStrictEqual(["new"]);
  });

  it("keeps documents in baseline while result details are still being read", async () => {
    const h = await setup();
    const backlog: PageGap = { part: "result_details", reason: "backfill_pending", count: 3 };
    const unreadResult: PageGap = { part: "result_details", reason: "unread_not_opened", count: 1 };
    await storeDocuments(h, documentsRead([documentRead(1, false)], [backlog, unreadResult]));
    expect(await trackedTypes(h.healthSystemId)).toStrictEqual([]);

    // The backlog drained: a scan found on the way is registered, not reported.
    h.time.advance(3600);
    await storeDocuments(
      h,
      documentsRead([documentRead(1, false), documentRead(2, false)], [unreadResult]),
    );
    expect(await changeRows()).toStrictEqual([]);
    expect(await trackedTypes(h.healthSystemId)).toStrictEqual(["portal_document"]);
  });

  it("keeps referrals in baseline while their details are still being read", async () => {
    const h = await setup();
    await storeReferrals(
      h,
      pageRead(
        [{ ...referralRead("2"), detailed: false }],
        [{ part: "details", reason: "backfill_pending", count: 1 }],
      ),
    );
    h.time.advance(3600);
    // The details arrive: registered silently, not an `updated`.
    await storeReferrals(h, pageRead([referralRead("2")]));

    expect(await changeRows()).toStrictEqual([]);
    expect(await trackedTypes(h.healthSystemId)).toStrictEqual(["portal_referral"]);
  });

  it("hides a change from a caller whose policy denies its item", async () => {
    const h = await setup();
    await storeReferrals(h, pageRead([referralRead("2")]));
    h.time.advance(3600);
    await storeReferrals(h, pageRead([referralRead("2"), referralRead("2", "300000002")]));
    await storeDocuments(h, documentsRead([documentRead(1, false)]));
    h.time.advance(3600);
    await storeDocuments(h, documentsRead([documentRead(1, false), documentRead(2, true)]));

    await syncRepos(h.ctx).mcpPolicy.add("resource", "ServiceRequest");
    const client = await connect(h);
    const answer = await call(client, "get_changes", { since: iso(T0) });

    expect(answer.items.map((item) => item.type)).toStrictEqual(["portal_document"]);
    expect(JSON.stringify(answer)).not.toContain("300000002");
  });
});

describe("a field one read leaves blank, on every list page", () => {
  it("is no new item, no update and no missing row, for every type", async () => {
    const h = await setup();
    const order: PortalOrder = {
      ...orderRead("EXAMPLE PANEL"),
      category: "Lab",
      orderedBy: "Dr. Ada Example",
      external: true,
      organization: "Sample Partner Health",
    };
    const referral = referralRead("2");
    const letter: PortalDocument = {
      identity: "let:invented#1",
      kind: "letter",
      title: "Invented letter",
      date: "2026-05-04",
      unread: false,
      author: "Dr. Ada Example",
      department: "Example Clinic Department",
      external: false,
      handle: { letterId: "WP-24let-1-24x" },
    };
    const scan: PortalDocument = {
      identity: "res:invented#1/scan1",
      kind: "result_scan",
      title: "INVENTED STUDY",
      unread: false,
      fileExtension: "TIF",
      external: true,
      handle: { dcsId: "WP-24scan-1-24x", organizationId: "WP-24org-24x" },
    };
    const store = async (
      orders: PortalOrder[],
      referrals: PortalReferral[],
      documents: PortalDocument[],
    ) => {
      await storeOrders(h, pageRead(orders));
      await storeReferrals(h, pageRead(referrals));
      await storeDocuments(h, documentsRead(documents));
    };
    const flickerOrder: PortalOrder = { ...order, external: false };
    delete flickerOrder.category;
    delete flickerOrder.orderedBy;
    delete flickerOrder.organization;
    const flickerLetter: PortalDocument = { ...letter };
    delete flickerLetter.author;
    const flickerReferral: PortalReferral = { ...referral, referredBy: {} };

    await store([order], [referral], [letter, scan, documentRead(1, false)]);
    h.time.advance(3600);
    await store(
      [flickerOrder],
      [flickerReferral],
      [flickerLetter, { ...scan, external: false }, documentRead(1, false)],
    );
    h.time.advance(3600);
    await store([order], [referral], [letter, scan, documentRead(1, false)]);

    expect(await changeRows()).toStrictEqual([]);
    const repos = syncRepos(h.ctx);
    const [storedOrder] = await repos.portalPages.listOrders(h.healthSystemId);
    expect(storedOrder?.payload).toMatchObject({ orderedBy: "Dr. Ada Example", external: true });
    expect(storedOrder?.firstParty).toBe(false);
  });

  it("flags no row of any type missing until two complete reads agree", async () => {
    const h = await setup();
    const letter: PortalDocument = {
      identity: "let:invented#1",
      kind: "letter",
      title: "Invented letter",
      unread: false,
      external: false,
    };
    await storeReferrals(h, pageRead([referralRead("2")]));
    await storeDocuments(h, documentsRead([letter]));
    h.time.advance(3600);
    await storeReferrals(h, pageRead([]));
    await storeDocuments(h, documentsRead([]));
    expect(await changeRows()).toStrictEqual([]);
    h.time.advance(3600);
    await storeReferrals(h, pageRead([]));
    await storeDocuments(h, documentsRead([]));
    expect(await loggedAs((row) => [row.item_type, row.kind])).toStrictEqual([
      ["portal_referral", "no_longer_listed"],
      ["portal_document", "no_longer_listed"],
    ]);
  });
});

/** A pre-signed object-store link: the same object, a query minted afresh per read. */
function signedUrl(path: string, signature: string): string {
  return `https://files.example.com/bucket/${path}?X-Example-Date=${signature}&X-Example-Signature=${signature}`;
}

function signedDocument(url: string): CacheableResource {
  return {
    resourceType: "DocumentReference",
    id: "doc-signed",
    status: "current",
    type: { text: "Example note" },
    content: [{ attachment: { contentType: "application/pdf", url } }],
  };
}

describe("a document whose attachment url is re-signed on every read", () => {
  it("logs no change when only the query moves, and an update when the path does", async () => {
    const h = await setup();
    const cache = syncRepos(h.ctx).fhirCache;
    const ttl = 8 * DAY * 1000;
    await cache.upsertMany(
      h.healthSystemId,
      [signedDocument(signedUrl("doc-1.pdf", "first"))],
      ttl,
    );
    // The baseline ends, as a whole successful pass would end it.
    await env.DB.prepare(
      "INSERT INTO item_tracking (health_system_id, item_type, tracking_since) VALUES (?, 'DocumentReference', ?)",
    )
      .bind(h.healthSystemId, h.time.now())
      .run();

    h.time.advance(4 * 3600);
    await cache.upsertMany(
      h.healthSystemId,
      [signedDocument(signedUrl("doc-1.pdf", "second"))],
      ttl,
    );
    expect(await changeRows()).toStrictEqual([]);

    h.time.advance(4 * 3600);
    await cache.upsertMany(
      h.healthSystemId,
      [signedDocument(signedUrl("doc-2.pdf", "third"))],
      ttl,
    );
    expect(await changeRows()).toMatchObject([
      { item_type: "DocumentReference", kind: "updated", at: h.time.now() },
    ]);
  });
});

const WINDOW_START = 1_796_178_000;
const FALSE_AT = 1_796_178_300;
const AFTER = 1_796_191_200;

/** Migration 0028, run again over rows seeded after it was first applied. */
async function migrate0028(): Promise<void> {
  const migration = env.TEST_MIGRATIONS.find((entry) => entry.name.startsWith("0028_"));
  if (migration === undefined) throw new Error("migration 0028 is missing");
  for (const query of migration.queries) await env.DB.prepare(query).run();
}

async function seedChange(
  healthSystemId: string,
  type: string,
  key: string,
  kind: string,
  at: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO item_changes (at, health_system_id, item_type, item_key, kind, status, previous_status)
     VALUES (?, ?, ?, ?, ?, 'current', 'current')`,
  )
    .bind(at, healthSystemId, type, key, kind)
    .run();
}

async function seedRegistry(
  healthSystemId: string,
  type: string,
  key: string,
  firstSeenAt: number | null,
  lastChangedAt: number | null,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO item_registry
       (health_system_id, item_type, item_key, group_key, status, change_digest, first_seen_at, last_changed_at)
     VALUES (?, ?, ?, NULL, 'current', '2:x', ?, ?)`,
  )
    .bind(healthSystemId, type, key, firstSeenAt, lastChangedAt)
    .run();
}

async function lastChanged(healthSystemId: string, key: string): Promise<number | null> {
  const row = await env.DB.prepare(
    "SELECT last_changed_at FROM item_registry WHERE health_system_id = ? AND item_key = ?",
  )
    .bind(healthSystemId, key)
    .first<{ last_changed_at: number | null }>();
  return row?.last_changed_at ?? null;
}

describe("migration 0028", () => {
  it("drops only the false document updates, and puts each item's last change back", async () => {
    const ctx = syncCtx({ now: () => T0 });
    const modmed = await seedConnectedHealthSystem(ctx, {
      host: "fhir.m.example.test",
      vendor: "modmed",
    });
    const epic = await seedConnectedHealthSystem(ctx, { host: "fhir.e.example.test" });
    const m = modmed.healthSystemId;

    // The false rows, and the registry stamps they set.
    await seedChange(m, "DocumentReference", "baseline-doc", "updated", FALSE_AT);
    await seedRegistry(m, "DocumentReference", "baseline-doc", null, FALSE_AT);
    await seedChange(m, "DocumentReference", "new-doc", "new", WINDOW_START - DAY);
    await seedChange(m, "DocumentReference", "new-doc", "updated", FALSE_AT);
    await seedRegistry(m, "DocumentReference", "new-doc", WINDOW_START - DAY, FALSE_AT);
    // What stays: a status change in the window, later updates, other types, other vendors.
    await seedChange(m, "DocumentReference", "status-doc", "status_changed", FALSE_AT + 1);
    await seedRegistry(m, "DocumentReference", "status-doc", null, FALSE_AT + 1);
    await seedChange(m, "DocumentReference", "later-doc", "updated", AFTER);
    await seedRegistry(m, "DocumentReference", "later-doc", null, AFTER);
    await seedChange(m, "DiagnosticReport", "report", "updated", FALSE_AT);
    await seedRegistry(m, "DiagnosticReport", "report", null, FALSE_AT);
    await seedChange(epic.healthSystemId, "DocumentReference", "epic-doc", "updated", FALSE_AT);
    await seedRegistry(epic.healthSystemId, "DocumentReference", "epic-doc", null, FALSE_AT);

    await migrate0028();

    const { results } = await env.DB.prepare(
      "SELECT item_key, kind FROM item_changes ORDER BY item_key, kind",
    ).all<{ item_key: string; kind: string }>();
    expect(results).toStrictEqual([
      { item_key: "epic-doc", kind: "updated" },
      { item_key: "later-doc", kind: "updated" },
      { item_key: "new-doc", kind: "new" },
      { item_key: "report", kind: "updated" },
      { item_key: "status-doc", kind: "status_changed" },
    ]);
    expect(await lastChanged(m, "baseline-doc")).toBeNull();
    expect(await lastChanged(m, "new-doc")).toBe(WINDOW_START - DAY);
    expect(await lastChanged(m, "status-doc")).toBe(FALSE_AT + 1);
    expect(await lastChanged(m, "later-doc")).toBe(AFTER);
    expect(await lastChanged(m, "report")).toBe(FALSE_AT);
    expect(await lastChanged(epic.healthSystemId, "epic-doc")).toBe(FALSE_AT);
  });
});
