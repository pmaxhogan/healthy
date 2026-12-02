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

import { aadFor, open } from "../../../src/db/crypto.ts";
import { loadPortalDocuments } from "../../../src/ehr/mychart/documents.ts";
import { PATHS } from "../../../src/ehr/mychart/wire.ts";
import { NONCE, documentsAnswer } from "../../unit/ehr/mychart/page-fixtures.ts";

import { clock, resetDb, seedHealthSystem, testRepos } from "./helpers.ts";

import type { Repos } from "../../../src/db/index.ts";
import type {
  PageLoad,
  PortalDocument,
  PortalDocumentsLoad,
  PortalOrder,
  PortalReferral,
} from "../../../src/ehr/mychart/index.ts";
import type { PagePost } from "../../../src/ehr/mychart/pages.ts";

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
  specialty: "Invented Care Line",
  services: [{ code: "10001", description: "INVENTED SERVICE EXAMPLE" }],
  referredTo: { department: "Example Annex Department" },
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
    title: "Invented Form Type",
    docType: "Invented Form Type",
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

/** A whole read of `items`: what a page loader hands back when nothing went wrong. */
function pageLoad<T>(items: T[], complete = true): PageLoad<T> {
  return { items, complete, gaps: [], requests: 1 };
}

async function storeReferrals(repos: Repos, healthSystemId: string, items: PortalReferral[]) {
  const planned = await repos.portalPages.planReferrals(healthSystemId, pageLoad(items));
  await repos.portalPages.commit([
    ...planned.groups.map((group) => group.statements),
    planned.tracking,
  ]);
  return planned.report;
}

async function storeOrders(
  repos: Repos,
  healthSystemId: string,
  items: PortalOrder[],
  complete = true,
) {
  const planned = await repos.portalPages.planOrders(healthSystemId, pageLoad(items, complete));
  await repos.portalPages.commit([
    ...planned.groups.map((group) => group.statements),
    planned.tracking,
  ]);
  return planned.report;
}

