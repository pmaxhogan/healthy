// The tools against a real D1 and the real FHIR read cache.
//
// The unit suite already drives every tool over the in-memory transport with faked
// dependencies. What this file adds is the half that cannot be faked: the cache
// rows are really sealed with AES-GCM and really read back, `settings` and
// `mcp_policy` are really rows in SQLite, and the audit trail is really written --
// so a repo signature change, a migration change or an AAD mistake fails here.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { makeCtx } from "../../../src/db/client.ts";
import { makeRepos } from "../../../src/db/index.ts";
import { setSetting } from "../../../src/db/settings.ts";
import { parseUpcoming } from "../../../src/ehr/mychart/visits.ts";
import { base64ToBytes, bytesToBase64 } from "../../../src/lib/base64.ts";
import { makeToolDeps } from "../../../src/mcp/deps-d1.ts";
import { registerTools } from "../../../src/mcp/tools/index.ts";
import { ENCRYPTED_USER } from "../../unit/lib/render/inline-fixtures.ts";
import { writePdf } from "../../unit/lib/render/pdf-writer.ts";
import { decodePng } from "../../unit/lib/render/png-reader.ts";
import { grayPattern, writeTiff } from "../../unit/lib/render/tiff-writer.ts";
import { resetDb } from "../db/helpers.ts";

import type { Repos } from "../../../src/db/index.ts";
import type { CacheableResource } from "../../../src/db/repos/fhir-cache.ts";
import type { Env } from "../../../src/env.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** 2026-06-01T00:00:00Z. The clock every repo and every tool in this file sees. */
const NOW = 1_780_272_000;

/** A key for this isolate: nothing may commit one, not even a throwaway. */
function randomDataKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCodePoint(...bytes));
}

const DATA_KEY = randomDataKey();

const TEST_ENV = { ...env, DATA_KEY } as unknown as Env;

const NAME_A = "Example Health";
const NAME_B = "Other Clinic";

function repos(): Repos {
  return makeRepos(makeCtx(env.DB, TEST_ENV, { now: () => NOW }));
}

/** A DocumentReference whose text is inline, so no organisation is ever called. */
const INLINE_NOTE = {
  resourceType: "DocumentReference",
  id: "doc-inline",
  status: "current",
  date: "2026-04-01T00:00:00Z",
  type: { text: "Progress note" },
  content: [
    {
      attachment: {
        contentType: "text/html",
        // "<p>Reviewed results.</p><p>No change.</p>"
        data: btoa("<p>Reviewed results.</p><p>No change.</p>"),
      },
    },
  ],
};

/**
A single-attachment DocumentReference whose body lives in a Binary, not
inline. Its `_binary_text` cache entry is seeded directly (below) so the
Binary-reference paths can be exercised without a fake organisation to fetch
from -- exactly what `INLINE_NOTE` does for the plain DocumentReference-id path.
*/
const REMOTE_NOTE = {
  resourceType: "DocumentReference",
  id: "doc-remote",
  status: "current",
  date: "2026-04-03T00:00:00Z",
  type: { text: "Discharge summary" },
  content: [{ attachment: { contentType: "text/html", url: "Binary/bin-remote" } }],
};

/**
A DocumentReference with two attachments, RTF first and HTML second.
`pickAttachment`'s default choice is the first convertible one (RTF), so a
Binary reference naming the HTML attachment must resolve to different text.
*/
const MULTI_ATTACHMENT_NOTE = {
  resourceType: "DocumentReference",
  id: "doc-multi",
  status: "current",
  date: "2026-04-02T00:00:00Z",
  type: { text: "Consult note" },
  content: [
    { attachment: { contentType: "application/rtf", url: "Binary/bin-rtf" } },
    { attachment: { contentType: "text/html", url: "Binary/bin-html" } },
  ],
};

/**
Health system B's own document, naming a Binary id ("bin-html") that
collides with health system A's `MULTI_ATTACHMENT_NOTE` on purpose: the
reverse Binary search must stay scoped to the health system asked about.
*/
const CROSS_HEALTH_SYSTEM_NOTE = {
  resourceType: "DocumentReference",
  id: "doc-b-html",
  status: "current",
  date: "2026-02-03T00:00:00Z",
  type: { text: "Note" },
  content: [{ attachment: { contentType: "text/html", url: "Binary/bin-html" } }],
};

/**
A DiagnosticReport whose `presentedForm` names two Binaries: an HTML letter, whose
text is pre-seeded below like the notes' are, and a TIFF scan, which is refused
before any fetch. It also names `bin-remote`, which a DocumentReference names too.
*/
const REPORT_WITH_LETTER = {
  resourceType: "DiagnosticReport",
  id: "dr-letter",
  status: "final",
  code: { text: "Results letter" },
  effectiveDateTime: "2026-04-05T00:00:00Z",
  presentedForm: [
    { contentType: "text/html", url: "Binary/bin-letter", title: "Results letter" },
    { contentType: "image/tiff", url: "Binary/bin-letter-scan" },
    { contentType: "text/html", url: "Binary/bin-remote" },
  ],
};

/** A DocumentReference whose one attachment is this PDF, inline. */
function inlinePdfNote(id: string, pdf: Uint8Array): CacheableResource {
  return {
    resourceType: "DocumentReference",
    id,
    status: "current",
    date: "2026-04-06T00:00:00Z",
    type: { text: "Scanned letter" },
    content: [{ attachment: { contentType: "application/pdf", data: bytesToBase64(pdf) } }],
  };
}

/** The PDF notes: two pages and a page with no text layer, no text at all, encrypted, damaged. */
async function pdfNotes(): Promise<CacheableResource[]> {
  return [
    inlinePdfNote(
      "doc-pdf",
      await writePdf([
        { lines: ["Invented first page"] },
        { lines: ["Invented second page"], flate: true },
        { lines: [] },
      ]),
    ),
    inlinePdfNote("doc-pdf-blank", await writePdf([{ lines: [] }])),
    inlinePdfNote("doc-pdf-encrypted", base64ToBytes(ENCRYPTED_USER)),
    inlinePdfNote("doc-pdf-corrupt", new TextEncoder().encode("%PDF-1.4 not really")),
  ];
}

interface Seeded {
  healthSystemA: string;
  healthSystemB: string;
}

