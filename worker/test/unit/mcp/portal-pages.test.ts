// `get_referrals`, `get_portal_orders` and `get_portal_documents`, through the
// real tools and the real exposure policy, over synthetic stored records.
//
// What matters:
//
//   - each item carries exactly the documented fields, with the portal's own
//     status vocabulary, and says when the portal shows no authorization
//   - another organisation's copy is marked `firstParty: false` with `via`, and
//     an item the portal stopped listing is `noLongerListed`
//   - `coverage` speaks the shared vocabulary per health system: never, ok,
//     stale, partial, failed, and unsupported for a health system with no
//     portal or a portal without the page -- and every stored gap is a warning
//   - the owner's rules reach these items as the people and places they name: a
//     ServiceRequest / DocumentReference resource rule removes them and their
//     coverage, a clinicians' name rule removes the referring and ordering names,
//     a Location rule the departments
//
// Every value is synthetic.

import { beforeEach, describe, expect, it } from "vitest";

import { PAGE_GAP_REASONS } from "../../../src/ehr/mychart/index.ts";
import { buildRules } from "../../../src/policy/rules.ts";

import {
  HEALTH_SYSTEM_A,
  HEALTH_SYSTEM_B,
  NOW,
  callTool,
  connectTools,
  fakeDeps,
  fakeState,
} from "./helpers.ts";
import {
  CLINICIAN,
  DEPARTMENT,
  OTHER_ORG,
  SECOND_CLINICIAN,
  document,
  order,
  pageSync,
  record,
  referral,
} from "./portal-page-fixtures.ts";

import type { PolicyRuleInput } from "../../../src/policy/rules.ts";
import type { FakeState } from "./helpers.ts";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";

const rules = (...input: PolicyRuleInput[]) => buildRules(input);

interface World {
  state: FakeState;
  client: Client;
}

const world = {} as World;

const REFERRALS = [
  record("rfl-open", referral()),
  record(
    "rfl-closed",
    referral({
      identity: "rfl:100000002",
      referralNumber: "100000002",
      statusCode: "6",
      statusText: "Closed",
      createdOn: "2025-06-01",
    }),
    { missing: true },
  ),
  record(
    "rfl-odd",
    referral({
      identity: "rfl:100000003",
      referralNumber: "100000003",
      statusCode: "9",
      statusText: "Pending Example",
      createdOn: "2026-02-01",
      detailed: false,
      services: undefined,
    }),
  ),
];

const ORDERS = [
  record("ord-1", order()),
  record("ord-2", order({ identity: "ord:other#1", external: true, organization: OTHER_ORG }), {
    firstParty: false,
  }),
];

const DOCUMENTS = [
  record("doc-1", document()),
  record(
    "let-1",
    document({
      identity: "let:example#1",
      kind: "letter",
      title: "Example Letter Reason",
      docType: undefined,
      fileExtension: undefined,
      unread: false,
      department: DEPARTMENT,
      author: CLINICIAN,
      date: "2026-01-02",
      handle: { letterId: "WP-24let-0001-24x" },
    }),
  ),
  record(
    "scan-1",
    document({
      identity: "res:example#1/scan1",
      kind: "result_scan",
      title: "EXAMPLE IMAGING STUDY",
      docType: undefined,
      fileExtension: "TIF",
      unread: false,
      date: "2026-01-20T15:00:00.000Z",
      result: {
        name: "EXAMPLE IMAGING STUDY",
        date: "2026-01-20T15:00:00.000Z",
        type: "PROCEDURE",
      },
    }),
  ),
];

beforeEach(async () => {
  world.state = fakeState({
    portalReferrals: new Map([[HEALTH_SYSTEM_A, REFERRALS]]),
    portalOrders: new Map([[HEALTH_SYSTEM_A, ORDERS]]),
    portalDocuments: new Map([[HEALTH_SYSTEM_A, DOCUMENTS]]),
    pageSync: [
      pageSync(HEALTH_SYSTEM_A, "referrals", NOW - 600),
      pageSync(HEALTH_SYSTEM_A, "orders", NOW - 600),
      pageSync(HEALTH_SYSTEM_A, "documents", NOW - 600, {
        complete: false,
        gaps: [
          { part: "my_documents", reason: "paging_unverified", count: 1 },
          { part: "result_details", reason: "unread_not_opened", count: 2 },
        ],
      }),
    ],
  });
  world.client = await connectTools(fakeDeps(world.state));
});