async function storeDocuments(repos: Repos, healthSystemId: string, read: PortalDocumentsLoad) {
  const planned = await repos.portalPages.planDocuments(healthSystemId, read);
  await repos.portalPages.commit([
    ...planned.groups.map((group) => group.statements),
    planned.tracking,
  ]);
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
        "Invented Form Type",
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

    expect(again).toMatchObject({ written: 0, unchanged: 1, missing: 0, handles: 1 });
    // The new session's handles are stored, though the item itself was not re-sealed.
    const row = await repos.ctx.db
      .prepare("SELECT document_key, handle_enc FROM portal_documents")
      .first<{ document_key: string; handle_enc: string }>();
    const handle = JSON.parse(
      await open(
        repos.ctx.env,
        row?.handle_enc ?? "",
        aadFor("portal_documents", "handle_enc", `${healthSystemId}:${row?.document_key ?? ""}`),
      ),
    ) as Record<string, unknown>;
    expect(handle.dcsId).toBe("WP-24dcs-b-24x");
    const [stored] = await repos.portalPages.listDocuments(healthSystemId);
    expect(JSON.stringify(stored?.payload)).not.toContain("WP-24");
    const same = await storeDocuments(
      repos,
      healthSystemId,
      load([document({ handle: { dcsId: "WP-24dcs-b-24x", docId: "WP-24doc-b-24x" } })], []),
    );
    expect(same).toMatchObject({ written: 0, unchanged: 1, handles: 0 });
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

    // One complete read that misses it only counts, and says so; the second
    // that agrees flags it.
    const read = pageLoad([order()]);
    const planned = await repos.portalPages.planOrders(healthSystemId, read);
    await repos.portalPages.commit(planned.groups.map((group) => group.statements));
    expect(planned.report).toMatchObject({ missing: 0, pending: 1 });
    expect(read.gaps).toContainEqual({ part: "list", reason: "absence_unconfirmed", count: 1 });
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

    await storeOrders(repos, healthSystemId, []);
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
      specialty: "Invented Care Line",
      services: [{ code: "10001", description: "INVENTED SERVICE EXAMPLE" }],
      referredBy: { name: "Dr. Ada Example" },
      referredTo: { department: "Example Annex Department" },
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
            rowId: "",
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
    expect(stored?.payload).toMatchObject({ specialty: "Invented Care Line", statusCode: "6" });
    expect(stored?.payload).not.toHaveProperty("detailsError");

    time.advance(24 * 3600 + 1);
    const later = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    const laterResults = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    // Tried again, but after every item that never failed.
    expect(await later.state("rfl:200000001", "list-2")).toBe("retry");
    expect(await laterResults.state(RESULT, "r-1")).toBe("retry");
  });

  it("keeps a result's scans until the result leaves the list or is reopened without them", async () => {
    const repos = testRepos();
    const healthSystemId = await seedHealthSystem(repos);
    const first = { identity: "res:a#1", listDigest: "r-1", rowId: "", detailed: true, scans: 2 };
    await storeDocuments(repos, healthSystemId, load([scan(1), scan(2)], [first]));

    const plan = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    expect(await plan.state("res:a#1", "r-1")).toBe("known");
    expect(await plan.state("res:a#1", "r-2")).toBe("changed");

    // Listed but not reopened: its scans stay.
    const quiet = await storeDocuments(
      repos,
      healthSystemId,
      load([], [{ ...first, detailed: false, scans: 0 }]),
    );
    expect(quiet.missing).toBe(0);

    // Reopened with one scan: the other is only counted, and the result is
    // left to be reopened once more -- the plan says so, which is what makes
    // the second reopen happen at all.
    const reopen = () =>
      storeDocuments(
        repos,
        healthSystemId,
        load([scan(1)], [{ ...first, detailed: true, scans: 1 }]),
      );
    const reopenedOnce = await reopen();
    expect(reopenedOnce).toMatchObject({ missing: 0, pending: 1 });
    const replan = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    expect(await replan.state("res:a#1", "r-1")).toBe("changed");
    // The second reopen agrees: flagged, and the result is settled again.
    const reopenedTwice = await reopen();
    expect(reopenedTwice.missing).toBe(1);
    const settled = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    expect(await settled.state("res:a#1", "r-1")).toBe("known");

    // Gone from two complete lists: the rest are flagged too.
    await storeDocuments(repos, healthSystemId, load([], []));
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
      load(
        [scan(1)],
        [{ identity: "res:a#1", listDigest: "r-1", rowId: "", detailed: true, scans: 1 }],
      ),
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
      documentsCount: null,
      unparsedSince: null,
      unavailableStreak: 0,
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

/**
A portal whose My Documents paging position lives in the session, as the real
one's does: `isInitialLoad: true` puts it back to the start only when
`resetHonored` (which a capture never tested), every call answers the next 25
and moves it on. Every other call answers an empty list. Each call waits a
tick, so two reads run together interleave their calls.
*/
interface SessionPortal {
  documents: number[];
  position: number;
  resetHonored: boolean;
}

function sessionPost(portal: SessionPortal): PagePost {
  return async (path, _label, body) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (path === PATHS.otherDocuments) {
      if ((body as { isInitialLoad?: boolean }).isInitialLoad === true && portal.resetHonored) {
        portal.position = 0;
      }
      const page = portal.documents.slice(portal.position, portal.position + 25);
      portal.position += 25;
      return documentsAnswer(page.map((n) => ({ n })));
    }
    return EMPTY_ANSWERS.get(path) ?? EMPTY_RESULTS;
  };
}

const EMPTY_ANSWERS = new Map<string, unknown>([
  [PATHS.lettersList, { letters: [], users: {}, departments: {} }],
  [PATHS.resultsCommunity, { organizations: {} }],
]);
const EMPTY_RESULTS = { newResults: {}, newResultGroups: [], areResultsFullyLoaded: true };

function documentsRead(load: PortalDocumentsLoad): number {
  return load.items.filter((item) => item.kind === "document").length;
}

/** One pass's documents page, stored the way `portal-pages-sync.ts` stores it. */
async function storeRead(repos: Repos, healthSystemId: string, read: PortalDocumentsLoad) {
  const planned = await repos.portalPages.planDocuments(healthSystemId, read);
  await repos.portalPages.commit([
    ...planned.groups.map((group) => group.statements),
    [
      repos.portalPages.syncStatement(healthSystemId, "documents", {
        ok: true,
        complete: read.complete,
        count: read.items.length,
        gaps: read.gaps,
        documentsCount: planned.documentsCount,
        ...(planned.short !== undefined && { short: planned.short }),
      }),
    ],
    planned.tracking,
  ]);
  return { read, report: planned.report };
}

function readFrom(portal: SessionPortal): Promise<PortalDocumentsLoad> {
  return loadPortalDocuments(sessionPost(portal), () => NONCE);
}

async function missingDocuments(repos: Repos, healthSystemId: string): Promise<number> {
  const rows = await repos.portalPages.listDocuments(healthSystemId);
  return rows.filter((row) => row.missing).length;
}

function numbered(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index + 1);
}

