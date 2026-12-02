// The documents read (letters, My Documents, result scans), against synthetic
// answers (`page-fixtures.ts`).
//
// What matters: each part is read on its own, so one failing part is a gap and
// the others still load; a full first My Documents page is never called
// complete; result paging follows the portal's own "last group key" and stops
// when a page adds nothing; a result the portal marks unread (or with an unread
// comment) is never opened, because opening may mark it read; another
// organisation's result is opened by that organisation's token; and the calls
// that open a letter or a document are never made.

import { describe, expect, it } from "vitest";

import { loadPortalDocuments } from "../../../../src/ehr/mychart/documents.ts";
import { PATHS } from "../../../../src/ehr/mychart/wire.ts";
import { AppError } from "../../../../src/lib/errors.ts";

import {
  EXTERNAL_ORG,
  LOCAL_ORG,
  NONCE,
  callsTo,
  documentsAnswer,
  documentsState,
  failPath,
  fakePost,
  parseFailure,
  resultDetailsAnswer,
  resultKey,
  resultsPage,
  sessionExpired,
} from "./page-fixtures.ts";

import type { DetailPlan } from "../../../../src/ehr/mychart/index.ts";
import type { DetailState } from "../../../../src/ehr/mychart/pages.ts";
import type { PagesState } from "./page-fixtures.ts";

/** `count` documents numbered from `from`. */
function seeds(from: number, count: number): { n: number }[] {
  return Array.from({ length: count }, (_, index) => ({ n: from + index }));
}

function load(state: PagesState) {
  return loadPortalDocuments(fakePost(state), () => NONCE);
}

async function letterOf(state: PagesState) {
  const done = await load(state);
  return done.items.find((item) => item.kind === "letter");
}

/** One result, its prioritized instant set to `instant`. */
function resultAt(instant: string): PagesState {
  const state = documentsState({ results: [{ n: 1 }] });
  const page = state.resultPages.at(0) as { newResults: Record<string, Record<string, unknown>> };
  for (const result of Object.values(page.newResults)) {
    (result.orderMetadata as Record<string, unknown>).prioritizedInstantISO = instant;
  }
  return state;
}

describe("loadPortalDocuments: letters", () => {
  it("reads unread from viewed, and author and department from their maps", async () => {
    const state = documentsState({
      letters: [
        { n: 1, viewed: false, reason: "Example reminder" },
        { n: 2, viewed: true, withAuthor: false },
      ],
    });
    const { items } = await load(state);
    const letters = items.filter((item) => item.kind === "letter");
    expect(letters).toHaveLength(2);
    expect(letters[0]).toMatchObject({
      title: "Example reminder",
      date: "2026-01-10",
      unread: true,
      author: "Example Nurse",
      department: "Example Letters Dept",
      external: false,
      handle: { letterId: "WP-24hno-1-24x", csn: "WP-24csn-1-24x" },
    });
    expect(letters[1]).toMatchObject({ unread: false });
    expect(letters[1]).not.toHaveProperty("author");
    expect(letters[1]).not.toHaveProperty("department");
  });

  it("a letters part failing to parse is part_failed while the others still load", async () => {
    const state = documentsState({ documents: [{ n: 1 }] });
    failPath(state, PATHS.lettersList, parseFailure());
    const load1 = await load(state);
    expect(load1.gaps).toContainEqual({ part: "letters", reason: "part_failed", count: 1 });
    expect(load1.partComplete).toEqual({ letter: false, document: true, result_scan: true });
    expect(load1.complete).toBe(false);
    expect(load1.items.map((item) => item.kind)).toEqual(["document"]);
  });

  it("fails the whole page when no part of it answers with JSON", async () => {
    const state = documentsState();
    const page = new AppError("portal_parse_failed", "synthetic page", {
      endpoint: "x",
      status: 404,
      answeredWithPage: true,
    });
    for (const path of [PATHS.lettersList, PATHS.otherDocuments, PATHS.resultsCommunity]) {
      failPath(state, path, page);
    }
    await expect(load(state)).rejects.toMatchObject({
      code: "portal_parse_failed",
      details: { answeredWithPage: true },
    });
  });

  it("keys a letter on its own row, so a blank author lookup does not re-key it", async () => {
    const named = documentsState({ letters: [{ n: 1 }] });
    const blank = documentsState({ letters: [{ n: 1 }] });
    // The author's id is still on the row; the map that names it came back empty.
    (blank.answers.get(PATHS.lettersList) as { users: Record<string, unknown> }).users = {};
    const before = await letterOf(named);
    const after = await letterOf(blank);
    expect(after?.identity).toBe(before?.identity);
    expect(before).toHaveProperty("author");
    expect(after).not.toHaveProperty("author");
  });

  it("keys a result on its name and type, so a moved instant does not re-key its scans", async () => {
    const first = await load(resultAt("2026-01-05T15:00:00Z"));
    const later = await load(resultAt("2026-01-06T09:00:00Z"));
    expect(later.results.map((result) => result.identity)).toStrictEqual(
      first.results.map((result) => result.identity),
    );
  });

  it("a session ending on the first call is rethrown", async () => {
    const state = documentsState();
    failPath(state, PATHS.lettersList, sessionExpired());
    await expect(load(state)).rejects.toMatchObject({ code: "portal_session_expired" });
  });
});