describe("get_referrals", () => {
  it("answers each referral with the portal's status, dates, sides and services", async () => {
    const answer = await callTool(world.client, "get_referrals");

    expect(answer.isError).toBe(false);
    expect(answer.items.map((item) => item.id)).toStrictEqual([
      "rfl-closed",
      "rfl-open",
      "rfl-odd",
    ]);
    const open = answer.items.find((item) => item.id === "rfl-open");
    expect(open).toStrictEqual({
      resourceType: "ServiceRequest",
      kind: "portal_referral",
      id: "rfl-open",
      referralNumber: "100000001",
      status: "open",
      statusCode: "2",
      statusText: "Open",
      createdOn: "2026-01-10",
      validFrom: "2026-01-10",
      validThrough: "2026-07-10",
      referredBy: { name: CLINICIAN, department: "Example Clinic Department" },
      referredTo: { department: DEPARTMENT, departmentSpecialty: "Invented Specialty" },
      specialty: "Invented Care Line",
      services: [
        { code: "10001", description: "INVENTED SERVICE EXAMPLE" },
        { description: "FREE TEXT" },
      ],
      detailsRead: true,
      authorizationVisible: false,
      authorization: null,
      source: "portal",
      firstParty: true,
      healthSystem: "Example Health",
      healthSystemId: HEALTH_SYSTEM_A,
    });
  });

  it("names an unconfirmed status by its digits and flags one no longer listed", async () => {
    const answer = await callTool(world.client, "get_referrals");

    const odd = answer.items.find((item) => item.id === "rfl-odd");
    expect(odd?.status).toBe("code_9");
    expect(odd?.detailsRead).toBe(false);
    expect(odd?.services).toStrictEqual([]);
    const closed = answer.items.find((item) => item.id === "rfl-closed");
    expect(closed?.status).toBe("closed");
    expect(closed?.noLongerListed).toBe(true);
  });

  it("filters on status and on the referral date", async () => {
    const open = await callTool(world.client, "get_referrals", { status: "open" });
    expect(open.items.map((item) => item.id)).toStrictEqual(["rfl-open"]);

    const recent = await callTool(world.client, "get_referrals", { from: "2026-01-15" });
    expect(recent.items.map((item) => item.id)).toStrictEqual(["rfl-odd"]);
  });

  it("reports coverage per health system: ok for the portal read, never for the other", async () => {
    const answer = await callTool(world.client, "get_referrals");

    expect(answer.coverage).toStrictEqual([
      expect.objectContaining({
        healthSystemId: HEALTH_SYSTEM_A,
        resourceType: "portal_referrals",
        status: "ok",
      }),
      expect.objectContaining({
        healthSystemId: HEALTH_SYSTEM_B,
        resourceType: "portal_referrals",
        status: "never",
      }),
    ]);
  });
});

describe("get_portal_orders", () => {
  it("answers each order with its dates and instructions, and marks another organisation's", async () => {
    const answer = await callTool(world.client, "get_portal_orders");

    const own = answer.items.find((item) => item.id === "ord-1");
    expect(own).toMatchObject({
      resourceType: "ServiceRequest",
      kind: "portal_order",
      name: "EXAMPLE LAB PANEL",
      status: "upcoming",
      orderedAt: "2026-01-12",
      earliestDate: "2026-01-12",
      latestDate: "2026-03-12",
      standing: false,
      instructions: "Fast for eight hours before the test.",
      orderedBy: CLINICIAN,
      firstParty: true,
    });
    const other = answer.items.find((item) => item.id === "ord-2");
    expect(other).toMatchObject({
      organization: OTHER_ORG,
      firstParty: false,
      via: HEALTH_SYSTEM_A,
    });
  });
});