describe("My Documents, paged by a position the session keeps", () => {
  // A live check showed the reset IS honored; these keep a session that did not
  // from flagging anything on its first short read, and show that a short read
  // repeated exactly is then taken as the list's truth (`judgeShortfall`).
  it("refuses empty reads from a position that did not reset, until a day and three passes agree", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    const portal: SessionPortal = { documents: numbered(60), position: 0, resetHonored: false };
    await storeRead(repos, healthSystemId, await readFrom(portal));

    // Hourly passes on a session whose position never resets: every one empty.
    for (let pass = 0; pass < 3; pass++) {
      time.advance(3600);
      const { read, report } = await storeRead(repos, healthSystemId, await readFrom(portal));
      expect(read.items).toHaveLength(0);
      expect(read.partComplete.document).toBe(false);
      expect(read.gaps).toContainEqual({
        part: "my_documents",
        reason: "shorter_than_last",
        count: 1,
      });
      expect(report.removals).toStrictEqual([]);
    }
    expect(await missingDocuments(repos, healthSystemId)).toBe(0);
    const [sync] = await repos.portalPages.listSync();
    expect(sync).toMatchObject({ complete: false, documentsCount: 60 });

    // Still empty a day later: accepted, but nothing flagged before one more
    // complete read agrees on each absence.
    time.advance(24 * 3600);
    const late = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(late.read.partComplete.document).toBe(true);
    expect(late.report.removals).toStrictEqual([]);
    expect(await missingDocuments(repos, healthSystemId)).toBe(0);
  });

  it("refuses a first empty read where a one-page list was", async () => {
    const repos = testRepos({ now: clock().now });
    const healthSystemId = await seedHealthSystem(repos);
    const portal: SessionPortal = { documents: numbered(10), position: 0, resetHonored: false };
    await storeRead(repos, healthSystemId, await readFrom(portal));

    // The second pass reads nothing: a drop of less than a page, but to zero.
    const { read } = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(read.items).toHaveLength(0);
    expect(read.partComplete.document).toBe(false);
    expect(await missingDocuments(repos, healthSystemId)).toBe(0);
  });

  it("flags nothing when two passes page the same session at once", async () => {
    const repos = testRepos({ now: clock().now });
    const healthSystemId = await seedHealthSystem(repos);
    const portal: SessionPortal = { documents: numbered(60), position: 0, resetHonored: true };
    await storeRead(repos, healthSystemId, await readFrom(portal));

    const [first, second] = await Promise.all([readFrom(portal), readFrom(portal)]);
    // Neither read saw the whole list: each skipped what the other was handed.
    expect(documentsRead(first) + documentsRead(second)).toBeLessThan(120);
    await storeRead(repos, healthSystemId, first);
    await storeRead(repos, healthSystemId, second);
    expect(await missingDocuments(repos, healthSystemId)).toBe(0);

    // The next ordinary pass sees everything, and clears every count.
    await storeRead(repos, healthSystemId, await readFrom(portal));
    const absent = await repos.ctx.db
      .prepare("SELECT COUNT(*) AS n FROM portal_documents WHERE absent_reads > 0")
      .first<{ n: number }>();
    expect(absent?.n).toBe(0);
    expect(await missingDocuments(repos, healthSystemId)).toBe(0);
  });

  it("flags a document the portal really dropped once two complete reads agree", async () => {
    const repos = testRepos({ now: clock().now });
    const healthSystemId = await seedHealthSystem(repos);
    const portal: SessionPortal = { documents: numbered(30), position: 0, resetHonored: true };
    await storeRead(repos, healthSystemId, await readFrom(portal));
    portal.documents = portal.documents.filter((n) => n !== 5);

    const first = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(first.read.partComplete.document).toBe(true);
    expect(first.report.removals).toStrictEqual([]);
    expect(first.read.gaps).toContainEqual({
      part: "my_documents",
      reason: "absence_unconfirmed",
      count: 1,
    });
    expect(await missingDocuments(repos, healthSystemId)).toBe(0);

    const second = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(second.report.removals).toHaveLength(1);
    expect(await missingDocuments(repos, healthSystemId)).toBe(1);
    const [sync] = await repos.portalPages.listSync();
    expect(sync?.documentsCount).toBe(29);
  });

  it("does not flag a document that came back between the two reads", async () => {
    const repos = testRepos({ now: clock().now });
    const healthSystemId = await seedHealthSystem(repos);
    const portal: SessionPortal = { documents: numbered(30), position: 0, resetHonored: true };
    await storeRead(repos, healthSystemId, await readFrom(portal));

    portal.documents = portal.documents.filter((n) => n !== 5);
    await storeRead(repos, healthSystemId, await readFrom(portal));
    portal.documents = numbered(30);
    await storeRead(repos, healthSystemId, await readFrom(portal));
    portal.documents = portal.documents.filter((n) => n !== 5);
    const again = await storeRead(repos, healthSystemId, await readFrom(portal));

    expect(again.report.removals).toStrictEqual([]);
    expect(await missingDocuments(repos, healthSystemId)).toBe(0);
  });
});

