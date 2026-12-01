// `portal_referrals`, `portal_orders`, `portal_documents`, `portal_result_checks`
// and `portal_page_sync` (migration 0025), against the real schema and real
// WebCrypto.
//
// What matters: an item is sealed and bound to its row with nothing readable in
// the clear; an unchanged item is not re-sealed, and a new session's portal
// tokens alone do not change it; a changed one is; a complete read flags a
// first-party item it did not return -- never deletes it -- while an incomplete
// read flags nothing and another organisation's copy is never flagged; a flagged
// item read again is active; a referral not reopened keeps its stored details;
// a result scan is flagged only when its result left the list or was reopened
// without it; the details plans know what is already stored; the sync row says
// how the read went; and clearing a health system takes every row. Every value
// is synthetic.

import { beforeEach, describe, expect, it } from "vitest";

import { clock, resetDb, seedHealthSystem, testRepos } from "./helpers.ts";

import type { Repos } from "../../../src/db/index.ts";
import type {
  PortalDocument,
  PortalDocumentsLoad,
  PortalOrder,
  PortalReferral,
} from "../../../src/ehr/mychart/index.ts";

beforeEach(resetDb);

const DISTINCTIVE = "distinctiveinstructiontext";

function referral(overrides: Partial<PortalReferral> = {}): PortalReferral {
  return {
    identity: "rfl:200000001",
    listDigest: "list-1",
    referralNumber: "200000001",
    statusCode: "2",
    statusText: "Open",
    createdOn: "2026-01-10",
    validFrom: "2026-01-10",
    validThrough: "2026-07-10",
    referredBy: { name: "Dr. Ada Example" },
    authorizationVisible: false,
    detailed: false,
    ...overrides,
  };
}

const DETAILS: Partial<PortalReferral> = {
  detailed: true,
  specialty: "Physical Therapy",
  services: [{ code: "97110", description: "THERAPEUTIC EXERCISE EXAMPLE" }],
  referredTo: { department: "Example Rehabilitation Department" },
  authorizationCount: 0,
};

function order(overrides: Partial<PortalOrder> = {}): PortalOrder {
  return {
    identity: "ord:one#1",
    name: "EXAMPLE PANEL",
    orderedOn: "2026-01-12",
    anytime: false,
    approximate: false,
    standing: false,
    instructions: DISTINCTIVE,
    external: false,
    ...overrides,
  };
}

function document(overrides: Partial<PortalDocument> = {}): PortalDocument {
  return {
    identity: "doc:one#1",
    kind: "document",
    title: "Example Authorization",
    docType: "Example Authorization",
    date: "2026-01-15",
    unread: true,
    fileExtension: "PDF",
    external: false,
    handle: { dcsId: "WP-24dcs-a-24x", docId: "WP-24doc-a-24x", organizationId: "" },
    ...overrides,
  };
}

/** The one result every scan below belongs to. */
const RESULT = "res:a#1";

function scan(ordinal: number): PortalDocument {
  const base: Partial<PortalDocument> = document();
  delete base.docType;
  return {
    ...(base as PortalDocument),
    identity: `${RESULT}/scan${String(ordinal)}`,
    kind: "result_scan",
    title: "EXAMPLE STUDY",
    unread: false,
    fileExtension: "TIF",
    result: { name: "EXAMPLE STUDY", date: "2026-01-20T15:00:00.000Z", type: "PROCEDURE" },
    handle: { dcsId: `WP-24scan-${String(ordinal)}-24x`, fileExtension: "TIF", organizationId: "" },
  };
}

function load(
  items: PortalDocument[],
  results: PortalDocumentsLoad["results"],
  partComplete: Partial<PortalDocumentsLoad["partComplete"]> = {},
): PortalDocumentsLoad {
  return {
    items,
    complete: true,
    gaps: [],
    requests: 1,
    partComplete: { letter: true, document: true, result_scan: true, ...partComplete },
    results,
  };
}

async function storeReferrals(repos: Repos, healthSystemId: string, items: PortalReferral[]) {
  const planned = await repos.portalPages.planReferrals(healthSystemId, items, true);
  await repos.portalPages.commit(planned.groups.map((group) => group.statements));
  return planned.report;
}

async function storeOrders(
  repos: Repos,
  healthSystemId: string,
  items: PortalOrder[],
  complete = true,
) {
  const planned = await repos.portalPages.planOrders(healthSystemId, items, complete);
  await repos.portalPages.commit(planned.groups.map((group) => group.statements));
  return planned.report;
}

async function storeDocuments(repos: Repos, healthSystemId: string, read: PortalDocumentsLoad) {
  const planned = await repos.portalPages.planDocuments(healthSystemId, read);
  await repos.portalPages.commit(planned.groups.map((group) => group.statements));
  return planned.report;
}