describe("get_portal_documents", () => {
  it("answers letters, documents and scans with their own fields, never their content", async () => {
    const answer = await callTool(world.client, "get_portal_documents");

    const byId = new Map(answer.items.map((item) => [item.id, item]));
    expect(byId.get("doc-1")).toStrictEqual({
      resourceType: "DocumentReference",
      kind: "document",
      id: "doc-1",
      docType: "Invented Form Type",
      title: "Invented Paperwork Example",
      date: "2026-01-15",
      unread: true,
      contentType: "application/pdf",
      fileExtension: "PDF",
      // Unread in the portal: get_portal_document_content would not fetch it.
      fetchable: false,
      source: "portal",
      firstParty: true,
      healthSystem: "Example Health",
      healthSystemId: HEALTH_SYSTEM_A,
    });
    expect(byId.get("let-1")).toMatchObject({
      kind: "letter",
      contentType: "text/html",
      unread: false,
    });
    expect(byId.get("scan-1")).toMatchObject({
      kind: "result_scan",
      contentType: "image/tiff",
      result: { name: "EXAMPLE IMAGING STUDY", type: "PROCEDURE" },
    });
    // The fetch handles stay in storage.
    expect(answer.text).not.toContain("WP-24");
  });

  it("filters on kind and on the unread flag", async () => {
    const letters = await callTool(world.client, "get_portal_documents", { kind: "letter" });
    expect(letters.items.map((item) => item.id)).toStrictEqual(["let-1"]);
    const unread = await callTool(world.client, "get_portal_documents", { unread: true });
    expect(unread.items.map((item) => item.id)).toStrictEqual(["doc-1"]);
  });

  it("says a list could not be proven whole, and names every gap as a warning", async () => {
    const answer = await callTool(world.client, "get_portal_documents");

    expect(answer.coverage?.[0]).toMatchObject({ status: "partial" });
    expect(answer.coverage?.[0]?.parts).toStrictEqual([
      expect.objectContaining({
        folder: "my_documents",
        reason: "paging_unverified",
        expected: false,
      }),
      expect.objectContaining({
        folder: "result_details",
        reason: "unread_not_opened",
        expected: true,
      }),
    ]);
    expect(answer.warnings).toContain(
      `portal_page_gap:${HEALTH_SYSTEM_A}:documents:my_documents:paging_unverified:1`,
    );
    expect(answer.warnings).toContain(
      `portal_page_gap:${HEALTH_SYSTEM_A}:documents:result_details:unread_not_opened:2`,
    );
  });
});