describe("a document whose extension one read leaves blank", () => {
  it("is no new item, no update and no rewrite, and keeps its extension", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    const handle = { dcsId: "WP-24dcs-a-24x", docId: "WP-24doc-a-24x", organizationId: "" };
    // As the loader builds it: the handle carries the extension the row does.
    const known = document({ unread: false, handle: { ...handle, fileExtension: "PDF" } });
    await storeDocuments(repos, healthSystemId, load([known], []));
    time.advance(3600);
    // Tracking began on the first read; this one is the flake.
    const flaky: PortalDocument = { ...known, downloadOnly: true };
    delete flaky.fileExtension;
    flaky.handle = handle;
    const report = await storeDocuments(repos, healthSystemId, load([flaky], []));
    time.advance(3600);
    const after = await storeDocuments(repos, healthSystemId, load([known], []));

    expect(report).toMatchObject({ written: 0, unchanged: 1, handles: 0, changes: 0 });
    expect(after).toMatchObject({ written: 0, unchanged: 1, handles: 0, changes: 0 });
    const logged = await repos.ctx.db
      .prepare("SELECT COUNT(*) AS n FROM item_changes")
      .first<{ n: number }>();
    expect(logged?.n).toBe(0);
    const [stored] = await repos.portalPages.listDocuments(healthSystemId);
    expect(stored?.payload.fileExtension).toBe("PDF");
    expect(stored?.payload).not.toHaveProperty("downloadOnly");
  });
});

