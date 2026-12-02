// What a stateless daily assistant would and would not have caught: a replay of
// a three-day timeline against the real sync and the real MCP tools.
//
// The assistant runs once a day at 14:00 UTC, keeps nothing between runs, and
// calls `get_changes` the way docs/mcp.md recommends ("The recommended daily
// call"): `since` = now minus 48 hours, dropping the `changeId`s it already
// raised; or, keeping nothing at all, `since` = now minus 25 hours. Before that
// it makes the cheap health check: `get_sync_status` projected to what is not
// healthy.
//
// Between the checks the clock walks through the cron's own instants (UTC):
// the hourly pass at minute 7 (`runTokenKeepalive`, then `runCalendarSync` --
// FHIR encounters plus the patient-portal pass: visits, messages, then the
// referrals, upcoming-orders and documents pages -- then `sweepAlerts`), and
// the full refresh at minute 23 of hours 2, 6, 10, 14, 18 and 22
// (`runFullRefresh`, `runCalendarSync`, `sweepAlerts`), in the order
// `worker/src/sync/scheduled.ts` runs them. Left out: the ten-minute portal
// keepalive (it never reads anything), the Google Health step (it touches
// nothing this replay reads) and the prune (nothing here is old enough).
//
// The FHIR organisation is the in-memory stub of `./helpers.ts`. The portal is
// the fake adapter of `../portal/helpers.ts` for visits and messages, but its
// three list pages run the REAL parsers (`loadReferrals`, `loadUpcomingOrders`,
// `loadPortalDocuments`) over synthetic portal JSON (the unit suite's
// `page-fixtures.ts`), so which result is opened, and which gap is recorded,
// is decided by the code under test and not by this file.
//
// Everything here is synthetic: the health system, the clinician, the study
// names, the codes and the dates.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { beforeEach, describe, expect, it } from "vitest";

import { loadPortalDocuments } from "../../../src/ehr/mychart/documents.ts";
import { loadUpcomingOrders } from "../../../src/ehr/mychart/orders.ts";
import { loadReferrals } from "../../../src/ehr/mychart/referrals.ts";
import { PATHS } from "../../../src/ehr/mychart/wire.ts";
import { AppError } from "../../../src/lib/errors.ts";
import { makeToolDeps } from "../../../src/mcp/deps-d1.ts";
import { registerTools } from "../../../src/mcp/tools/index.ts";
import { sweepAlerts } from "../../../src/sync/alerts.ts";
import { runCalendarSync } from "../../../src/sync/calendar-sync.ts";
import { runFullRefresh } from "../../../src/sync/full-refresh.ts";
import { runTokenKeepalive } from "../../../src/sync/keepalive.ts";
import {
  NONCE,
  documentsState,
  fakePost,
  referralDetailsAnswer,
  referralListAnswer,
  referralToken,
  resultDetailsAnswer,
  upkeepAnswer,
} from "../../unit/ehr/mychart/page-fixtures.ts";
import { fakePortal, seedPortalAccount } from "../portal/helpers.ts";

import {
  fhirServer,
  referencePool,
  resetSyncDb,
  searchBundle,
  seedConnectedHealthSystem,
  seedGoogle,
  seedSettings,
  stubUpstreams,
  syncCtx,
} from "./helpers.ts";

import type { Ctx } from "../../../src/db/client.ts";
import type { PortalAdapter, PortalThread } from "../../../src/ehr/mychart/index.ts";
import type { PagePost } from "../../../src/ehr/mychart/pages.ts";
import type { SyncDeps } from "../../../src/sync/deps.ts";
import type {
  DocSeed,
  PagesState,
  ReferralSeed,
  ResultSeed,
} from "../../unit/ehr/mychart/page-fixtures.ts";
import type { FakePortal } from "../portal/helpers.ts";
import type { FhirServer } from "./helpers.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type * as fhir4 from "fhir/r4";

beforeEach(resetSyncDb);

// --- the timeline (UTC) ------------------------------------------------------------

const HOUR = 3600;
const DAY = 86_400;
/** Day 1, 00:00 UTC: 2026-06-10T00:00:00Z. */
const DAY1 = Date.UTC(2026, 5, 10) / 1000;