describe("portal page storage", () => {
  it("seals every item bound to its row, with nothing readable in the clear", async () => {
    const repos = testRepos();
    const healthSystemId = await seedHealthSystem(repos);

    await storeOrders(repos, healthSystemId, [order()]);
    await storeReferrals(repos, healthSystemId, [referral(DETAILS)]);
    await storeDocuments(repos, healthSystemId, load([document()], []));

    for (const table of ["portal_orders", "portal_referrals", "portal_documents"]) {
      const rows = await repos.ctx.db.prepare(`SELECT * FROM ${table}`).all();
      expect(rows.results, table).toHaveLength(1);
      const dump = JSON.stringify(rows.results);
      for (const secret of [
        DISTINCTIVE,
        "200000001",
        "Dr. Ada Example",
        "Example Authorization",
        "WP-24",
      ]) {
        expect(dump, table).not.toContain(secret);
      }
    }
    const [stored] = await repos.portalPages.listOrders(healthSystemId);
    expect(stored?.payload.instructions).toBe(DISTINCTIVE);
    expect(stored?.missing).toBe(false);
  });

  it("does not re-seal an unchanged item, nor one whose portal tokens alone moved", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    await storeDocuments(repos, healthSystemId, load([document()], []));

    time.advance(3600);
    const again = await storeDocuments(
      repos,
      healthSystemId,
      load([document({ handle: { dcsId: "WP-24dcs-b-24x", docId: "WP-24doc-b-24x" } })], []),
    );

    expect(again).toMatchObject({ written: 0, unchanged: 1, missing: 0 });
    const read = await storeDocuments(
      repos,
      healthSystemId,
      load([document({ unread: false })], []),
    );
    expect(read).toMatchObject({ written: 1, unchanged: 0 });
    expect(read.observations).toStrictEqual([
      {
        key: expect.any(String) as string,
        status: "read",
        reappeared: false,
        changed: true,
        content: expect.not.stringContaining("WP-24") as string,
      },
    ]);
  });

  it("flags what a complete read stopped returning, never deletes it, and restores it", async () => {
    const repos = testRepos();
    const healthSystemId = await seedHealthSystem(repos);
    const second = order({ identity: "ord:two#1", name: "SECOND PANEL" });
    await storeOrders(repos, healthSystemId, [order(), second]);

    const gone = await storeOrders(repos, healthSystemId, [order()]);

    expect(gone.missing).toBe(1);
    expect(gone.removals).toHaveLength(1);
    const stored = await repos.portalPages.listOrders(healthSystemId);
    expect(stored.map((row) => [row.payload.name, row.missing])).toContainEqual([
      "SECOND PANEL",
      true,
    ]);

    const back = await storeOrders(repos, healthSystemId, [order(), second]);
    expect(back.observations.filter((entry) => entry.reappeared)).toHaveLength(1);
    const restored = await repos.portalPages.listOrders(healthSystemId);
    expect(restored.every((row) => !row.missing)).toBe(true);
  });

  it("flags nothing after an incomplete read, and never another organisation's copy", async () => {
    const repos = testRepos();
    const healthSystemId = await seedHealthSystem(repos);
    const theirs = order({
      identity: "ord:theirs#1",
      external: true,
      organization: "Sample Partner",
    });
    await storeOrders(repos, healthSystemId, [order(), theirs]);

    const partial = await storeOrders(repos, healthSystemId, [], false);
    expect(partial.missing).toBe(0);

    const complete = await storeOrders(repos, healthSystemId, []);
    expect(complete.missing).toBe(1);
    const stored = await repos.portalPages.listOrders(healthSystemId);
    const external = stored.find((row) => row.payload.external);
    expect(external?.missing).toBe(false);
    expect(external?.firstParty).toBe(false);
  });

  it("keeps a referral's stored details when a read did not reopen it", async () => {
    const repos = testRepos();
    const healthSystemId = await seedHealthSystem(repos);
    const before = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    expect(await before.state("rfl:200000001", "list-1")).toBe("open");

    await storeReferrals(repos, healthSystemId, [referral(DETAILS)]);
    const plan = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    expect(await plan.state("rfl:200000001", "list-1")).toBe("known");
    expect(await plan.state("rfl:200000001", "list-2")).toBe("open");

    const unchanged = await storeReferrals(repos, healthSystemId, [referral()]);
    expect(unchanged).toMatchObject({ written: 0, unchanged: 1 });
    const [stored] = await repos.portalPages.listReferrals(healthSystemId);
    expect(stored?.payload).toMatchObject({
      detailed: true,
      specialty: "Physical Therapy",
      services: [{ code: "97110", description: "THERAPEUTIC EXERCISE EXAMPLE" }],
      referredBy: { name: "Dr. Ada Example" },
      referredTo: { department: "Example Rehabilitation Department" },
    });

    const closed = await storeReferrals(repos, healthSystemId, [
      referral({ statusCode: "6", statusText: "Closed", listDigest: "list-2" }),
    ]);
    expect(closed.written).toBe(1);
    expect(closed.observations[0]?.status).toBe("closed");
    const status = await repos.ctx.db
      .prepare("SELECT status FROM portal_referrals WHERE health_system_id = ?")
      .bind(healthSystemId)
      .first<{ status: string }>();
    expect(status?.status).toBe("closed");
  });

  it("holds a failed details call back for a day, keeping what was stored", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    await storeReferrals(repos, healthSystemId, [referral(DETAILS)]);
    const changed = { listDigest: "list-2", statusCode: "6", statusText: "Closed" };
    await storeReferrals(repos, healthSystemId, [
      referral({ ...changed, detailsError: "portal_parse_failed" }),
    ]);
    await storeDocuments(
      repos,
      healthSystemId,
      load(
        [],
        [
          {
            identity: RESULT,
            listDigest: "r-1",
            detailed: false,
            scans: 0,
            failure: "portal_parse_failed",
          },
        ],
      ),
    );

    const referrals = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    const results = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    expect(await referrals.state("rfl:200000001", "list-2")).toBe("failed_recently");
    expect(await results.state(RESULT, "r-1")).toBe("failed_recently");
    const [stored] = await repos.portalPages.listReferrals(healthSystemId);
    // The older details stay, and the failure code never reaches the payload.
    expect(stored?.payload).toMatchObject({ specialty: "Physical Therapy", statusCode: "6" });
    expect(stored?.payload).not.toHaveProperty("detailsError");

    time.advance(24 * 3600 + 1);
    const later = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    const laterResults = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    expect(await later.state("rfl:200000001", "list-2")).toBe("open");
    expect(await laterResults.state(RESULT, "r-1")).toBe("open");
  });

  it("keeps a result's scans until the result leaves the list or is reopened without them", async () => {
    const repos = testRepos();
    const healthSystemId = await seedHealthSystem(repos);
    const first = { identity: "res:a#1", listDigest: "r-1", detailed: true, scans: 2 };
    await storeDocuments(repos, healthSystemId, load([scan(1), scan(2)], [first]));

    const plan = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    expect(await plan.state("res:a#1", "r-1")).toBe("known");
    expect(await plan.state("res:a#1", "r-2")).toBe("open");

    // Listed but not reopened: its scans stay.
    const quiet = await storeDocuments(
      repos,
      healthSystemId,
      load([], [{ ...first, detailed: false, scans: 0 }]),
    );
    expect(quiet.missing).toBe(0);

    // Reopened with one scan: the other is flagged.
    const reopened = await storeDocuments(
      repos,
      healthSystemId,
      load([scan(1)], [{ ...first, detailed: true, scans: 1 }]),
    );
    expect(reopened.missing).toBe(1);

    // Gone from a complete list: the rest are flagged too.
    const left = await storeDocuments(repos, healthSystemId, load([], []));
    expect(left.missing).toBe(1);

    // A part that was not complete flags nothing of its kind.
    await storeDocuments(repos, healthSystemId, load([document()], []));
    const unproven = await storeDocuments(repos, healthSystemId, load([], [], { document: false }));
    expect(unproven.missing).toBe(0);
  });

  it("records each page's last read, and clears everything for a health system", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    await storeOrders(repos, healthSystemId, [order()]);
    await storeDocuments(
      repos,
      healthSystemId,
      load([scan(1)], [{ identity: "res:a#1", listDigest: "r-1", detailed: true, scans: 1 }]),
    );
    await repos.portalPages.commit([
      [
        repos.portalPages.syncStatement(healthSystemId, "documents", {
          ok: true,
          complete: false,
          count: 1,
          gaps: [{ part: "my_documents", reason: "paging_unverified", count: 1 }],
        }),
        repos.portalPages.syncStatement(healthSystemId, "orders", {
          ok: false,
          errorCode: "portal_parse_failed",
        }),
      ],
    ]);

    const sync = await repos.portalPages.listSync();
    expect(sync).toContainEqual({
      healthSystemId,
      page: "documents",
      lastAttemptAt: time.now(),
      lastOkAt: time.now(),
      lastErrorCode: null,
      complete: false,
      count: 1,
      gaps: [{ part: "my_documents", reason: "paging_unverified", count: 1 }],
    });
    expect(sync).toContainEqual(
      expect.objectContaining({
        page: "orders",
        lastOkAt: null,
        lastErrorCode: "portal_parse_failed",
      }),
    );

    await repos.portalPages.clearHealthSystem(healthSystemId);
    for (const table of [
      "portal_orders",
      "portal_documents",
      "portal_result_checks",
      "portal_page_sync",
    ]) {
      const row = await repos.ctx.db
        .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
        .first<{ n: number }>();
      expect(row?.n, table).toBe(0);
    }
  });
});