describe("a details call that keeps stopping the pass", () => {
  it("is tried after the rest on the next pass, and held a day after a second strike", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    const struck = referral({ detailsStopper: "portal_unreachable" });
    const result = { identity: RESULT, listDigest: "r-1", rowId: "", detailed: false, scans: 0 };

    await storeReferrals(repos, healthSystemId, [struck]);
    await storeDocuments(
      repos,
      healthSystemId,
      load([], [{ ...result, stopper: "portal_unreachable" }]),
    );
    let referrals = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    let results = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    // One strike: tried again next pass, after everything that never failed.
    expect(await referrals.state("rfl:200000001", "list-1")).toBe("retry");
    expect(await results.state(RESULT, "r-1")).toBe("retry");
    const [stored] = await repos.portalPages.listReferrals(healthSystemId);
    expect(stored?.payload).not.toHaveProperty("detailsStopper");

    time.advance(3600);
    await storeReferrals(repos, healthSystemId, [struck]);
    await storeDocuments(
      repos,
      healthSystemId,
      load([], [{ ...result, stopper: "portal_unreachable" }]),
    );
    referrals = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    results = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
    // The second in a row: held back a day, so it cannot block the queue.
    expect(await referrals.state("rfl:200000001", "list-1")).toBe("failed_recently");
    expect(await results.state(RESULT, "r-1")).toBe("failed_recently");

    // A read clears it all.
    time.advance(25 * 3600);
    await storeReferrals(repos, healthSystemId, [referral(DETAILS)]);
    referrals = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    expect(await referrals.state("rfl:200000001", "list-1")).toBe("known");
    expect(await referrals.stuck("rfl:200000001", "list-1")).toBe(false);
  });

  it("is a standing problem once its details have failed for three days", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    const failing = referral({ detailsError: "portal_parse_failed" });
    await storeReferrals(repos, healthSystemId, [failing]);
    let plan = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    expect(await plan.stuck("rfl:200000001", "list-1")).toBe(false);

    for (let day = 0; day < 3; day++) {
      time.advance(24 * 3600 + 1);
      await storeReferrals(repos, healthSystemId, [failing]);
    }
    plan = await repos.portalPages.referralDetailPlan(healthSystemId, 10);
    expect(await plan.stuck("rfl:200000001", "list-1")).toBe(true);
  });
});

describe("a My Documents list that really got shorter", () => {
  it("is accepted when a second complete read agrees, and a one-off short read heals", async () => {
    const repos = testRepos({ now: clock().now });
    const healthSystemId = await seedHealthSystem(repos);
    const portal: SessionPortal = { documents: numbered(60), position: 0, resetHonored: true };
    await storeRead(repos, healthSystemId, await readFrom(portal));

    // A one-off short read (as a moved position would give), then a whole one: nothing flagged.
    portal.documents = numbered(30);
    const transient = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(transient.read.gaps).toContainEqual({
      part: "my_documents",
      reason: "shorter_than_last",
      count: 1,
    });
    portal.documents = numbered(60);
    const healed = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(healed.read.partComplete.document).toBe(true);
    expect(await missingDocuments(repos, healthSystemId)).toBe(0);

    // A genuine drop: the first short read is refused, the second that agrees is the truth.
    portal.documents = numbered(30);
    const first = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(first.read.partComplete.document).toBe(false);
    const second = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(second.read.partComplete.document).toBe(true);
    expect(second.report.pending).toBe(30);
    const [sync] = await repos.portalPages.listSync();
    expect(sync?.documentsCount).toBe(30);
    // And the normal rule: one more complete read that agrees flags the 30 gone.
    const third = await storeRead(repos, healthSystemId, await readFrom(portal));
    expect(third.report.missing).toBe(30);
  });
});