/** Unix seconds of `hh:mm` UTC on day `day` (1 = 2026-06-10). */
function at(day: number, hh: number, mm = 0): number {
  return DAY1 + (day - 1) * DAY + hh * HOUR + mm * 60;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** Two days of ordinary syncing before Day 1, so every pair is tracking. */
const START = at(-1, 0);
const RESULT_POSTED = at(1, 1, 30);
const NOTICE_SENT = at(1, 3);
const ORDERS_PLACED = at(1, 16, 18);
const PATIENT_WROTE = at(2, 4, 49);
const CARE_TEAM_REPLIED = at(2, 15, 10);
const SCAN_ATTACHED = at(2, 18);
const AUTH_NOTICE_POSTED = at(2, 18);
const CHECKS = [at(1, 14), at(2, 14), at(3, 14)] as const;

const HOST = "fhir.a.example.test";

interface Variant {
  /** When the owner opens the Day 1 result in the portal; null: never. */
  resultReadAt: number | null;
  /** Both upstreams failing for [from, to). */
  outage?: { from: number; to: number };
}

// --- the FHIR side -----------------------------------------------------------------

const PATIENT = "Patient/patient-a";
const REQUESTER = "Practitioner/prac-ada";

function report(
  id: string,
  name: string,
  effective: string,
  issued: string,
): fhir4.DiagnosticReport {
  return {
    resourceType: "DiagnosticReport",
    id,
    status: "final",
    subject: { reference: PATIENT },
    category: [{ text: "Example Diagnostics" }],
    code: { text: name },
    effectiveDateTime: effective,
    issued,
  };
}

function note(id: string, description: string, date: string): fhir4.DocumentReference {
  return {
    resourceType: "DocumentReference",
    id,
    status: "current",
    subject: { reference: PATIENT },
    type: { text: "Example Note Type" },
    category: [{ coding: [{ code: "clinical-note" }], text: "Clinical Note" }],
    date,
    description,
    content: [{ attachment: { contentType: "text/html", url: `Binary/bin-${id}` } }],
  };
}

function order(
  id: string,
  name: string,
  category: string,
  authoredOn: string,
): fhir4.ServiceRequest {
  return {
    resourceType: "ServiceRequest",
    id,
    status: "active",
    intent: "order",
    subject: { reference: PATIENT },
    encounter: { reference: "Encounter/enc-followup" },
    category: [{ text: category }],
    code: { text: name },
    authoredOn,
    requester: { reference: REQUESTER },
  };
}

const OLD_REPORT = report(
  "dr-old",
  "EXAMPLE OLDER PANEL",
  "2026-04-01T09:00:00Z",
  "2026-04-01T12:00:00Z",
);
const STUDY_REPORT = report(
  "dr-study",
  "EXAMPLE DIAGNOSTIC STUDY",
  "2026-05-31T22:00:00Z",
  iso(RESULT_POSTED),
);
const OLD_NOTE = note("doc-old", "Invented older visit note", "2026-04-02T10:00:00Z");
const STUDY_NOTE = note("doc-study", "Invented study interpretation note", "2026-05-31T22:00:00Z");
const OLD_ORDER = order("sr-old", "EXAMPLE OLDER PANEL", "Laboratory", "2026-03-20T15:00:00Z");
const DAY_STUDY = order(
  "sr-day-study",
  "EXAMPLE DAYTIME STUDY",
  "Example Procedures",
  iso(ORDERS_PLACED),
);
const LAB_TEST = order("sr-lab", "EXAMPLE LAB TEST", "Laboratory", iso(ORDERS_PLACED));

function searchable(): fhir4.CapabilityStatementRestResource[] {
  const type = (
    name: fhir4.CapabilityStatementRestResource["type"],
    params: string[],
  ): fhir4.CapabilityStatementRestResource => ({
    type: name,
    interaction: [{ code: "read" }, { code: "search-type" }],
    searchParam: params.map((param) => ({
      name: param,
      type: param === "patient" ? "reference" : "token",
    })),
  });
  return [
    type("DiagnosticReport", ["patient"]),
    type("DocumentReference", ["patient", "category"]),
    type("ServiceRequest", ["patient"]),
  ];
}

/** What the organisation answers at `now`. */
function applyFhir(server: FhirServer, now: number): void {
  server.searches.set(
    "DiagnosticReport",
    searchBundle(now >= RESULT_POSTED ? [OLD_REPORT, STUDY_REPORT] : [OLD_REPORT]),
  );
  server.searches.set(
    "DocumentReference",
    searchBundle(now >= RESULT_POSTED ? [OLD_NOTE, STUDY_NOTE] : [OLD_NOTE]),
  );
  server.searches.set(
    "ServiceRequest",
    searchBundle(now >= ORDERS_PLACED ? [OLD_ORDER, DAY_STUDY, LAB_TEST] : [OLD_ORDER]),
  );
}

function inOutage(now: number, variant: Variant): boolean {
  return variant.outage !== undefined && now >= variant.outage.from && now < variant.outage.to;
}

// --- the portal side -----------------------------------------------------------------

function message(
  sent: number,
  role: PortalThread["messages"][number]["role"],
  body: string,
  unread: boolean,
): PortalThread["messages"][number] {
  return { sent: iso(sent), role, body, attachments: [], unread };
}

function threadsAt(now: number): PortalThread[] {
  const threads: PortalThread[] = [
    {
      subject: "Invented older question",
      folder: "conversations",
      external: false,
      practitioners: [{ name: "Nurse Example A" }],
      messages: [
        message(at(-20, 9), "patient", "An invented older question.", false),
        message(at(-20, 11), "practitioner", "An invented older answer.", false),
      ],
    },
  ];
  if (now >= NOTICE_SENT) {
    threads.push({
      subject: "New test result",
      folder: "automated",
      external: false,
      practitioners: [],
      messages: [
        message(NOTICE_SENT, "system", "An invented notice that a new result is available.", true),
      ],
    });
  }
  if (now >= PATIENT_WROTE) {
    const messages = [
      message(PATIENT_WROTE, "patient", "An invented question about the study.", false),
    ];
    if (now >= CARE_TEAM_REPLIED) {
      messages.push({
        ...message(
          CARE_TEAM_REPLIED,
          "practitioner",
          "An invented reply from the care team.",
          true,
        ),
        author: "Nurse Example A",
      });
    }
    threads.push({
      subject: "Invented question about the study",
      folder: "conversations",
      external: false,
      practitioners: [{ name: "Nurse Example A" }],
      messages,
    });
  }
  return threads;
}

const OLD_REFERRAL: ReferralSeed = {
  n: 1,
  creationDate: "3/1/2026",
  start: "3/1/2026",
  end: "9/1/2026",
};
const NEW_REFERRALS: { seed: ReferralSeed; type: string; services: string[] }[] = [
  { n: 2, type: "Example Specialty Line A", services: ["ZZ001 - INVENTED OVERNIGHT SERVICE"] },
  { n: 3, type: "Example Specialty Line B", services: ["ZZ002 - INVENTED DAYTIME SERVICE"] },
  { n: 4, type: "Example Equipment Line C", services: ["ZZ003 - INVENTED EQUIPMENT SERVICE"] },
].map(({ n, type, services }) => ({
  seed: { n, creationDate: "6/10/2026", start: "6/10/2026", end: "12/10/2026" },
  type,
  services,
}));

const SCAN_DCS = "WP-24scan-replay-24x";
const OLD_RESULT: ResultSeed = { n: 1, name: "EXAMPLE OLDER PANEL", type: "LAB", read: "Read" };

function studyResult(now: number, variant: Variant): ResultSeed {
  const read = variant.resultReadAt !== null && now >= variant.resultReadAt;
  return {
    n: 2,
    name: "EXAMPLE DIAGNOSTIC STUDY",
    type: "PROCEDURE",
    read: read ? "Read" : "New",
    // Ten days before Day 1, as the FHIR report: a recent result, re-checked daily.
    date: "2026-05-31T22:00:00Z",
  };
}

/** What the portal's list pages answer at `now`. A fresh state per call: `fakePost` pages by call count. */
function pagesAt(now: number, variant: Variant): PagesState {
  const documents: DocSeed[] = [
    { n: 1, docType: "Invented Form Type", docDesc: "Invented older form" },
  ];
  if (now >= AUTH_NOTICE_POSTED) {
    documents.push({
      n: 2,
      docType: "Invented Authorization Notice",
      docDesc: "Invented authorization notice",
      isNew: true,
    });
  }
  const results: ResultSeed[] = [OLD_RESULT];
  if (now >= RESULT_POSTED) results.push(studyResult(now, variant));
  const state = documentsState({ letters: [{ n: 1 }], documents, results });
  state.resultDetails.set(`WP-24res-001-24x`, resultDetailsAnswer(OLD_RESULT, []));
  state.resultDetails.set(
    `WP-24res-002-24x`,
    resultDetailsAnswer(
      studyResult(now, variant),
      now >= SCAN_ATTACHED ? [{ dcsId: SCAN_DCS, ext: "TIF" }] : [],
    ),
  );

  const referrals = [
    OLD_REFERRAL,
    ...(now >= ORDERS_PLACED ? NEW_REFERRALS.map((r) => r.seed) : []),
  ];
  state.answers.set(PATHS.referralList, referralListAnswer(referrals));
  state.referralDetails.set(
    referralToken(1),
    referralDetailsAnswer(OLD_REFERRAL, {
      type: "Example Older Care Line",
      services: ["ZZ000 - INVENTED OLDER SERVICE"],
    }),
  );
  for (const referral of NEW_REFERRALS) {
    state.referralDetails.set(
      referralToken(referral.seed.n),
      referralDetailsAnswer(referral.seed, { type: referral.type, services: referral.services }),
    );
  }

  state.answers.set(
    PATHS.healthUpkeep,
    upkeepAnswer([
      { key: "old", name: "EXAMPLE OLDER SCREENING", ordered: "2026-03-20", latest: "2026-09-01" },
      ...(now >= ORDERS_PLACED
        ? [
            {
              key: "overnight",
              name: "EXAMPLE OVERNIGHT STUDY",
              ordered: "2026-06-10",
              latest: "2026-07-10",
              group: "Procedure" as const,
              instructions: "<p>Invented preparation instructions for the overnight study.</p>",
            },
          ]
        : []),
    ]),
  );
  return state;
}

/** The fake adapter, with the real list-page parsers over the synthetic JSON of `now`. */
function adapterOver(portal: FakePortal, now: () => number, variant: Variant): PortalAdapter {
  const post = (): PagePost => fakePost(pagesAt(now(), variant));
  return {
    ...portal.adapter,
    client: (endpoint, jar, deps) => ({
      ...portal.adapter.client(endpoint, jar, deps),
      loadReferrals: (plan, twins) => loadReferrals(post(), plan, twins),
      loadUpcomingOrders: (twins) => loadUpcomingOrders(post(), () => NONCE, twins),
      loadPortalDocuments: (plan, twins) => loadPortalDocuments(post(), () => NONCE, plan, twins),
    }),
  };
}

function applyPortal(portal: FakePortal, now: number, variant: Variant): void {
  portal.threads = threadsAt(now);
  const down = inOutage(now, variant);
  const unreachable = new AppError("portal_unreachable", "synthetic outage");
  portal.loadError = down ? unreachable : null;
  portal.messagesError = down ? unreachable : null;
}

// --- the harness -----------------------------------------------------------------------

interface Replay {
  ctx: Ctx;
  time: { now: () => number; set: (seconds: number) => void };
  server: FhirServer;
  portal: FakePortal;
  deps: SyncDeps;
  variant: Variant;
  healthSystemId: string;
  /** The next cron instant not yet run. */
  cursor: number;
}

async function start(variant: Variant): Promise<Replay> {
  const state = { at: START };
  const time = {
    now: () => state.at,
    set: (seconds: number) => {
      state.at = seconds;
    },
  };
  const ctx = syncCtx({ now: time.now });
  const seeded = await seedConnectedHealthSystem(ctx, {
    host: HOST,
    displayName: "Example Health",
    accessTtlSeconds: 30 * DAY,
  });
  await seedGoogle(ctx, 30 * DAY);
  await seedSettings(ctx);
  await seedPortalAccount(ctx, seeded.healthSystemId);
  const server = fhirServer({ resources: referencePool(), patientId: seeded.patientId });
  server.capability = {
    ...server.capability,
    rest: [
      {
        mode: "server",
        resource: [...(server.capability.rest?.[0]?.resource ?? []), ...searchable()],
      },
    ],
  };
  server.resources.set(PATIENT, {
    resourceType: "Patient",
    id: "patient-a",
    name: [{ family: "Testperson" }],
  });
  server.resources.set(REQUESTER, {
    resourceType: "Practitioner",
    id: "prac-ada",
    name: [{ family: "Example", given: ["Ada"], prefix: ["Dr."] }],
  });
  const portal = fakePortal({ alive: true });
  const upstreams = stubUpstreams({ [HOST]: server });
  // An outage is the whole organisation down: every FHIR call (reads, searches,
  // discovery and the token endpoint alike) answers 503.
  const fhirFetch = upstreams.deps.fetchImpl ?? fetch;
  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const fhir = url.hostname === HOST || url.hostname === `auth.${HOST}`;
    return fhir && inOutage(time.now(), variant)
      ? Promise.resolve(new Response("synthetic outage", { status: 503 }))
      : fhirFetch(input, init);
  };
  return {
    ctx,
    time,
    server,
    portal,
    deps: { ...upstreams.deps, fetchImpl, portalAdapter: adapterOver(portal, time.now, variant) },
    variant,
    healthSystemId: seeded.healthSystemId,
    cursor: START,
  };
}