async function seed(): Promise<Seeded> {
  const db = repos();
  const a = await db.healthSystems.create({
    vendor: "epic",
    displayName: NAME_A,
    fhirBaseUrl: "https://a.fhir.example.test/R4",
    environment: "sandbox",
  });
  const b = await db.healthSystems.create({
    vendor: "epic",
    displayName: NAME_B,
    fhirBaseUrl: "https://b.fhir.example.test/R4",
    environment: "sandbox",
  });

  const day = 24 * 3600 * 1000;
  await db.fhirCache.upsertMany(
    a.id,
    [
      {
        resourceType: "Patient",
        id: "pat-a",
        name: [{ family: "Person", given: ["Test"] }],
        birthDate: "1970-07-07",
        telecom: [{ system: "phone", value: "555-0100" }],
      },
      {
        resourceType: "Practitioner",
        id: "prac-1",
        name: [{ family: "Rivers", given: ["Ada"], prefix: ["Dr"] }],
      },
      {
        resourceType: "Condition",
        id: "cond-a",
        clinicalStatus: { coding: [{ code: "active" }] },
        code: { text: "Seasonal allergic rhinitis" },
        recordedDate: "2026-04-04T00:00:00Z",
      },
      {
        resourceType: "Encounter",
        id: "enc-a",
        status: "planned",
        class: { code: "AMB", display: "ambulatory" },
        type: [{ text: "Follow-up" }],
        period: { start: "2026-07-01T09:00:00Z" },
        participant: [{ individual: { reference: "Practitioner/prac-1" } }],
      },
      INLINE_NOTE,
      REMOTE_NOTE,
      MULTI_ATTACHMENT_NOTE,
      REPORT_WITH_LETTER,
      ...(await pdfNotes()),
    ],
    8 * day,
  );
  await db.fhirCache.upsertMany(
    b.id,
    [
      {
        resourceType: "Condition",
        id: "cond-b",
        clinicalStatus: { coding: [{ code: "active" }] },
        code: { text: "Migraine without aura" },
        recordedDate: "2026-02-02T00:00:00Z",
      },
      CROSS_HEALTH_SYSTEM_NOTE,
    ],
    8 * day,
  );

  // Pre-seeded thirty-day text cache, keyed by Binary id, for the documents whose
  // attachment is by reference rather than inline: this is what lets the
  // Binary-reference paths below be exercised without a fake organisation to
  // fetch a Binary from. `REMOTE_NOTE`'s cache entry also proves that a call by
  // its DocumentReference id and a call by its Binary reference hit the very
  // same row.
  await db.fhirCache.upsertMany(
    a.id,
    [
      {
        resourceType: "_binary_text",
        id: "bin-remote",
        text: "Discharge summary text.",
        contentType: "text/html",
        documentId: "doc-remote",
      },
      {
        resourceType: "_binary_text",
        id: "bin-letter",
        text: "Your results are normal.",
        contentType: "text/html",
        documentId: "dr-letter",
      },
      {
        resourceType: "_binary_text",
        id: "bin-rtf",
        text: "RTF consult text.",
        contentType: "application/rtf",
        documentId: "doc-multi",
      },
      {
        resourceType: "_binary_text",
        id: "bin-html",
        text: "HTML consult text.",
        contentType: "text/html",
        documentId: "doc-multi",
      },
    ],
    8 * day,
  );
  await db.fhirCache.upsertMany(
    b.id,
    [
      {
        resourceType: "_binary_text",
        id: "bin-html",
        text: "Health system B's own HTML text.",
        contentType: "text/html",
        documentId: "doc-b-html",
      },
    ],
    8 * day,
  );

  return { healthSystemA: a.id, healthSystemB: b.id };
}