/** One My Documents row of a content-identical pair: only its own ids and flags differ. */
function twinRow(
  n: number,
  options: { isNew?: boolean; ids?: string } = {},
): Record<string, unknown> {
  const [row = {}] = documentsAnswer([{ n, isNew: options.isNew ?? false, docDesc: "Twin" }])
    .documents as Record<string, unknown>[];
  const ids = options.ids ?? String(n);
  return {
    ...row,
    dcsID: `WP-24dcs-${ids}-24x`,
    docID: `WP-24doc-${ids}-24x`,
    date: "2/1/2026",
    dateRaw: "50001",
  };
}

/** A portal that lists exactly these My Documents rows, newest first, and nothing else. */
function listing(rows: () => Record<string, unknown>[]): PagePost {
  return (path) =>
    Promise.resolve(
      path === PATHS.otherDocuments
        ? { documents: rows() }
        : (EMPTY_ANSWERS.get(path) ?? EMPTY_RESULTS),
    );
}

async function readTwins(repos: Repos, healthSystemId: string, rows: Record<string, unknown>[]) {
  const twins = await repos.portalPages.twinBook(healthSystemId, "documents");
  const load = await loadPortalDocuments(
    listing(() => rows),
    () => NONCE,
    undefined,
    twins,
  );
  return storeRead(repos, healthSystemId, load);
}

/** Each stored document's key with its row ref and unread flag. */
async function twinState(repos: Repos) {
  const { results } = await repos.ctx.db
    .prepare(
      "SELECT document_key, row_ref, unread, state FROM portal_documents ORDER BY document_key",
    )
    .all<{ document_key: string; row_ref: string | null; unread: number; state: string }>();
  return results;
}

async function loggedKinds(repos: Repos): Promise<string[]> {
  const { results } = await repos.ctx.db
    .prepare("SELECT kind FROM item_changes ORDER BY seq")
    .all<{ kind: string }>();
  return results.map((row) => row.kind);
}

async function twinBaseline() {
  const time = clock();
  const repos = testRepos({ now: time.now });
  const healthSystemId = await seedHealthSystem(repos);
  // B is newer (listed first) and unread; A older and read.
  await readTwins(repos, healthSystemId, [twinRow(2, { isNew: true }), twinRow(1)]);
  time.advance(3600);
  return { repos, healthSystemId, time, before: await twinState(repos) };
}

describe("content-identical twins keep their identities", () => {
  it("when the owner reads one: no swap, nothing logged", async () => {
    const { repos, healthSystemId, before } = await twinBaseline();
    await readTwins(repos, healthSystemId, [twinRow(2), twinRow(1)]);
    const after = await twinState(repos);
    expect(after.map((row) => row.row_ref)).toStrictEqual(before.map((row) => row.row_ref));
    expect(after.map((row) => row.unread)).toStrictEqual([0, 0]);
    expect(await loggedKinds(repos)).toStrictEqual([]);
  });

  it("when a new unread twin arrives at the top: exactly one new, the others untouched", async () => {
    const { repos, healthSystemId, before } = await twinBaseline();
    await readTwins(repos, healthSystemId, [
      twinRow(3, { isNew: true }),
      twinRow(2, { isNew: true }),
      twinRow(1),
    ]);
    const after = await twinState(repos);
    expect(after).toHaveLength(3);
    for (const row of before) expect(after).toContainEqual(row);
    expect(await loggedKinds(repos)).toStrictEqual(["new"]);
  });

  it("when the oldest twin leaves: only its identity is absent, the other keeps its own", async () => {
    const { repos, healthSystemId, before } = await twinBaseline();
    const { report } = await readTwins(repos, healthSystemId, [twinRow(2, { isNew: true })]);
    expect(report.pending).toBe(1);
    const after = await twinState(repos);
    expect(after.map((row) => row.row_ref)).toStrictEqual(before.map((row) => row.row_ref));
    expect(await loggedKinds(repos)).toStrictEqual([]);
  });

  it("when one read blanks a field, or the two swap places: nothing moves", async () => {
    const { repos, healthSystemId, before } = await twinBaseline();
    const blank = { ...twinRow(1), docExt: "", downloadOnly: true };
    await readTwins(repos, healthSystemId, [twinRow(2, { isNew: true }), blank]);
    await readTwins(repos, healthSystemId, [twinRow(1), twinRow(2, { isNew: true })]);
    expect(await twinState(repos)).toStrictEqual(before);
    expect(await loggedKinds(repos)).toStrictEqual([]);
  });

  it("when every row id rotates in a new session: no new, nothing missing", async () => {
    const { repos, healthSystemId, before } = await twinBaseline();
    const { report } = await readTwins(repos, healthSystemId, [
      twinRow(2, { isNew: true, ids: "x2" }),
      twinRow(1, { ids: "x1" }),
    ]);
    expect(report).toMatchObject({ written: 0, missing: 0, pending: 0 });
    const after = await twinState(repos);
    // Paired oldest first: each identity keeps its own flag, and takes the new id.
    expect(after.map((row) => [row.document_key, row.unread])).toStrictEqual(
      before.map((row) => [row.document_key, row.unread]),
    );
    expect(after.map((row) => row.row_ref)).not.toStrictEqual(before.map((row) => row.row_ref));
    expect(await loggedKinds(repos)).toStrictEqual([]);
  });
});