describe("coverage of the portal pages", () => {
  it("calls a page the portal keeps answering with a web page failed, never unsupported", async () => {
    world.state.pageSync = [
      pageSync(HEALTH_SYSTEM_A, "orders", NOW - 600, {
        lastErrorCode: "portal_page_unavailable",
        lastOkAt: null,
      }),
    ];

    const answer = await callTool(world.client, "get_portal_orders");

    expect(answer.coverage?.[0]).toMatchObject({
      healthSystemId: HEALTH_SYSTEM_A,
      status: "failed",
      errorCode: "portal_page_unavailable",
    });
  });

  it("explains every gap reason a read can record", async () => {
    world.state.pageSync = [
      pageSync(HEALTH_SYSTEM_A, "documents", NOW - 600, {
        complete: false,
        gaps: PAGE_GAP_REASONS.map((reason) => ({ part: "my_documents", reason, count: 1 })),
      }),
    ];

    const answer = await callTool(world.client, "get_portal_documents");

    const parts = (answer.coverage?.[0]?.parts ?? []) as {
      reason: string;
      meaning: string;
      expected: boolean;
      standing?: boolean;
    }[];
    expect(parts).toHaveLength(PAGE_GAP_REASONS.length);
    for (const part of parts) {
      expect(part.meaning).not.toBe("A reason this server version cannot explain.");
    }
    // Only a problem that has stood for days says so; it is still not expected.
    const standing = parts.filter((part) => part.standing === true);
    expect(
      standing.map((part) => part.reason).toSorted((a, b) => a.localeCompare(b)),
    ).toStrictEqual(["details_stuck", "unparsed_standing"]);
    expect(standing.every((part) => !part.expected)).toBe(true);
  });

  it("calls a stale read stale and a failed one failed", async () => {
    world.state.pageSync = [
      pageSync(HEALTH_SYSTEM_A, "orders", NOW - 10 * 3600),
      pageSync(HEALTH_SYSTEM_B, "orders", NOW - 600, {
        lastErrorCode: "portal_parse_failed",
        lastOkAt: null,
      }),
    ];

    const answer = await callTool(world.client, "get_portal_orders");

    expect(answer.coverage).toStrictEqual([
      expect.objectContaining({ healthSystemId: HEALTH_SYSTEM_A, status: "stale", ageHours: 10 }),
      expect.objectContaining({
        healthSystemId: HEALTH_SYSTEM_B,
        status: "failed",
        errorCode: "portal_parse_failed",
      }),
    ]);
  });

  it("calls an old read stale even when its list was never proven whole", async () => {
    world.state.pageSync = [
      pageSync(HEALTH_SYSTEM_A, "documents", NOW - 30 * 3600, { complete: false }),
    ];

    const answer = await callTool(world.client, "get_portal_documents");

    expect(answer.coverage?.[0]).toMatchObject({ status: "stale", ageHours: 30 });
  });

  it("calls a portal without the page unsupported, and no portal at all not_applicable", async () => {
    world.state.healthSystems = world.state.healthSystems.map((healthSystem) =>
      healthSystem.id === HEALTH_SYSTEM_B ? { ...healthSystem, portal: null } : healthSystem,
    );
    world.state.pageSync = [
      pageSync(HEALTH_SYSTEM_A, "referrals", NOW - 600, {
        lastErrorCode: "portal_page_unsupported",
      }),
    ];
    world.state.portalReferrals = new Map();

    const answer = await callTool(world.client, "get_referrals");

    expect(answer.coverage?.map((entry) => [entry.status, entry.reason])).toStrictEqual([
      ["unsupported", undefined],
      ["not_applicable", "no_portal"],
    ]);
    expect(answer.warnings).not.toContain("incomplete_no_data_is_not_absence");
  });
});