/** The cron instants in [from, to]: the hourly pass at :07, the full refresh at :23 every fourth hour from 02. */
function ticks(from: number, to: number): { at: number; full: boolean }[] {
  const out: { at: number; full: boolean }[] = [];
  for (let hour = Math.floor(from / HOUR) * HOUR; hour <= to; hour += HOUR) {
    const hourly = hour + 7 * 60;
    if (hourly >= from && hourly <= to) out.push({ at: hourly, full: false });
    const full = hour + 23 * 60;
    const hh = new Date(hour * 1000).getUTCHours();
    if (hh % 4 === 2 && full >= from && full <= to) out.push({ at: full, full: true });
  }
  return out;
}

/** Run every cron instant up to `until`, then leave the clock there. */
async function runUntil(r: Replay, until: number): Promise<void> {
  for (const tick of ticks(r.cursor, until)) {
    r.time.set(tick.at);
    applyFhir(r.server, tick.at);
    applyPortal(r.portal, tick.at, r.variant);
    if (tick.full) await runFullRefresh(r.ctx, { trigger: "full", deps: r.deps });
    else await runTokenKeepalive(r.ctx, r.deps);
    await runCalendarSync(r.ctx, { trigger: "calendar", deps: r.deps });
    await sweepAlerts(r.ctx, r.deps);
  }
  r.cursor = until + 1;
  r.time.set(until);
}