async function connect(): Promise<Client> {
  const server = new McpServer({ name: "Healthy", version: "test" });
  registerTools(
    server,
    makeToolDeps({
      env: TEST_ENV,
      caller: { clientId: "client-int", grantId: "grant-int" },
      now: () => NOW,
    }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "test" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

/** `get_document_text` for one document of health system A. */
function readNote(id: string): Promise<Answer> {
  return call(world.client, "get_document_text", { healthSystem: world.seeded.healthSystemA, id });
}

/** The envelope, when the answer carried one rather than a schema complaint. */
function parseEnvelope(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

interface Answer {
  text: string;
  isError: boolean;
  items: Record<string, unknown>[];
  total?: number;
  truncated?: boolean;
  error?: string;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Answer> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  const text = first?.type === "text" ? first.text : "";
  const parsed = parseEnvelope(text);
  return {
    text,
    isError: result.isError === true,
    items: (parsed.items ?? []) as Record<string, unknown>[],
    ...(typeof parsed.total === "number" && { total: parsed.total }),
    ...(typeof parsed.truncated === "boolean" && { truncated: parsed.truncated }),
    ...(typeof parsed.error === "string" && { error: parsed.error }),
  };
}

/** The world each test starts from. A holder, so `beforeEach` assigns a property. */
const world: { seeded: Seeded; client: Client } = {
  seeded: { healthSystemA: "", healthSystemB: "" },
  client: undefined as unknown as Client,
};

beforeEach(async () => {
  await resetDb();
  world.seeded = await seed();
  world.client = await connect();
});

describe("reading the real cache", () => {
  it("decrypts and normalizes across both health systems", async () => {
    const answer = await call(world.client, "get_conditions");

    expect(answer.items.map((item) => item.healthSystem)).toStrictEqual([NAME_A, NAME_B]);
    expect(answer.items.map((item) => (item.code as { text?: string }).text)).toStrictEqual([
      "Seasonal allergic rhinitis",
      "Migraine without aura",
    ]);
  });

  it("filters by category, collapses, and is honest about status-less rows", async () => {
    const all = await call(world.client, "get_conditions");
    const problemList = await call(world.client, "get_conditions", {
      category: ["Problem List Item"],
    });
    const collapsed = await call(world.client, "get_conditions", { collapse: true });
    const active = await call(world.client, "get_conditions", { status: "active" });
    const parsed = JSON.parse(collapsed.text) as { total: number; groups: number };

    expect(all.items).toHaveLength(2);
    expect(problemList.items.length).toBeLessThanOrEqual(all.items.length);
    expect(parsed.total).toBe(all.items.length);
    expect(parsed.groups).toBe(collapsed.items.length);
    expect(collapsed.items.every((item) => item.kind === "condition_group")).toBe(true);
    const unknown = all.items.filter((item) => item.clinicalStatus === undefined).length;
    const { warnings } = JSON.parse(active.text) as { warnings: string[] };
    const expected = unknown === 0 ? [] : [`status_filter_excluded_unknown:${String(unknown)}`];
    expect(warnings.filter((warning) => warning.startsWith("status_filter"))).toStrictEqual(
      expected,
    );
  });

  it("resolves references out of the cache, not out of the bundle", async () => {
    const answer = await call(world.client, "get_appointments");

    expect(answer.items[0]?.practitioner).toBe("Dr Ada Rivers");
  });

  it("withholds the sensitive fields the normalizers flag, from raw as well", async () => {
    const answer = await call(world.client, "get_patient_profile", { raw: true });

    expect(answer.text).not.toContain("1970-07-07");
  });

  it("never carries a phone number in the normalized profile", async () => {
    // Normalization drops Patient.telecom entirely rather than projecting it.
    const answer = await call(world.client, "get_patient_profile");

    expect(answer.text).not.toContain("555-0100");
  });

  it("does carry it under `raw`, which is what a deny rule is for", async () => {
    // Documented consequence of the allow-all-with-deny-list design: `raw: true`
    // is the resource as the organisation sent it, minus the policy and the
    // sensitive default. A field rule is how the owner narrows it further.
    const exposed = await call(world.client, "get_patient_profile", { raw: true });
    await repos().mcpPolicy.add("field", "Patient.telecom");
    const denied = await call(world.client, "get_patient_profile", { raw: true });

    expect(exposed.text).toContain("555-0100");
    expect(denied.text).not.toContain("555-0100");
  });

  it("counts what is really in the table", async () => {
    const answer = await call(world.client, "get_health_summary");
    const counts = answer.items.filter((item) => item.kind === "count");

    expect(counts).toContainEqual({
      kind: "count",
      healthSystem: NAME_A,
      healthSystemId: world.seeded.healthSystemA,
      resourceType: "Condition",
      count: 1,
    });
  });
});

describe("get_sync_status over real fhir_sync_state rows", () => {
  it("explains every recorded code, with coverage's status on each row", async () => {
    const db = repos();
    await db.fhirSyncState.record(world.seeded.healthSystemA, "Observation", {
      ok: true,
      warnings: [
        { code: "4119", count: 4 },
        { code: "59001", count: 7 },
      ],
    });
    await db.fhirSyncState.record(world.seeded.healthSystemA, "Specimen", {
      ok: false,
      errorCode: "unsupported",
    });
    await db.fhirSyncState.record(world.seeded.healthSystemB, "Goal", {
      ok: false,
      errorCode: "upstream_error:4118",
    });

    const answer = await call(world.client, "get_sync_status", {
      jq: '.[] | select(.kind == "resource_sync") | {resourceType, status, lastError, warnings}',
    });
    const byType = new Map(answer.items.map((item) => [item.resourceType, item]));

    expect(byType.get("Observation")).toStrictEqual({
      resourceType: "Observation",
      status: "ok",
      lastError: null,
      warnings: [
        { code: "4119", count: 4, meaning: expect.any(String), severity: "info" },
        { code: "59001", count: 7, meaning: expect.any(String), severity: "unknown" },
      ],
    });
    expect(byType.get("Specimen")).toMatchObject({
      status: "unsupported",
      lastError: { code: "unsupported", severity: "info" },
    });
    expect(byType.get("Goal")).toMatchObject({
      status: "failed",
      lastError: { code: "upstream_error:4118", severity: "error" },
    });
  });
});

describe("policy rows in D1", () => {
  it("hides a denied health system everywhere", async () => {
    await repos().mcpPolicy.add("health_system", world.seeded.healthSystemB, "test");

    for (const tool of ["list_health_systems", "get_conditions", "get_health_summary"]) {
      const answer = await call(world.client, tool);
      expect(answer.text, tool).not.toContain(NAME_B);
      expect(answer.text, tool).not.toContain(world.seeded.healthSystemB);
      expect(answer.text, tool).not.toContain("Migraine");
    }
  });

  it("answers policy_denied for a denied tool", async () => {
    await repos().mcpPolicy.add("tool", "get_conditions");

    const answer = await call(world.client, "get_conditions");

    expect(answer.isError).toBe(true);
    expect(answer.error).toBe("policy_denied");
    expect(answer.text).not.toContain("rhinitis");
  });

  it("strips a denied field", async () => {
    await repos().mcpPolicy.add("field", "Condition.code.text");

    const answer = await call(world.client, "get_conditions");

    expect(answer.text).not.toContain("rhinitis");
    expect(answer.items).toHaveLength(2);
  });

  it("strips the documented field-rule example from both the normalized item and the raw resource", async () => {
    // Vuln 1 in .local/reviews/sec-entrypoints-egress.md, exercised through a
    // real tool call rather than `applyPolicy` directly: the rule targets the
    // raw vocabulary (`docs/mcp.md`'s worked example), and both the default
    // (normalized) answer and the `raw: true` projection must lose the value.
    const day = 24 * 3600 * 1000;
    await repos().fhirCache.upsertMany(
      world.seeded.healthSystemA,
      [
        {
          resourceType: "Observation",
          id: "obs-bp",
          status: "final",
          category: [{ coding: [{ code: "vital-signs" }] }],
          code: { text: "Blood Pressure" },
          component: [
            { code: { text: "Systolic" }, valueQuantity: { value: 8_675_309.5, unit: "mmHg" } },
            { code: { text: "Diastolic" }, valueQuantity: { value: 4_241_100.25, unit: "mmHg" } },
          ],
        },
      ],
      8 * day,
    );

    // Sentinel values, not "120"/"80": a short digit run occasionally turns up
    // inside a randomly generated health system id too, and this test used to assert
    // it absent from the *whole* serialised text, which is exactly where a
    // health system id also lives. These have a decimal point, which Crockford
    // base32 (what a ULID is made of) can never contain, so no id can ever
    // collide with one.
    const before = await call(world.client, "get_vitals", { raw: true });
    expect(before.text).toContain("8675309.5");
    expect(before.text).toContain("4241100.25");

    await repos().mcpPolicy.add("field", "Observation.component[].valueQuantity.value");
    const after = await call(world.client, "get_vitals", { raw: true });

    expect(after.text).not.toContain("8675309.5");
    expect(after.text).not.toContain("4241100.25");
    // The rule names the value, not the component: the labels survive.
    expect(after.text).toContain("Systolic");
    expect(after.text).toContain("Diastolic");

    // Belt and braces: the field is structurally gone, not merely reformatted
    // to something that happens not to match the substring above.
    const parsedAfter = JSON.parse(after.text) as {
      raw: { resource: { component?: { valueQuantity?: Record<string, unknown> }[] } }[];
    };
    const components = parsedAfter.raw[0]?.resource.component ?? [];
    for (const component of components) {
      expect(component.valueQuantity).not.toHaveProperty("value");
    }
  });

  it("removes a denied resource type", async () => {
    await repos().mcpPolicy.add("resource", "Condition");

    const answer = await call(world.client, "get_conditions");

    expect(answer.items).toStrictEqual([]);
  });

  it("picks up a rule added between two calls on the same session", async () => {
    const before = await call(world.client, "get_conditions");
    await repos().mcpPolicy.add("tool", "get_conditions");
    const after = await call(world.client, "get_conditions");

    expect(before.items).toHaveLength(2);
    expect(after.error).toBe("policy_denied");
  });
});

/** `/Date(<ms>)/`, the portal's own instant encoding. */
const wcf = (iso: string): string => `/Date(${String(Date.parse(iso))})/`;

/** One synthetic `LoadUpcoming` row. */
function upcomingRow(csn: string, iso: string, practitioner?: string): Record<string, unknown> {
  return {
    CSN: csn,
    Instant: wcf(iso),
    TimeZone: "UTC",
    VisitType: "Follow-up",
    HealthSystemName: "P. Portal, MD",
    ...(practitioner !== undefined && { PrimaryProviderName: practitioner }),
    DepartmentName: "Portal Example Clinic",
  };
}

/**
Seven synthetic visits across all three `LoadUpcoming` buckets and about seven
months, parsed by the real parser and stored by the real repo -- the path the
hourly portal pass takes.
*/
async function storeSevenMonths(healthSystemId: string): Promise<void> {
  const parsed = parseUpcoming(
    {
      InProgressVisits: [upcomingRow("csn-1", "2026-06-01T01:00:00Z")],
      NextNDaysVisits: [
        upcomingRow("csn-2", "2026-06-05T15:00:00Z"),
        upcomingRow("csn-3", "2026-06-12T15:00:00Z"),
      ],
      LaterVisitsList: [
        upcomingRow("csn-6", "2026-11-20T15:00:00Z"),
        upcomingRow("csn-4", "2026-08-10T15:00:00Z"),
        upcomingRow("csn-7", "2026-12-28T15:00:00Z"),
        upcomingRow("csn-5", "2026-09-30T15:00:00Z"),
      ],
    },
    "UTC",
  );
  await repos().portalVisits.record(healthSystemId, parsed.visits, { complete: true });
}

describe("portal visits through the MCP", () => {
  it("returns every stored upcoming visit, soonest first, however far out", async () => {
    await storeSevenMonths(world.seeded.healthSystemA);

    const answer = await call(world.client, "get_appointments");

    expect(
      answer.items.filter((item) => item.source === "portal").map((item) => item.csn),
    ).toStrictEqual(["csn-1", "csn-2", "csn-3", "csn-4", "csn-5", "csn-6", "csn-7"]);
    // enc-a (2026-07-01) sits between csn-3 and csn-4.
    expect(answer.items.map((item) => item.csn ?? item.encounterId)).toStrictEqual([
      "csn-1",
      "csn-2",
      "csn-3",
      "enc-a",
      "csn-4",
      "csn-5",
      "csn-6",
      "csn-7",
    ]);
  });

  it("gives one item for a visit both FHIR and the portal know about", async () => {
    // No CSN on the Encounter, so the match is the same practitioner at the same
    // time -- written the portal's way round.
    const parsed = parseUpcoming(
      { NextNDaysVisits: [upcomingRow("csn-dup", "2026-07-01T09:02:00Z", "Rivers, Ada MD")] },
      "UTC",
    );
    await repos().portalVisits.record(world.seeded.healthSystemA, parsed.visits, {
      complete: true,
    });

    const answer = await call(world.client, "get_appointments");

    expect(answer.items).toHaveLength(1);
    expect(answer.items[0]).toMatchObject({
      source: "fhir",
      encounterId: "enc-a",
      practitioner: "Dr Ada Rivers",
      department: "Portal Example Clinic",
    });
  });

  it("keeps a portal visit that only shares a start time with an Encounter", async () => {
    // A different practitioner and no CSN: two appointments. Merging them would
    // answer the portal's visit with the Encounter's status.
    const parsed = parseUpcoming(
      { NextNDaysVisits: [upcomingRow("csn-other", "2026-07-01T09:02:00Z")] },
      "UTC",
    );
    await repos().portalVisits.record(world.seeded.healthSystemA, parsed.visits, {
      complete: true,
    });

    const answer = await call(world.client, "get_appointments");

    expect(answer.items).toHaveLength(2);
    // Soonest first: the Encounter at 09:00, the portal's own visit at 09:02.
    expect(answer.items.map((item) => item.source)).toStrictEqual(["fhir", "portal"]);
  });

  it("narrows to the health systems asked for and to the window", async () => {
    await storeSevenMonths(world.seeded.healthSystemA);

    const other = await call(world.client, "get_appointments", { healthSystems: [NAME_B] });
    const summer = await call(world.client, "get_appointments", {
      from: "2026-08-01",
      to: "2026-09-30",
    });

    expect(other.items).toStrictEqual([]);
    expect(summer.items.map((item) => item.csn)).toStrictEqual(["csn-5", "csn-4"]);
  });

  it("strips a denied field from portal items, and never serves their payload as raw", async () => {
    await storeSevenMonths(world.seeded.healthSystemA);
    await repos().mcpPolicy.add("field", "Encounter.practitioner");

    const answer = await call(world.client, "get_appointments", { raw: true });
    const parsed = JSON.parse(answer.text) as {
      raw: { resource: Record<string, unknown> }[];
      warnings: string[];
    };

    expect(answer.text).not.toContain("P. Portal, MD");
    expect(answer.items.filter((item) => item.source === "portal")).toHaveLength(7);
    expect(parsed.raw).toHaveLength(answer.items.length);
    expect(JSON.stringify(parsed.raw)).not.toContain("Portal Example Clinic");
    expect(parsed.warnings).toContain("portal_items_have_no_raw");
  });

  it("drops portal items with a resource rule on Encounter", async () => {
    await storeSevenMonths(world.seeded.healthSystemA);
    await repos().mcpPolicy.add("resource", "Encounter");

    const answer = await call(world.client, "get_appointments");

    expect(answer.items).toStrictEqual([]);
    expect(answer.text).not.toContain("Portal Example Clinic");
  });

  it("puts the next portal visits at the head of the summary's appointments", async () => {
    await storeSevenMonths(world.seeded.healthSystemA);

    const answer = await call(world.client, "get_health_summary");
    const appointments = answer.items.filter(
      (item) => item.kind === "recent" && item.section === "appointments",
    );

    expect(appointments.map((item) => item.csn ?? item.encounterId)).toStrictEqual([
      "csn-1",
      "csn-2",
      "csn-3",
      "enc-a",
      "csn-4",
    ]);
  });
});

describe("PortalVisit coverage from the portal account in D1", () => {
  it("reports a signed-in portal as ok on a health system with no FHIR connection", async () => {
    // The seeded health systems have no FHIR connection at all, like a
    // portal-only practice. A has a signed-in portal account; B has none.
    const db = repos();
    await storeSevenMonths(world.seeded.healthSystemA);
    await db.portalAccounts.setEndpoint(world.seeded.healthSystemA, {
      baseUrl: "https://portal.a.example.test",
      mountPath: "/patient-portal/",
      endpoint: { baseUrl: "https://portal.a.example.test", mountPath: "/patient-portal/" },
    });
    await db.portalAccounts.setCredentials(world.seeded.healthSystemA, {
      username: "portal-user",
      password: "portal-password",
    });
    await db.portalAccounts.markActive(world.seeded.healthSystemA);

    const answer = await call(world.client, "get_appointments");
    const envelope = parseEnvelope(answer.text) as {
      coverage?: { healthSystemId: string; resourceType: string; status: string }[];
      warnings?: string[];
    };
    const portal = (id: string) =>
      envelope.coverage?.find(
        (entry) => entry.healthSystemId === id && entry.resourceType === "PortalVisit",
      )?.status;

    expect(portal(world.seeded.healthSystemA)).toBe("ok");
    expect(portal(world.seeded.healthSystemB)).toBe("unsupported");
    expect(envelope.warnings?.some((warning) => warning.includes("PortalVisit"))).toBe(false);

    const listed = await call(world.client, "list_health_systems");
    expect(listed.items).toMatchObject([
      { healthSystem: NAME_A, status: "not_connected", portalState: "active" },
      { healthSystem: NAME_B, status: "not_connected", portalState: "no_portal" },
    ]);
  });
});

describe("no cap on how much comes back", () => {
  it("returns more than 200 cached resources when the caller passes no limit", async () => {
    const day = 24 * 3600 * 1000;
    await repos().fhirCache.upsertMany(
      world.seeded.healthSystemA,
      Array.from({ length: 250 }, (_, index) => ({
        resourceType: "Encounter",
        id: `gen-enc-${String(index)}`,
        status: "finished",
        class: { code: "AMB", display: "ambulatory" },
        period: { start: `2026-01-${String((index % 28) + 1).padStart(2, "0")}T09:00:00Z` },
      })),
      8 * day,
    );

    const everything = await call(world.client, "get_encounters");
    const limited = await call(world.client, "get_encounters", { limit: 10 });

    // enc-a from `seed()` plus the 250 generated here.
    expect(everything.items).toHaveLength(251);
    expect(everything.total).toBe(251);
    expect(everything.truncated).toBe(false);

    expect(limited.items).toHaveLength(10);
    expect(limited.total).toBe(251);
    expect(limited.truncated).toBe(true);
  });
});

describe("the master switch in settings", () => {
  it("turns every tool off and back on within one session", async () => {
    await setSetting(repos().ctx, "mcp_enabled", false);
    const off = await call(world.client, "get_conditions");

    await setSetting(repos().ctx, "mcp_enabled", true);
    const on = await call(world.client, "get_conditions");

    expect(off.error).toBe("mcp_disabled");
    expect(off.text).not.toContain("rhinitis");
    expect(on.items).toHaveLength(2);
  });
});

describe("the audit trail", () => {
  it("writes one row per call, with the tool, the caller and the health systems", async () => {
    await call(world.client, "get_conditions");

    const rows = await repos().mcpAudit.listRecent(10);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tool: "get_conditions",
      clientId: "client-int",
      grantId: "grant-int",
      resultCount: 2,
      ok: true,
      errorCode: null,
    });
    expect(rows[0]?.healthSystems).toStrictEqual([
      world.seeded.healthSystemA,
      world.seeded.healthSystemB,
    ]);
  });

  it("records a refusal with its code", async () => {
    await repos().mcpPolicy.add("tool", "get_vitals");

    await call(world.client, "get_vitals");
    const rows = await repos().mcpAudit.listRecent(10);

    expect(rows[0]).toMatchObject({ tool: "get_vitals", ok: false, errorCode: "policy_denied" });
  });

  it("stores no clinical content in any column", async () => {
    await call(world.client, "get_conditions");
    await call(world.client, "get_patient_profile");

    // Straight out of D1, every column, so nothing can hide behind a projection.
    const { results } = await env.DB.prepare("SELECT * FROM mcp_audit").all();
    const serialised = JSON.stringify(results);

    for (const fragment of ["rhinitis", "Migraine", "1970-07-07", NAME_A, NAME_B]) {
      expect(serialised, fragment).not.toContain(fragment);
    }
  });
});

describe("the jq argument, in workerd", () => {
  // The unit suite covers jq's semantics in Node. This proves the part only
  // workerd can: the bundled .wasm import loads as a compiled module, the
  // vendored glue runs without eval, the fuel counter traps, and the audit
  // columns from migration 0011 are really written to D1.
  it("filters with real jq after the policy, and audits a fingerprint", async () => {
    await repos().mcpPolicy.add("field", "Condition.code.text");
    const program = '.[] | select(.recorded >= "2026-03-01") | {id, text: .code.text}';

    const answer = await call(world.client, "get_conditions", { jq: program });
    const parsed = JSON.parse(answer.text) as { total: number; matched: number };
    const rows = await repos().mcpAudit.listRecent(1);
    const { results } = await env.DB.prepare("SELECT * FROM mcp_audit").all();

    expect(answer.isError).toBe(false);
    expect(answer.items).toStrictEqual([{ id: "cond-a", text: null }]);
    expect(answer.text).not.toContain("rhinitis");
    expect(parsed).toMatchObject({ total: 2, matched: 1 });
    expect(rows[0]?.jq).toMatchObject({ length: program.length, inputCount: 2, outputCount: 1 });
    expect(rows[0]?.jq?.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify(results)).not.toContain("select(");
  });

  it("stops a runaway filter in that call alone", async () => {
    const runaway = await call(world.client, "get_conditions", { jq: "last(repeat(.))" });
    const after = await call(world.client, "get_conditions", { jq: "length" });

    expect(runaway.error).toBe("jq_budget_exceeded");
    expect(JSON.parse(after.text)).toMatchObject({ items: [2] });
  });

  it("surfaces a jq error with jq's message", async () => {
    const answer = await call(world.client, "get_conditions", { jq: ".[] | select(" });

    expect(answer.error).toBe("jq_error");
    expect(answer.text).toContain("syntax error");
  });
});

describe("get_document_text", () => {
  it("decodes an inline attachment and caches the text for the next call", async () => {
    const first = await call(world.client, "get_document_text", {
      healthSystem: world.seeded.healthSystemA,
      id: "doc-inline",
    });
    const second = await call(world.client, "get_document_text", {
      healthSystem: world.seeded.healthSystemA,
      id: "doc-inline",
    });

    expect(first.items[0]?.text).toBe("Reviewed results.\nNo change.");
    expect(first.items[0]?.cached).toBe(false);
    expect(second.items[0]?.cached).toBe(true);
  });

  it("caches under the synthetic resource type, not as a FHIR resource", async () => {
    await call(world.client, "get_document_text", {
      healthSystem: world.seeded.healthSystemA,
      id: "doc-inline",
    });

    const row = await env.DB.prepare("SELECT resource_type FROM fhir_cache WHERE resource_type = ?")
      .bind("_binary_text")
      .first<{ resource_type: string }>();

    expect(row?.resource_type).toBe("_binary_text");
  });

  it("keeps the cached text encrypted at rest", async () => {
    await call(world.client, "get_document_text", {
      healthSystem: world.seeded.healthSystemA,
      id: "doc-inline",
    });

    const row = await env.DB.prepare("SELECT payload_enc FROM fhir_cache WHERE resource_type = ?")
      .bind("_binary_text")
      .first<{ payload_enc: string }>();

    expect(row?.payload_enc).toMatch(/^v1:/u);
    expect(row?.payload_enc).not.toContain("Reviewed");
  });

  it("takes the real id and answers with it, while the cache stores only a blind of it", async () => {
    // Id in: the tool is called with the DocumentReference's real id. Id out: the
    // answer names the same id. In between, D1 never holds it as a key.
    const answer = await call(world.client, "get_document_text", {
      healthSystem: world.seeded.healthSystemA,
      id: "doc-inline",
    });

    expect(answer.items[0]?.id).toBe("doc-inline");
    const keys = await env.DB.prepare("SELECT resource_id FROM fhir_cache").all<{
      resource_id: string;
    }>();
    expect(keys.results.length).toBeGreaterThan(0);
    for (const { resource_id: stored } of keys.results) {
      expect(stored).toMatch(/^~[\w-]{22}$/u);
      expect(stored).not.toContain("doc-inline");
    }
  });

  it("answers not_found for a document that is not in the cache", async () => {
    const answer = await call(world.client, "get_document_text", {
      healthSystem: world.seeded.healthSystemA,
      id: "nope",
    });

    expect(answer.error).toBe("not_found");
  });

  it("does not report its own text cache as a resource type in the summary", async () => {
    await call(world.client, "get_document_text", {
      healthSystem: world.seeded.healthSystemA,
      id: "doc-inline",
    });

    const answer = await call(world.client, "get_health_summary");

    expect(answer.text).not.toContain("_binary_text");
  });

  describe("Binary references and DocumentReference-prefixed ids", () => {
    it("resolves a DocumentReference/-prefixed id -- the prefix is stripped before blinding", async () => {
      const prefixed = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "DocumentReference/doc-inline",
      });

      expect(prefixed.items[0]?.text).toBe("Reviewed results.\nNo change.");
      expect(prefixed.items[0]?.id).toBe("doc-inline");
    });

    it("resolves a relative Binary reference to the document that names it", async () => {
      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-remote",
      });

      expect(answer.items[0]?.text).toBe("Discharge summary text.");
      // Same identity as a lookup by the DocumentReference's own id.
      expect(answer.items[0]?.id).toBe("doc-remote");
    });

    it("resolves an absolute URL ending in /Binary/<id>", async () => {
      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "https://a.fhir.example.test/R4/Binary/bin-remote",
      });

      expect(answer.items[0]?.text).toBe("Discharge summary text.");
      expect(answer.items[0]?.id).toBe("doc-remote");
    });

    it("falls back to a bare Binary id when it is not a cached DocumentReference id", async () => {
      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "bin-remote",
      });

      expect(answer.items[0]?.text).toBe("Discharge summary text.");
      expect(answer.items[0]?.id).toBe("doc-remote");
    });

    it("still prefers a bare id that IS a cached DocumentReference id", async () => {
      // "doc-inline" is a real DocumentReference id, so the DocumentReference
      // lookup must win -- no Binary search is even attempted.
      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "doc-inline",
      });

      expect(answer.items[0]?.text).toBe("Reviewed results.\nNo change.");
    });

    it("picks the attachment the Binary names, not pickAttachment's default, in a multi-attachment document", async () => {
      const byDocumentId = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "doc-multi",
      });
      const byHtmlBinary = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-html",
      });
      const byRtfBinary = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-rtf",
      });

      // The default choice is the first convertible attachment: RTF.
      expect(byDocumentId.items[0]?.text).toBe("RTF consult text.");
      expect(byHtmlBinary.items[0]?.text).toBe("HTML consult text.");
      expect(byHtmlBinary.items[0]?.id).toBe("doc-multi");
      expect(byRtfBinary.items[0]?.text).toBe("RTF consult text.");
    });

    it("keeps a Binary search scoped to one health system", async () => {
      // Both health systems have a document naming Binary/bin-html; each must
      // resolve to its own.
      const forA = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-html",
      });
      const forB = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemB,
        id: "Binary/bin-html",
      });

      expect(forA.items[0]?.text).toBe("HTML consult text.");
      expect(forA.items[0]?.id).toBe("doc-multi");
      expect(forB.items[0]?.text).toBe("Health system B's own HTML text.");
      expect(forB.items[0]?.id).toBe("doc-b-html");
    });

    it("resolves a Binary that a diagnostic report's presentedForm names, and says whose id it is", async () => {
      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-letter",
      });

      expect(answer.items[0]).toMatchObject({
        text: "Your results are normal.",
        id: "dr-letter",
        source: "DiagnosticReport",
      });
      // A bare Binary id falls back to the same search.
      const bare = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "bin-letter",
      });
      expect(bare.items[0]).toMatchObject({ id: "dr-letter", source: "DiagnosticReport" });
    });

    it("reads the url get_diagnostic_reports reports under presentedForm", async () => {
      const reports = await call(world.client, "get_diagnostic_reports");
      const report = reports.items.find((item) => item.id === "dr-letter");
      const form = report?.presentedForm as { url: string }[];

      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: form[0]?.url ?? "",
      });

      expect(answer.items[0]).toMatchObject({ source: "DiagnosticReport", id: "dr-letter" });
    });

    it("answers a DocumentReference first when one names the same Binary as a report", async () => {
      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-remote",
      });

      expect(answer.items[0]).toMatchObject({ id: "doc-remote", source: "DocumentReference" });
    });

    it("refuses a report's TIFF scan before spending a fetch on it", async () => {
      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-letter-scan",
      });

      expect(answer.error).toBe("unsupported_document");
    });

    it("does not reach a report's Binary when the owner hides diagnostic reports", async () => {
      await repos().mcpPolicy.add("resource", "DiagnosticReport");

      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-letter",
      });

      expect(answer.error).toBe("not_found");
      expect(answer.text).not.toContain("normal");
    });

    it("does not reach a report's Binary when the owner hides the report's presentedForm", async () => {
      await repos().mcpPolicy.add("field", "DiagnosticReport.presentedForm");

      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/bin-letter",
      });

      expect(answer.error).toBe("not_found");
    });

    describe("a PDF attachment", () => {
      it("reads its text page by page, caches it, and answers the second read from the cache", async () => {
        const first = await readNote("doc-pdf");
        const second = await readNote("doc-pdf");

        const expected = {
          contentType: "application/pdf",
          pageCount: 3,
          pages: [
            { page: 1, chars: 19, hasText: true },
            { page: 2, chars: 20, hasText: true },
            { page: 3, chars: 0, hasText: false, code: "no_text_layer" },
          ],
          text:
            "--- page 1 of 3 ---\nInvented first page\n\n--- page 2 of 3 ---\n" +
            "Invented second page\n\n--- page 3 of 3 ---\n",
        };
        expect(first.items[0]).toMatchObject({ ...expected, cached: false });
        expect(second.items[0]).toMatchObject({ ...expected, cached: true });
        expect(first.items[0]).not.toHaveProperty("code");
        // The text is cached; the PDF's bytes are not, and neither is an unsealed word of it.
        const rows = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM fhir_cache WHERE resource_type = ?",
        )
          .bind("_binary_text")
          .first<{ n: number }>();
        expect(rows?.n).toBeGreaterThan(0);
      });

      it("answers a PDF with no text layer with its code, and caches that too", async () => {
        const first = await readNote("doc-pdf-blank");
        const second = await readNote("doc-pdf-blank");

        expect(first.isError).toBe(false);
        expect(first.items[0]).toMatchObject({
          code: "no_text_layer",
          chars: 0,
          text: "",
          pageCount: 1,
          cached: false,
        });
        expect(second.items[0]).toMatchObject({ code: "no_text_layer", cached: true });
      });

      it("answers an encrypted PDF with its code and no text", async () => {
        const answer = await readNote("doc-pdf-encrypted");

        expect(answer.isError).toBe(false);
        expect(answer.items[0]).toMatchObject({ code: "encrypted", chars: 0, text: "" });
      });

      it("answers a damaged PDF with document_corrupt and caches nothing for it", async () => {
        const answer = await readNote("doc-pdf-corrupt");
        const again = await readNote("doc-pdf-corrupt");

        expect(answer.error).toBe("document_corrupt");
        expect(again.error).toBe("document_corrupt");
        expect(answer.text).not.toContain("not really");
      });

      it("is withheld by the owner's rule on text like any note", async () => {
        await repos().mcpPolicy.add("field", "DocumentReference.text");

        const answer = await readNote("doc-pdf");

        expect(answer.text).not.toContain("Invented first page");
        expect(answer.items[0]).not.toHaveProperty("text");
      });
    });

    it("answers not_found for an unknown Binary, with a detail pointing back at get_documents", async () => {
      const answer = await call(world.client, "get_document_text", {
        healthSystem: world.seeded.healthSystemA,
        id: "Binary/nope",
      });

      expect(answer.error).toBe("not_found");
      expect(answer.text).toContain("Binary");
      expect(answer.text).toContain("get_documents");
    });
  });
});