describe("twins across a removal and a new session", () => {
  it("never moves a newer twin onto the number of one that left", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    // Three twins, newest first: #3 (row 3), #2 (row 2), #1 (row 1).
    await readTwins(repos, healthSystemId, [twinRow(3), twinRow(2), twinRow(1)]);
    const before = await twinState(repos);
    // Row 2 leaves: pending its second read.
    time.advance(3600);
    await readTwins(repos, healthSystemId, [twinRow(3), twinRow(1)]);
    // A new session: no row id matches any more.
    time.advance(3600);
    await readTwins(repos, healthSystemId, [twinRow(3, { ids: "x3" }), twinRow(1, { ids: "x1" })]);

    const after = await twinState(repos);
    // The same three rows, none re-keyed: only the one that left is no longer listed.
    expect(after.map((row) => row.document_key)).toStrictEqual(
      before.map((row) => row.document_key),
    );
    expect(await loggedKinds(repos)).toStrictEqual(["no_longer_listed"]);
    const { results } = await repos.ctx.db
      .prepare("SELECT twin_ordinal, state FROM portal_documents ORDER BY twin_ordinal")
      .all<{ twin_ordinal: number; state: string }>();
    expect(results).toStrictEqual([
      { twin_ordinal: 1, state: "active" },
      { twin_ordinal: 2, state: "missing" },
      { twin_ordinal: 3, state: "active" },
    ]);
  });

  it("gives a new twin the number above a gap, and never touches the row past it", async () => {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    await readTwins(repos, healthSystemId, [twinRow(3), twinRow(2), twinRow(1)]);
    // A commit cut short: #3 stored, #2 never written.
    await repos.ctx.db.prepare("DELETE FROM portal_documents WHERE twin_ordinal = 2").run();
    const third = await repos.ctx.db
      .prepare("SELECT document_key, row_ref FROM portal_documents WHERE twin_ordinal = 3")
      .first<{ document_key: string; row_ref: string }>();
    time.advance(3600);
    await readTwins(repos, healthSystemId, [twinRow(4), twinRow(3), twinRow(1)]);

    const { results } = await repos.ctx.db
      .prepare(
        "SELECT twin_ordinal, document_key, row_ref FROM portal_documents ORDER BY twin_ordinal",
      )
      .all<{ twin_ordinal: number; document_key: string; row_ref: string }>();
    expect(results.map((row) => row.twin_ordinal)).toStrictEqual([1, 3, 4]);
    expect(results.find((row) => row.twin_ordinal === 3)).toMatchObject({
      document_key: third?.document_key,
      row_ref: third?.row_ref,
    });
  });
});