async function connect(r: Replay): Promise<Client> {
  const server = new McpServer({ name: "Healthy", version: "test" });
  registerTools(
    server,
    makeToolDeps({
      env: r.ctx.env,
      caller: { clientId: "client-replay", grantId: "grant-replay" },
      now: r.time.now,
    }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "replay", version: "0" });
  await client.connect(clientTransport);
  return client;
}

type Answer = Record<string, unknown> & { items: Record<string, unknown>[]; warnings: string[] };

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Answer> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  return JSON.parse(first?.type === "text" ? first.text : "{}") as Answer;
}

// --- the daily assistant -------------------------------------------------------------------

/** The health check a daily run makes first: only the rows that are not healthy. */
const NOT_HEALTHY =
  '.[] | select(.kind == "alert" or .kind == "failing_streak" or (.kind == "health_system" and .healthy == false))';

type Change = Record<string, unknown>;

interface CheckRun {
  client: Client;
  /** `since` = now minus 48 hours, as the server answered it. */
  raw48: Answer;
  /** The same changes, less the `changeId`s an earlier run already raised. */
  deduped: Change[];
  /** `since` = now minus 25 hours: the assistant that keeps nothing at all. */
  memoryless: Answer;
  notHealthy: Change[];
}

/** A stateless daily assistant. All it remembers is which `changeId`s it raised. */
function assistant(): { check: (r: Replay, now: number) => Promise<CheckRun> } {
  const raised = new Set<unknown>();
  return {
    check: async (r, now) => {
      await runUntil(r, now);
      const client = await connect(r);
      const raw48 = await call(client, "get_changes", { since: iso(now - 48 * HOUR) });
      const memoryless = await call(client, "get_changes", { since: iso(now - 25 * HOUR) });
      const health = await call(client, "get_sync_status", { jq: NOT_HEALTHY });
      const deduped = raw48.items.filter((change) => !raised.has(change.changeId));
      for (const change of raw48.items) raised.add(change.changeId);
      return { client, raw48, deduped, memoryless, notHealthy: health.items };
    },
  };
}