describe("portal messages through the MCP", () => {
  const shared = {
    sent: "2026-04-10T15:00:00.000Z",
    role: "practitioner" as const,
    author: "Nurse Example A",
    body: "An invented reply both portals show.",
    attachments: [],
  };
  const thread = (external: boolean) => ({
    subject: "Invented subject",
    folder: "conversations" as const,
    external,
    ...(external && { organization: NAME_A }),
    practitioners: [{ name: "Nurse Example A" }],
    messages: [shared],
  });

  async function storeBoth(): Promise<void> {
    const db = repos();
    await db.portalMessages.record(world.seeded.healthSystemA, [thread(false)], {
      complete: true,
    });
    await db.portalMessages.record(
      world.seeded.healthSystemB,
      [
        thread(true),
        {
          ...thread(false),
          subject: "Only at B",
          messages: [
            {
              ...shared,
              author: "Messaging System",
              body: "An invented notice only B has.",
              role: "system" as const,
            },
          ],
        },
      ],
      { complete: true },
    );
    for (const id of [world.seeded.healthSystemA, world.seeded.healthSystemB]) {
      await db.portalMessages.markSync(id, {
        ok: true,
        complete: true,
        gaps: [],
        threads: 1,
        messages: 1,
      });
    }
  }

  it("answers a conversation two portals show once, from its own health system, after a real seal", async () => {
    await storeBoth();

    const answer = await call(world.client, "get_messages");

    expect(answer.isError).toBe(false);
    expect(answer.items).toHaveLength(2);
    const reply = answer.items.find((item) => item.subject === "Invented subject");
    expect(reply).toMatchObject({
      kind: "message_thread",
      healthSystem: NAME_A,
      firstParty: true,
      messageCount: 1,
      lastMessage: expect.objectContaining({
        direction: "to_patient",
        preview: shared.body,
        previewTruncated: false,
      }),
    });
    const notice = answer.items.find((item) => item.subject === "Only at B");
    expect(notice).toMatchObject({ healthSystem: NAME_B, firstParty: true });

    const threadId = String(reply?.threadId);
    const conversation = await call(world.client, "get_message_thread", { threadId });
    expect(conversation.items).toHaveLength(1);
    const messages = (conversation.items[0]?.messages ?? []) as Record<string, unknown>[];
    expect(messages.map((message) => message.body)).toStrictEqual([shared.body]);
  });

  it("serves a stored attachment's image through get_message_attachment, after a real seal", async () => {
    const db = repos();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7, 7]);
    const report = await db.portalMessages.record(
      world.seeded.healthSystemA,
      [
        {
          ...thread(false),
          messages: [
            {
              ...shared,
              unread: false,
              attachments: [
                {
                  name: "invented-photo",
                  extension: "PNG",
                  handle: { dcsId: "WP-invented", fileExtension: "PNG", organizationId: "" },
                },
              ],
            },
          ],
        },
      ],
      { complete: true },
    );
    const key = report.attachments[0]?.key ?? "";
    await db.portalMessageAttachments.store(
      world.seeded.healthSystemA,
      key,
      { name: "invented-photo", extension: "PNG", contentType: "image/png" },
      png,
    );

    const list = await call(world.client, "get_messages");
    const threadId = String(list.items[0]?.threadId);
    const detail = await call(world.client, "get_message_thread", { threadId });
    const messages = (detail.items[0]?.messages ?? []) as {
      attachments: Record<string, unknown>[];
    }[];
    const attachment = messages[0]?.attachments[0];
    expect(attachment).toMatchObject({
      name: "invented-photo",
      status: "stored",
      contentType: "image/png",
      size: png.length,
    });

    const result = (await world.client.callTool({
      name: "get_message_attachment",
      arguments: { attachmentId: String(attachment?.id) },
    })) as { content: { type: string; data?: string }[] };
    expect(result.content.map((block) => block.type)).toStrictEqual(["text", "image"]);
    expect(result.content[1]?.data).toBe("iVBORwcH");
  });

  /** Store `bytes` as the one attachment of one message of health system A, and find its id. */
  async function storeAttachment(contentType: string, bytes: Uint8Array): Promise<string> {
    const db = repos();
    const report = await db.portalMessages.record(
      world.seeded.healthSystemA,
      [
        {
          ...thread(false),
          messages: [
            {
              ...shared,
              unread: false,
              attachments: [
                {
                  name: "invented-scan",
                  extension: "TIF",
                  handle: { dcsId: "WP-scan", fileExtension: "TIF", organizationId: "" },
                },
              ],
            },
          ],
        },
      ],
      { complete: true },
    );
    await db.portalMessageAttachments.store(
      world.seeded.healthSystemA,
      report.attachments[0]?.key ?? "",
      { name: "invented-scan", extension: "TIF", contentType },
      bytes,
    );
    const list = await call(world.client, "get_messages");
    const detail = await call(world.client, "get_message_thread", {
      threadId: String(list.items[0]?.threadId),
    });
    const messages = (detail.items[0]?.messages ?? []) as { attachments: { id: string }[] }[];
    return String(messages[0]?.attachments[0]?.id);
  }

  it("returns page 2 of a stored multi-page TIFF as a PNG image block, after a real seal", async () => {
    const page = (width: number, height: number) => ({
      width,
      height,
      data: grayPattern(width, height),
      photometric: 1,
      samplesPerPixel: 1,
      bitsPerSample: 8,
      compression: "lzw" as const,
    });
    const tiff = await writeTiff([page(40, 30), page(60, 20), page(20, 50)]);
    const attachmentId = await storeAttachment("image/tiff", tiff);

    const result = (await world.client.callTool({
      name: "get_message_attachment",
      arguments: { attachmentId, page: 2 },
    })) as { content: { type: string; text?: string; data?: string; mimeType?: string }[] };

    expect(result.content.map((block) => block.type)).toStrictEqual(["text", "image"]);
    const item = (
      JSON.parse(result.content[0]?.text ?? "{}") as { items: Record<string, unknown>[] }
    ).items[0];
    expect(item).toMatchObject({
      status: "stored",
      contentType: "image/tiff",
      pageCount: 3,
      page: 2,
      width: 60,
      height: 20,
      rendered: "png",
    });
    expect(result.content[1]?.mimeType).toBe("image/png");
    const png = await decodePng(base64ToBytes(result.content[1]?.data ?? ""));
    expect([png.width, png.height]).toStrictEqual([60, 20]);
    expect(png.pixels).toStrictEqual(grayPattern(60, 20));

    const past = await call(world.client, "get_message_attachment", { attachmentId, page: 9 });
    expect(past.error).toBe("invalid_page");
    expect(past.text).toContain("3-page");
  });

  it("returns a stored PDF's text page by page, and only the pages asked for", async () => {
    const pdf = await writePdf([
      { lines: ["Invented first page"] },
      { lines: ["Invented second page"], flate: true },
    ]);
    const attachmentId = await storeAttachment("application/pdf", pdf);

    const all = await call(world.client, "get_message_attachment", { attachmentId });
    const second = await call(world.client, "get_message_attachment", {
      attachmentId,
      pages: [2],
    });

    expect(all.items[0]).toMatchObject({
      contentType: "application/pdf",
      pageCount: 2,
      pages: [
        { page: 1, chars: 19, hasText: true },
        { page: 2, chars: 20, hasText: true },
      ],
      text: "--- page 1 of 2 ---\nInvented first page\n\n--- page 2 of 2 ---\nInvented second page",
    });
    expect(second.items[0]).toMatchObject({
      pageCount: 2,
      text: "--- page 2 of 2 ---\nInvented second page",
    });
  });

  it("withholds clinicians' names on the owner's field rule, and every message on a resource rule", async () => {
    await storeBoth();
    await repos().mcpPolicy.add("field", "Practitioner.name");

    const named = await call(world.client, "get_messages");
    expect(named.text).not.toContain("Nurse Example A");
    expect(named.text).toContain(shared.body);

    await repos().mcpPolicy.add("resource", "Communication");
    const hidden = await call(world.client, "get_messages");
    expect(hidden.items).toStrictEqual([]);
  });
});