describe("a result already opened is opened again on a clock", () => {
  const HOUR = 3600;
  const DAY = 86_400;
  const opened = { identity: RESULT, listDigest: "r-1", rowId: "", detailed: true, scans: 1 };

  async function openedOnce() {
    const time = clock();
    const repos = testRepos({ now: time.now });
    const healthSystemId = await seedHealthSystem(repos);
    await storeDocuments(repos, healthSystemId, load([scan(1)], [opened]));
    const dated = (daysAgo: number) => new Date((time.now() - daysAgo * DAY) * 1000).toISOString();
    const stateAt = async (date?: string) => {
      const plan = await repos.portalPages.resultDetailPlan(healthSystemId, 15);
      return plan.state(RESULT, "r-1", date);
    };
    return { time, repos, healthSystemId, dated, stateAt };
  }

  it("a recent result daily, any other on a fortnight's rotation", async () => {
    const { time, dated, stateAt } = await openedOnce();
    const recent = dated(10);
    const old = dated(200);
    time.advance(23 * HOUR);
    expect(await stateAt(recent)).toBe("known");
    // A pass that starts a little early the next day still finds it due.
    time.advance(50 * 60);
    expect(await stateAt(recent)).toBe("recheck_recent");
    expect(await stateAt(old)).toBe("known");
    expect(await stateAt()).toBe("known");
    time.advance(13 * DAY);
    expect(await stateAt(old)).toBe("recheck_rotation");
    expect(await stateAt()).toBe("recheck_rotation");
    // A result never opened, or whose entry changed, stays ahead of every re-check.
    const fresh = await openedOnce();
    const plan = await fresh.repos.portalPages.resultDetailPlan(fresh.healthSystemId, 15);
    expect(await plan.state("res:b#1", "r-9")).toBe("open");
    expect(await plan.state(RESULT, "r-2")).toBe("changed");
    expect(await plan.checkedAt?.(RESULT)).toBe(fresh.time.now());
  });

  it("logs nothing when the scans are the same, and one new for a scan attached since", async () => {
    const { time, repos, healthSystemId, dated, stateAt } = await openedOnce();
    expect(await loggedKinds(repos)).toStrictEqual([]);
    time.advance(DAY);
    expect(await stateAt(dated(10))).toBe("recheck_recent");
    const same = await storeDocuments(repos, healthSystemId, load([scan(1)], [opened]));
    expect(same).toMatchObject({ written: 0, missing: 0, pending: 0 });
    expect(await loggedKinds(repos)).toStrictEqual([]);
    // Checked again: not due until a day later.
    expect(await stateAt(dated(11))).toBe("known");

    time.advance(DAY);
    const attached = await storeDocuments(
      repos,
      healthSystemId,
      load([scan(1), scan(2)], [{ ...opened, scans: 2 }]),
    );
    expect(attached.written).toBe(1);
    expect(await loggedKinds(repos)).toStrictEqual(["new"]);
  });

  it("a re-check that fails is held a day and keeps the scans it had", async () => {
    const { time, repos, healthSystemId, dated, stateAt } = await openedOnce();
    time.advance(DAY);
    await storeDocuments(
      repos,
      healthSystemId,
      load([], [{ ...opened, detailed: false, scans: 0, failure: "portal_parse_failed" }]),
    );
    expect(await stateAt(dated(10))).toBe("failed_recently");
    const scans = await repos.ctx.db
      .prepare("SELECT state FROM portal_documents WHERE health_system_id = ?")
      .bind(healthSystemId)
      .all<{ state: string }>();
    expect(scans.results).toStrictEqual([{ state: "active" }]);
    expect(await loggedKinds(repos)).toStrictEqual([]);

    // A day on, it is due again, in the re-check queue.
    time.advance(DAY + 1);
    expect(await stateAt(dated(12))).toBe("recheck_recent");
  });
});