/** A change as a person reads it: type, kind, label, owning tool, when it was detected. */
function rows(changes: readonly Change[]): unknown[][] {
  return changes.map((change) => [change.type, change.kind, change.label, change.tool, change.at]);
}

type Row = (detected: number) => unknown[];

const row =
  (type: string, kind: string, label: string, tool: string): Row =>
  (detected) => [type, kind, label, tool, iso(detected)];

const REPORT = row("DiagnosticReport", "new", "EXAMPLE DIAGNOSTIC STUDY", "get_diagnostic_reports");
const NOTE = row("DocumentReference", "new", "Invented study interpretation note", "get_documents");
const NOTICE = row("portal_message", "new_thread", "New test result", "get_messages");
const REFERRAL_A = row("portal_referral", "new", "Example Specialty Line A", "get_referrals");
const REFERRAL_B = row("portal_referral", "new", "Example Specialty Line B", "get_referrals");
const REFERRAL_C = row("portal_referral", "new", "Example Equipment Line C", "get_referrals");
const OVERNIGHT = row("portal_order", "new", "EXAMPLE OVERNIGHT STUDY", "get_portal_orders");
const DAY_ORDER = row("ServiceRequest", "new", "EXAMPLE DAYTIME STUDY", "get_service_requests");
const LAB_ORDER = row("ServiceRequest", "new", "EXAMPLE LAB TEST", "get_service_requests");
const QUESTION = row(
  "portal_message",
  "new_thread",
  "Invented question about the study",
  "get_messages",
);
const REPLY = row(
  "portal_message",
  "new_message",
  "Invented question about the study",
  "get_messages",
);
const AUTH_NOTICE = row(
  "portal_document",
  "new",
  "Invented authorization notice",
  "get_portal_documents",
);
const SCAN = row("portal_document", "new", "EXAMPLE DIAGNOSTIC STUDY", "get_portal_documents");

/** The first pass of each kind after an event: when the sync detects it. */
const FHIR_AFTER_RESULT = at(1, 2, 23);
const PORTAL_AFTER_NOTICE = at(1, 3, 7);
const PORTAL_AFTER_ORDERS = at(1, 17, 7);
const FHIR_AFTER_ORDERS = at(1, 18, 23);
const PORTAL_AFTER_PATIENT = at(2, 5, 7);
const PORTAL_AFTER_REPLY = at(2, 16, 7);
const PORTAL_AFTER_AUTH = at(2, 18, 7);

/** The change whose label is this, in a run's answer. */
function changeLabelled(changes: readonly Change[], label: string, type?: string): Change {
  const found = changes.find(
    (change) => change.label === label && (type === undefined || change.type === type),
  );
  if (found === undefined) throw new Error(`no change labelled ${label}`);
  return found;
}

/** Follow a change to its owning tool, and return the full item that tool serves. */
async function follow(client: Client, change: Change): Promise<Change> {
  if (change.type === "portal_message") {
    const thread = await call(client, "get_message_thread", { threadId: change.threadId });
    const [item] = thread.items;
    if (item === undefined) throw new Error("no thread");
    return item;
  }
  const answer = await call(client, String(change.tool));
  const item = answer.items.find((candidate) => candidate.id === change.id);
  if (item === undefined)
    throw new Error(`${String(change.tool)} does not serve ${String(change.id)}`);
  return item;
}

/** The standing gap of the one unread result: it is not opened, so its scans are unknown. */
function unreadGap(healthSystemId: string): string {
  return `portal_page_gap:${healthSystemId}:documents:result_details:unread_not_opened:1`;
}