describe("the portal pages under the owner's rules", () => {
  it("removes referrals, orders and their coverage with a ServiceRequest resource rule", async () => {
    world.state.rules = rules({ rule_type: "resource", target: "ServiceRequest" });

    for (const tool of ["get_referrals", "get_portal_orders"]) {
      const answer = await callTool(world.client, tool);
      expect(answer.items, tool).toStrictEqual([]);
      expect(answer.coverage ?? [], tool).toStrictEqual([]);
    }
    const documents = await callTool(world.client, "get_portal_documents");
    expect(documents.items).toHaveLength(3);
  });

  it("removes documents with a DocumentReference resource rule", async () => {
    world.state.rules = rules({ rule_type: "resource", target: "DocumentReference" });

    const answer = await callTool(world.client, "get_portal_documents");

    expect(answer.items).toStrictEqual([]);
  });

  it("removes the referring and ordering clinicians' names where clinicians are withheld", async () => {
    world.state.rules = rules({ rule_type: "resource", target: "Practitioner" });

    const referrals = await callTool(world.client, "get_referrals");
    const orders = await callTool(world.client, "get_portal_orders");
    const documents = await callTool(world.client, "get_portal_documents");

    for (const answer of [referrals, orders, documents]) {
      expect(answer.text).not.toContain(CLINICIAN);
    }
    expect(documents.items.find((item) => item.id === "let-1")).not.toHaveProperty("author");
    const open = referrals.items.find((item) => item.id === "rfl-open");
    expect(open?.referredBy).toStrictEqual({ department: "Example Clinic Department" });
    expect(referrals.warnings).toContain("policy_reference_display_removed:Practitioner");
  });

  it("strips every clinician name the pages carry under a rule that withholds clinicians' names elsewhere", async () => {
    // A hide rule on another record's clinician-name field restricts names everywhere.
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-names",
      scope_resource: "Encounter",
      paths_json: JSON.stringify(["practitioners"]),
    });
    world.state.portalReferrals = new Map([
      [
        HEALTH_SYSTEM_A,
        [
          record(
            "rfl-named",
            referral({
              referredBy: { name: CLINICIAN, department: "Example Clinic Department" },
              referredTo: { name: SECOND_CLINICIAN, department: DEPARTMENT },
            }),
          ),
        ],
      ],
    ]);

    const referrals = await callTool(world.client, "get_referrals");
    const orders = await callTool(world.client, "get_portal_orders");
    const documents = await callTool(world.client, "get_portal_documents");

    const [named] = referrals.items;
    expect(named?.referredBy).toStrictEqual({ department: "Example Clinic Department" });
    expect(named?.referredTo).toStrictEqual({ department: DEPARTMENT });
    for (const item of orders.items) expect(item).not.toHaveProperty("orderedBy");
    expect(documents.items.find((item) => item.id === "let-1")).not.toHaveProperty("author");
    for (const answer of [referrals, orders, documents]) {
      expect(answer.text).not.toContain(CLINICIAN);
      expect(answer.text).not.toContain(SECOND_CLINICIAN);
    }
  });

  it("filters on what the policy released, so a withheld status or flag cannot be probed", async () => {
    world.state.rules = rules(
      {
        rule_type: "field",
        target: "sig-status",
        scope_resource: "ServiceRequest",
        paths_json: JSON.stringify(["status"]),
      },
      {
        rule_type: "field",
        target: "sig-unread",
        scope_resource: "DocumentReference",
        paths_json: JSON.stringify(["unread"]),
      },
    );

    const open = await callTool(world.client, "get_referrals", { status: "open" });
    const closed = await callTool(world.client, "get_referrals", { status: "closed" });
    const unread = await callTool(world.client, "get_portal_documents", { unread: true });
    const read = await callTool(world.client, "get_portal_documents", { unread: false });

    // The same (empty) answer whatever the hidden value is asked to be.
    for (const answer of [open, closed, unread, read]) {
      expect(answer.items).toStrictEqual([]);
      expect(answer.total).toBe(0);
    }
    // Unfiltered, the items are all there, without the withheld fields.
    const all = await callTool(world.client, "get_referrals");
    expect(all.items).toHaveLength(3);
    for (const item of all.items) expect(item).not.toHaveProperty("status");
  });

  it("still filters on a field the policy releases", async () => {
    const letters = await callTool(world.client, "get_portal_documents", { kind: "letter" });
    expect(letters.items.map((item) => item.id)).toStrictEqual(["let-1"]);
    const unread = await callTool(world.client, "get_portal_documents", { unread: true });
    expect(unread.items.map((item) => item.id)).toStrictEqual(["doc-1"]);
  });

  it("removes departments where Location is withheld, and keeps the clinician", async () => {
    world.state.rules = rules({ rule_type: "resource", target: "Location" });

    const referrals = await callTool(world.client, "get_referrals");
    const documents = await callTool(world.client, "get_portal_documents");

    expect(referrals.text).not.toContain(DEPARTMENT);
    expect(documents.text).not.toContain(DEPARTMENT);
    const open = referrals.items.find((item) => item.id === "rfl-open");
    expect(open?.referredBy).toStrictEqual({ name: CLINICIAN });
  });

  it("removes another organisation's name where Organization is withheld", async () => {
    world.state.rules = rules({ rule_type: "resource", target: "Organization" });

    const answer = await callTool(world.client, "get_portal_orders");

    expect(answer.text).not.toContain(OTHER_ORG);
  });

  it("applies a field rule on the referral number", async () => {
    world.state.rules = rules({
      rule_type: "field",
      target: "sig-1",
      scope_resource: "ServiceRequest",
      paths_json: JSON.stringify(["referralNumber"]),
    });

    const answer = await callTool(world.client, "get_referrals");

    expect(answer.text).not.toContain("100000001");
    expect(answer.warnings).toContain("policy_field_removed:ServiceRequest.referralNumber");
  });
});