describe("loadPortalDocuments: My Documents", () => {
  it("reads unread from new, with type, title, ISO date, extension and handle", async () => {
    const state = documentsState({
      documents: [
        {
          n: 3,
          isNew: true,
          docType: "Invented Form Type",
          docDesc: "Example certificate",
          docExt: "TIF",
        },
      ],
    });
    const { items } = await load(state);
    const [item] = items;
    expect(item).toMatchObject({
      kind: "document",
      title: "Example certificate",
      docType: "Invented Form Type",
      date: "2026-02-04",
      unread: true,
      fileExtension: "TIF",
      external: false,
      handle: {
        dcsId: "WP-24dcs-3-24x",
        docId: "WP-24doc-3-24x",
        fileExtension: "TIF",
        organizationId: "",
      },
    });
    expect(callsTo(state, PATHS.otherDocuments)[0]?.body).toEqual({ isInitialLoad: true });
  });

  it("loads more with isInitialLoad false until a page is short, keeping every document", async () => {
    const state = documentsState();
    state.documentPages = [
      documentsAnswer(seeds(1, 25)),
      documentsAnswer(seeds(26, 25)),
      documentsAnswer(seeds(51, 8)),
    ];
    const done = await load(state);
    expect(callsTo(state, PATHS.otherDocuments).map((call) => call.body)).toEqual([
      { isInitialLoad: true },
      { isInitialLoad: false },
      { isInitialLoad: false },
    ]);
    expect(done.items.filter((item) => item.kind === "document")).toHaveLength(58);
    expect(done.partComplete.document).toBe(true);
    expect(done.gaps).toEqual([]);
  });

  it("asks once more when the total is an exact multiple of a page, and stops on none", async () => {
    const state = documentsState();
    state.documentPages = [
      documentsAnswer(seeds(1, 25)),
      documentsAnswer(seeds(26, 25)),
      documentsAnswer([]),
    ];
    const done = await load(state);
    expect(callsTo(state, PATHS.otherDocuments)).toHaveLength(3);
    expect(done.items).toHaveLength(50);
    expect(done.partComplete.document).toBe(true);
  });

  it("stops with part_failed when a full page repeats only documents already read", async () => {
    const state = documentsState();
    state.documentPages = [documentsAnswer(seeds(1, 25))]; // repeats forever
    const done = await load(state);
    expect(callsTo(state, PATHS.otherDocuments)).toHaveLength(2);
    expect(done.gaps).toContainEqual({ part: "my_documents", reason: "part_failed", count: 1 });
    expect(done.partComplete.document).toBe(false);
    expect(done.items).toHaveLength(25);
  });

  it("is part_failed when a later page repeats even one row an earlier page gave", async () => {
    const state = documentsState();
    // The session's position moved back under this read: page two overlaps page one.
    state.documentPages = [
      documentsAnswer(seeds(1, 25)),
      documentsAnswer(seeds(20, 25)),
      documentsAnswer(seeds(45, 3)),
    ];
    const done = await load(state);
    expect(done.gaps).toContainEqual({ part: "my_documents", reason: "part_failed", count: 1 });
    expect(done.partComplete.document).toBe(false);
    expect(callsTo(state, PATHS.otherDocuments)).toHaveLength(2);
  });

  it("is part_failed when one page lists the same row twice", async () => {
    const state = documentsState();
    state.documentPages = [documentsAnswer([...seeds(1, 3), { n: 2 }])];
    const done = await load(state);
    expect(done.gaps).toContainEqual({ part: "my_documents", reason: "part_failed", count: 1 });
    expect(done.partComplete.document).toBe(false);
  });

  it("does not count rows that name no portal id as repeats", async () => {
    const state = documentsState();
    const answer = documentsAnswer(seeds(1, 2));
    for (const row of answer.documents as Record<string, unknown>[]) {
      row.dcsID = "";
      row.docID = "";
    }
    state.documentPages = [answer];
    const done = await load(state);
    expect(done.partComplete.document).toBe(true);
    expect(done.items.filter((item) => item.kind === "document")).toHaveLength(2);
  });

  it("keys a document the same when one read blanks its extension and flips its offer flags", async () => {
    const steady = documentsState({ documents: [{ n: 1 }, { n: 2 }] });
    const flaky = documentsState({ documents: [{ n: 1 }, { n: 2 }] });
    const rows = (
      flaky.answers.get(PATHS.otherDocuments) as { documents: Record<string, unknown>[] }
    ).documents;
    const row = rows.at(1);
    if (row === undefined) throw new Error("no row");
    row.docExt = "";
    row.downloadOnly = true;
    const before = await load(steady);
    const after = await load(flaky);
    expect(after.items.map((item) => item.identity)).toStrictEqual(
      before.items.map((item) => item.identity),
    );
    expect(after.items.at(1)).not.toHaveProperty("fileExtension");
  });

  it("fewer than 25 documents is complete", async () => {
    const state = documentsState({
      documents: Array.from({ length: 24 }, (_, index) => ({ n: index + 1 })),
    });
    const done = await load(state);
    expect(done.partComplete.document).toBe(true);
    expect(done.gaps).toEqual([]);
  });

  it("counts a non-object row as unparsed", async () => {
    const state = documentsState();
    const answer = documentsAnswer([{ n: 1 }]);
    (answer.documents as unknown[]).push(7);
    state.answers.set(PATHS.otherDocuments, answer);
    const done = await load(state);
    expect(done.gaps).toContainEqual({ part: "my_documents", reason: "unparsed", count: 1 });
    expect(done.partComplete.document).toBe(false);
  });
});