const OUTAGE = { from: at(1, 15), to: at(3, 12) };
/** The first pass of each kind inside the outage. */
const PORTAL_FIRST_FAILED = iso(at(1, 15, 7));
const FHIR_FIRST_FAILED = iso(at(1, 18, 23));

// --- the replays -----------------------------------------------------------------------------

describe("a stateless daily check, replayed over three days", () => {
  it("catches the result, the orders, the referrals, the messages and a late scan, by detection time", async () => {
    // Variant A: the owner opens the result on Day 2 at 08:00, before its scan is attached.
    const r = await start({ resultReadAt: at(2, 8) });
    const daily = assistant();

    // --- check #1, Day 1 14:00 UTC
    const first = await daily.check(r, CHECKS[0]);
    // The precondition every "not returned" below rests on: every pair is
    // tracking, and has been since before the 48-hour window opened.
    // The one warning is the expected standing gap: the study result is still
    // unread, so it is not opened and its scans are unknown.
    expect(first.raw48.warnings).toStrictEqual([unreadGap(r.healthSystemId)]);
    expect(first.raw48.coverage).toStrictEqual([]);
    const tracking = first.raw48.trackingSince as {
      default: string;
      exceptions: { trackingSince: string | null }[];
    };
    for (const exception of tracking.exceptions) {
      expect(exception.trackingSince).not.toBeNull();
      expect(Date.parse(exception.trackingSince ?? "")).toBeLessThanOrEqual(
        (CHECKS[0] - 48 * HOUR) * 1000,
      );
    }
    expect(Date.parse(tracking.default)).toBeLessThanOrEqual((CHECKS[0] - 48 * HOUR) * 1000);
    expect(first.notHealthy).toStrictEqual([]);

    // The clinical dates are ten days old; the changes are dated when they were found.
    const checkOne = [
      REPORT(FHIR_AFTER_RESULT),
      NOTE(FHIR_AFTER_RESULT),
      NOTICE(PORTAL_AFTER_NOTICE),
    ];
    expect(rows(first.deduped)).toStrictEqual(checkOne);
    expect(rows(first.memoryless.items)).toStrictEqual(checkOne);

    const report = await follow(
      first.client,
      changeLabelled(first.deduped, "EXAMPLE DIAGNOSTIC STUDY"),
    );
    expect(report).toMatchObject({
      id: "dr-study",
      status: "final",
      effective: "2026-05-31T22:00:00Z",
      firstSeenAt: iso(FHIR_AFTER_RESULT),
    });
    const studyNote = await follow(
      first.client,
      changeLabelled(first.deduped, "Invented study interpretation note"),
    );
    expect(studyNote).toMatchObject({ id: "doc-study", date: "2026-05-31T22:00:00Z" });
    const notice = await follow(first.client, changeLabelled(first.deduped, "New test result"));
    expect(notice).toMatchObject({ folder: "automated", unreadCount: 1 });

    // --- check #2, Day 2 14:00 UTC
    const second = await daily.check(r, CHECKS[1]);
    expect(second.notHealthy).toStrictEqual([]);
    expect(second.raw48.warnings).toStrictEqual([]);
    const checkTwo = [
      REFERRAL_A(PORTAL_AFTER_ORDERS),
      REFERRAL_B(PORTAL_AFTER_ORDERS),
      REFERRAL_C(PORTAL_AFTER_ORDERS),
      OVERNIGHT(PORTAL_AFTER_ORDERS),
      DAY_ORDER(FHIR_AFTER_ORDERS),
      LAB_ORDER(FHIR_AFTER_ORDERS),
      QUESTION(PORTAL_AFTER_PATIENT),
    ];
    // The 48-hour window returns check #1's changes again; the dedupe drops them.
    expect(rows(second.raw48.items)).toStrictEqual([...checkOne, ...checkTwo]);
    expect(rows(second.deduped)).toStrictEqual(checkTwo);
    // The 25-hour window starts after check #1's detections: the same new changes, none of #1's.
    expect(rows(second.memoryless.items)).toStrictEqual(checkTwo);

    for (const [label, category] of [
      ["EXAMPLE DAYTIME STUDY", "Example Procedures"],
      ["EXAMPLE LAB TEST", "Laboratory"],
    ] as const) {
      const placed = await follow(second.client, changeLabelled(second.deduped, label));
      expect(placed).toMatchObject({
        authoredOn: iso(ORDERS_PLACED),
        requester: "Dr. Ada Example",
        firstSeenAt: iso(FHIR_AFTER_ORDERS),
      });
      expect(placed.category).toStrictEqual([category]);
    }
    const overnight = await follow(
      second.client,
      changeLabelled(second.deduped, "EXAMPLE OVERNIGHT STUDY"),
    );
    expect(overnight).toMatchObject({
      status: "upcoming",
      orderedAt: "2026-06-10",
      latestDate: "2026-07-10",
      instructions: "Invented preparation instructions for the overnight study.",
    });
    const services = [
      ["Example Specialty Line A", "ZZ001", "INVENTED OVERNIGHT SERVICE"],
      ["Example Specialty Line B", "ZZ002", "INVENTED DAYTIME SERVICE"],
      ["Example Equipment Line C", "ZZ003", "INVENTED EQUIPMENT SERVICE"],
    ] as const;
    for (const [label, code, description] of services) {
      const referral = await follow(second.client, changeLabelled(second.deduped, label));
      expect(referral).toMatchObject({
        status: "open",
        validFrom: "2026-06-10",
        validThrough: "2026-12-10",
        services: [{ code, description }],
        authorizationVisible: false,
        authorization: null,
        firstSeenAt: iso(PORTAL_AFTER_ORDERS),
      });
    }
    const question = await follow(
      second.client,
      changeLabelled(second.deduped, "Invented question about the study"),
    );
    expect(question.messages).toMatchObject([{ direction: "from_patient" }]);

    // --- check #3, Day 3 14:00 UTC
    const third = await daily.check(r, CHECKS[2]);
    expect(third.notHealthy).toStrictEqual([]);
    // The scan attached at Day 2 18:00 to a result already opened at 08:07 is
    // found by the daily re-check of a recent result, on the first pass at
    // least a day after that opening: Day 3 08:07, 14 h 07 min after it was
    // attached, and reported by this check.
    const rechecked = at(3, 8, 7);
    const checkThree = [REPLY(PORTAL_AFTER_REPLY), AUTH_NOTICE(PORTAL_AFTER_AUTH), SCAN(rechecked)];
    expect(rows(third.deduped)).toStrictEqual(checkThree);
    expect(rows(third.memoryless.items)).toStrictEqual(checkThree);

    const reply = await follow(
      third.client,
      changeLabelled(third.deduped, "Invented question about the study"),
    );
    expect(reply.messages).toMatchObject([
      { direction: "from_patient" },
      { direction: "to_patient", unread: true, body: "An invented reply from the care team." },
    ]);
    const authorization = await follow(
      third.client,
      changeLabelled(third.deduped, "Invented authorization notice"),
    );
    expect(authorization).toMatchObject({
      kind: "document",
      docType: "Invented Authorization Notice",
      unread: true,
      firstSeenAt: iso(PORTAL_AFTER_AUTH),
    });

    const scan = await follow(
      third.client,
      changeLabelled(third.deduped, "EXAMPLE DIAGNOSTIC STUDY", "portal_document"),
    );
    expect(scan).toMatchObject({
      kind: "result_scan",
      fileExtension: "TIF",
      firstSeenAt: iso(rechecked),
    });
    expect(third.raw48.coverage).toStrictEqual([]);
    expect(third.raw48.warnings).toStrictEqual([]);
  }, 300_000);

  it("reports the scan when the owner reads the result after the scan was attached", async () => {
    // Variant A': read on Day 2 at 20:00, two hours after the scan was attached.
    const r = await start({ resultReadAt: at(2, 20) });
    const daily = assistant();
    await daily.check(r, CHECKS[0]);
    await daily.check(r, CHECKS[1]);
    const third = await daily.check(r, CHECKS[2]);

    const opened = at(2, 20, 7);
    const checkThree = [REPLY(PORTAL_AFTER_REPLY), AUTH_NOTICE(PORTAL_AFTER_AUTH), SCAN(opened)];
    expect(rows(third.deduped)).toStrictEqual(checkThree);
    expect(rows(third.memoryless.items)).toStrictEqual(checkThree);
    const scan = await follow(
      third.client,
      changeLabelled(third.deduped, "EXAMPLE DIAGNOSTIC STUDY", "portal_document"),
    );
    expect(scan).toMatchObject({
      kind: "result_scan",
      result: { name: "EXAMPLE DIAGNOSTIC STUDY", type: "PROCEDURE" },
      fileExtension: "TIF",
      contentType: "image/tiff",
      firstSeenAt: iso(opened),
    });
  }, 300_000);

  it("never finds the scan of a result left unread, and the daily call says why", async () => {
    // Variant B: the owner never opens the result.
    const r = await start({ resultReadAt: null });
    const daily = assistant();
    await daily.check(r, CHECKS[0]);
    await daily.check(r, CHECKS[1]);
    const third = await daily.check(r, CHECKS[2]);

    const checkThree = [REPLY(PORTAL_AFTER_REPLY), AUTH_NOTICE(PORTAL_AFTER_AUTH)];
    expect(rows(third.deduped)).toStrictEqual(checkThree);
    // The daily call says why the scan cannot be known: the expected, standing
    // gap, as a warning, while coverage (problems only) stays empty.
    expect(third.raw48.coverage).toStrictEqual([]);
    expect(third.raw48.warnings).toStrictEqual([unreadGap(r.healthSystemId)]);
    expect(third.memoryless.warnings).toStrictEqual([unreadGap(r.healthSystemId)]);
    expect(third.notHealthy).toStrictEqual([]);

    const documents = await call(third.client, "get_portal_documents");
    expect(documents.items.filter((item) => item.kind === "result_scan")).toStrictEqual([]);
    expect(documents.coverage).toMatchObject([
      {
        resourceType: "portal_documents",
        status: "ok",
        parts: [
          { folder: "result_details", reason: "unread_not_opened", count: 1, expected: true },
        ],
      },
    ]);
    expect(documents.warnings).toStrictEqual([
      `portal_page_gap:${r.healthSystemId}:documents:result_details:unread_not_opened:1`,
    ]);
  }, 300_000);

  it("tells an outage from a quiet day, and dates what it finds afterwards by detection", async () => {
    // Both upstreams down from Day 1 15:00 to Day 3 12:00 UTC; the result read on Day 2 20:00.
    const r = await start({ resultReadAt: at(2, 20), outage: OUTAGE });
    const daily = assistant();
    const id = r.healthSystemId;

    const first = await daily.check(r, CHECKS[0]);
    expect(rows(first.deduped)).toStrictEqual([
      REPORT(FHIR_AFTER_RESULT),
      NOTE(FHIR_AFTER_RESULT),
      NOTICE(PORTAL_AFTER_NOTICE),
    ]);

    // --- check #2: nothing new, but it says it could not look.
    const second = await daily.check(r, CHECKS[1]);
    expect(second.deduped).toStrictEqual([]);
    expect(second.memoryless.items).toStrictEqual([]);
    // Every pair of the health system carries the gap, so it collapses to `*`.
    expect(second.raw48.warnings).toContain(`changes_window_gap:${id}:*`);
    expect(second.memoryless.warnings).toContain(`changes_window_gap:${id}:*`);
    expect(second.raw48.coverageSummary).toMatchObject({ failed: 5, stale: 5 });
    expect(second.notHealthy).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "health_system",
          healthy: false,
          // The refresh's clinical searches failed too: never healthy.
          problems: ["sync_failing", "stale", "resource_sync_failed"],
        }),
        expect.objectContaining({ kind: "alert", alertKind: "sync_failing", subject: "portal" }),
        expect.objectContaining({
          kind: "alert",
          alertKind: "sync_failing",
          subject: "health_system",
        }),
        expect.objectContaining({
          kind: "failing_streak",
          check: "refresh",
          firstFailedAt: FHIR_FIRST_FAILED,
          lastErrorCode: "upstream_unavailable",
        }),
        expect.objectContaining({
          kind: "failing_streak",
          check: "visits",
          firstFailedAt: PORTAL_FIRST_FAILED,
          lastErrorCode: "portal_unreachable",
        }),
      ]),
    );

    // --- check #3: the portal came back at 12:07; FHIR's next refresh is 14:23.
    const third = await daily.check(r, CHECKS[2]);
    const recovered = at(3, 12, 7);
    const portalItems = [
      // The care team's reply is already in the conversation: one new_thread, no new_message.
      QUESTION(recovered),
      REFERRAL_A(recovered),
      REFERRAL_B(recovered),
      REFERRAL_C(recovered),
      OVERNIGHT(recovered),
      AUTH_NOTICE(recovered),
      SCAN(recovered),
    ];
    expect(rows(third.deduped)).toStrictEqual(portalItems);
    expect(rows(third.memoryless.items)).toStrictEqual(portalItems);
    for (const type of [
      "Patient",
      "Encounter",
      "DiagnosticReport",
      "DocumentReference",
      "ServiceRequest",
    ]) {
      expect(third.raw48.warnings).toContain(`changes_window_gap:${id}:${type}`);
    }
    expect(third.raw48.warnings.filter((code) => code.includes(":portal_"))).toStrictEqual([]);
    expect(third.notHealthy).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "failing_streak", check: "refresh" }),
      ]),
    );
    const thread = await follow(
      third.client,
      changeLabelled(third.deduped, "Invented question about the study"),
    );
    expect(thread.messages).toHaveLength(2);
    const referral = await follow(
      third.client,
      changeLabelled(third.deduped, "Example Specialty Line A"),
    );
    // Valid from Day 1; first seen on Day 3.
    expect(referral).toMatchObject({ validFrom: "2026-06-10", firstSeenAt: iso(recovered) });

    // --- a fourth check, Day 4 14:00: the FHIR orders, found by the 14:23 refresh on Day 3.
    const fourth = await daily.check(r, at(4, 14));
    const refreshed = at(3, 14, 23);
    expect(fourth.notHealthy).toStrictEqual([]);
    expect(fourth.raw48.warnings).toStrictEqual([]);
    expect(rows(fourth.deduped)).toStrictEqual([DAY_ORDER(refreshed), LAB_ORDER(refreshed)]);
    expect(rows(fourth.memoryless.items)).toStrictEqual([
      DAY_ORDER(refreshed),
      LAB_ORDER(refreshed),
    ]);
    const placed = await follow(
      fourth.client,
      changeLabelled(fourth.deduped, "EXAMPLE DAYTIME STUDY"),
    );
    expect(placed).toMatchObject({ authoredOn: iso(ORDERS_PLACED), firstSeenAt: iso(refreshed) });
  }, 300_000);
});
