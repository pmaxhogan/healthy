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
import type { PortalThread, PortalVisit } from "../../../src/ehr/mychart/index.ts";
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