describe("loadPortalDocuments: result paging", () => {
  it("sends the first body, then lastGroupKeys with maxResults 100 until fully loaded", async () => {
    const state = documentsState();
    state.resultPages = [
      resultsPage([{ n: 1 }], {
        more: { [LOCAL_ORG]: "WP-24last-1-24x", [EXTERNAL_ORG]: "WP-24last-2-24x" },
      }),
      resultsPage([{ n: 2 }], { more: { [LOCAL_ORG]: "WP-24last-3-24x" } }),
      resultsPage([{ n: 3 }]),
    ];
    for (const n of [1, 2, 3])
      state.resultDetails.set(resultKey(n), resultDetailsAnswer({ n }, []));
    const done = await load(state);
    const bodies = callsTo(state, PATHS.resultsList).map((call) => call.body);
    expect(bodies).toEqual([
      {
        groupType: "UNINITIALIZED",
        searchString: "",
        maxResults: 0,
        isCurAdmFilterEnabled: false,
        startDate: "",
        endDate: "",
      },
      {
        groupType: "ORDER",
        searchString: "",
        lastGroupKeys: { [LOCAL_ORG]: "WP-24last-1-24x", [EXTERNAL_ORG]: "WP-24last-2-24x" },
        maxResults: 100,
        isCurAdmFilterEnabled: false,
        startDate: "",
        endDate: "",
      },
      {
        groupType: "ORDER",
        searchString: "",
        lastGroupKeys: { [LOCAL_ORG]: "WP-24last-3-24x" },
        maxResults: 100,
        isCurAdmFilterEnabled: false,
        startDate: "",
        endDate: "",
      },
    ]);
    expect(done.results.map((sighting) => sighting.detailed)).toEqual([true, true, true]);
    expect(done.partComplete.result_scan).toBe(true);
    expect(callsTo(state, PATHS.resultsCommunity)).toHaveLength(1);
  });

  it("a page that claims more but adds nothing is part_failed on results, not a loop", async () => {
    const state = documentsState();
    const page = resultsPage([{ n: 1 }], { more: { [LOCAL_ORG]: "WP-24last-1-24x" } });
    state.resultPages = [page]; // the last page repeats forever
    const done = await load(state);
    expect(callsTo(state, PATHS.resultsList)).toHaveLength(2);
    expect(done.gaps).toContainEqual({ part: "results", reason: "part_failed", count: 1 });
    expect(done.partComplete.result_scan).toBe(false);
  });
});

describe("loadPortalDocuments: opening results", () => {
  it("never opens a result marked New, and reports unread_not_opened", async () => {
    const state = documentsState({ results: [{ n: 1, read: "New" }] });
    const done = await load(state);
    expect(callsTo(state, PATHS.resultDetails)).toHaveLength(0);
    expect(done.gaps).toContainEqual({
      part: "result_details",
      reason: "unread_not_opened",
      count: 1,
    });
    expect(done.results).toMatchObject([{ detailed: false, scans: 0 }]);
  });

  it("never opens a Read result with an unread provider comment", async () => {
    const state = documentsState({ results: [{ n: 1, read: "Read", unreadComment: true }] });
    const done = await load(state);
    expect(callsTo(state, PATHS.resultDetails)).toHaveLength(0);
    expect(done.gaps).toContainEqual({
      part: "result_details",
      reason: "unread_not_opened",
      count: 1,
    });
  });

  it("treats details with no results array as a failure, never as checked with no scans", async () => {
    const state = documentsState({ results: [{ n: 1 }] });
    state.resultDetails.set(resultKey(1), { orderName: "x", key: resultKey(1) });
    const done = await load(state);
    expect(done.results).toMatchObject([
      { detailed: false, scans: 0, failure: "portal_parse_failed" },
    ]);
    expect(done.gaps).toContainEqual({
      part: "result_details",
      reason: "details_failed",
      count: 1,
    });
  });

  it("does not reopen a result whose details failed within the day, and says so", async () => {
    const probe = await load(documentsState({ results: [{ n: 1 }] }));
    const firstDigest = probe.results[0]?.listDigest;
    const state = documentsState({ results: [{ n: 1 }, { n: 2 }] });
    state.resultDetails.set(resultKey(2), resultDetailsAnswer({ n: 2 }, []));
    const plan: DetailPlan = {
      pace: 1,
      stuck: () => Promise.resolve(false),
      state: (_identity, listDigest) =>
        Promise.resolve(listDigest === firstDigest ? "failed_recently" : "open"),
    };
    const done = await loadPortalDocuments(fakePost(state), () => NONCE, plan);
    expect(callsTo(state, PATHS.resultDetails).map((call) => call.body.orderKey)).toEqual([
      resultKey(2),
    ]);
    expect(done.gaps).toContainEqual({
      part: "result_details",
      reason: "details_failed",
      count: 1,
    });
  });

  it("opens new, then changed, then retried, then re-checks oldest check first", async () => {
    const seeds = [1, 2, 3, 4, 5, 6].map((n) => ({ n }));
    const state = documentsState({ results: seeds });
    for (const seed of seeds)
      state.resultDetails.set(resultKey(seed.n), resultDetailsAnswer(seed, []));
    const probe = await load(documentsState({ results: seeds }));
    const byIdentity = new Map(probe.results.map((result, index) => [result.identity, index + 1]));
    // Listed newest first: n=1 is the first row. Its state and last check, by row.
    const states: Record<number, DetailState> = {
      1: "recheck_rotation",
      2: "recheck_recent",
      3: "retry",
      4: "changed",
      5: "recheck_recent",
      6: "open",
    };
    const checked: Record<number, number> = { 1: 10, 2: 300, 5: 200 };
    const plan: DetailPlan = {
      pace: Infinity,
      stuck: () => Promise.resolve(false),
      state: (identity) => Promise.resolve(states[byIdentity.get(identity) ?? 0] ?? "known"),
      checkedAt: (identity) => Promise.resolve(checked[byIdentity.get(identity) ?? 0] ?? null),
    };
    await loadPortalDocuments(fakePost(state), () => NONCE, plan);
    expect(callsTo(state, PATHS.resultDetails).map((call) => call.body.orderKey)).toEqual(
      [6, 4, 3, 5, 2, 1].map((n) => resultKey(n)),
    );
  });

  it("leaves a re-check the pace cannot reach out quietly: no backfill_pending", async () => {
    const seeds = [{ n: 1 }, { n: 2 }, { n: 3 }];
    const state = documentsState({ results: seeds });
    for (const seed of seeds)
      state.resultDetails.set(resultKey(seed.n), resultDetailsAnswer(seed, []));
    const probe = await load(documentsState({ results: seeds }));
    const [first] = probe.results;
    const plan: DetailPlan = {
      pace: 1,
      stuck: () => Promise.resolve(false),
      state: (identity) =>
        Promise.resolve(identity === first?.identity ? "open" : "recheck_rotation"),
      checkedAt: () => Promise.resolve(1),
    };
    const done = await loadPortalDocuments(fakePost(state), () => NONCE, plan);
    expect(callsTo(state, PATHS.resultDetails)).toHaveLength(1);
    expect(done.gaps).toStrictEqual([]);
    expect(done.results.map((result) => result.detailed)).toStrictEqual([true, false, false]);

    // A result never opened that the pace leaves out is still counted.
    const backlog: DetailPlan = { ...plan, state: () => Promise.resolve("open") };
    const behind = await loadPortalDocuments(fakePost(state), () => NONCE, backlog);
    expect(behind.gaps).toStrictEqual([
      { part: "result_details", reason: "backfill_pending", count: 2 },
    ]);
  });

  it("asks the plan with the result's own date", async () => {
    const asked: (string | undefined)[] = [];
    const plan: DetailPlan = {
      pace: 0,
      stuck: () => Promise.resolve(false),
      state: (_identity, _digest, date) => {
        asked.push(date);
        return Promise.resolve("known");
      },
    };
    await loadPortalDocuments(fakePost(resultAt("2026-05-01T10:00:00Z")), () => NONCE, plan);
    expect(asked).toStrictEqual(["2026-05-01T10:00:00.000Z"]);
  });

  it("opens a Read local result with organizationID '' and the portal's nonce", async () => {
    const state = documentsState({ results: [{ n: 1 }] });
    state.resultDetails.set(resultKey(1), resultDetailsAnswer({ n: 1 }, []));
    await load(state);
    expect(callsTo(state, PATHS.resultDetails).map((call) => call.body)).toEqual([
      { organizationID: "", orderKey: resultKey(1), PageNonce: NONCE },
    ]);
  });

  it("opens another organisation's Read result with that organisation's token", async () => {
    const state = documentsState({ results: [{ n: 2, org: EXTERNAL_ORG }] });
    state.resultDetails.set(
      resultKey(2),
      resultDetailsAnswer({ n: 2, org: EXTERNAL_ORG }, [{ dcsId: "WP-24scan-2-24x", ext: "TIF" }]),
    );
    const done = await load(state);
    expect(callsTo(state, PATHS.resultDetails)[0]?.body.organizationID).toBe(EXTERNAL_ORG);
    const [scan] = done.items;
    expect(scan).toMatchObject({ kind: "result_scan", external: true });
    expect(scan?.handle).toMatchObject({ organizationId: EXTERNAL_ORG });
  });

  it("turns scans into result_scan items and counts them on the sighting", async () => {
    const state = documentsState({
      results: [{ n: 1, name: "Example imaging study", type: "PROCEDURE" }],
    });
    state.resultDetails.set(
      resultKey(1),
      resultDetailsAnswer({ n: 1, name: "Example imaging study", type: "PROCEDURE" }, [
        { dcsId: "WP-24scan-1-24x", ext: "TIF" },
        { dcsId: "WP-24scan-2-24x", ext: "PDF" },
      ]),
    );
    const done = await load(state);
    expect(done.items).toHaveLength(2);
    expect(done.items[0]).toMatchObject({
      kind: "result_scan",
      title: "Example imaging study",
      unread: false,
      fileExtension: "TIF",
      external: false,
      result: {
        name: "Example imaging study",
        date: "2026-01-05T15:00:00.000Z",
        type: "PROCEDURE",
      },
      handle: { dcsId: "WP-24scan-1-24x", fileExtension: "TIF", organizationId: "" },
    });
    expect(done.items[0]?.identity).not.toBe(done.items[1]?.identity);
    expect(done.results).toMatchObject([{ detailed: true, scans: 2 }]);
  });

  it("a result with no scans is detailed with zero scans", async () => {
    const state = documentsState({ results: [{ n: 1 }] });
    state.resultDetails.set(resultKey(1), resultDetailsAnswer({ n: 1 }, []));
    const done = await load(state);
    expect(done.items).toEqual([]);
    expect(done.results).toMatchObject([{ detailed: true, scans: 0 }]);
  });
});

describe("loadPortalDocuments: what is never called", () => {
  it("only list calls and resultDetails are ever made", async () => {
    const state = documentsState({
      letters: [{ n: 1, viewed: false }],
      documents: [{ n: 1, isNew: true }],
      results: [{ n: 1 }, { n: 2, read: "New" }],
    });
    state.resultDetails.set(
      resultKey(1),
      resultDetailsAnswer({ n: 1 }, [{ dcsId: "WP-24scan-1-24x", ext: "TIF" }]),
    );
    await load(state);
    const allowed = new Set<string>([
      PATHS.lettersList,
      PATHS.otherDocuments,
      PATHS.resultsCommunity,
      PATHS.resultsList,
      PATHS.resultDetails,
    ]);
    expect(state.calls.every((call) => allowed.has(call.path))).toBe(true);
    expect(
      state.calls.some((call) => /GetLetterDetails|GetDocumentDetails/iu.test(call.path)),
    ).toBe(false);
  });
});
