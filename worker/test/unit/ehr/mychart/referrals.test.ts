// The referrals crawl, against synthetic list and detail answers
// (`page-fixtures.ts`).
//
// What matters: the list is read once and parsed whole (number, status, ISO
// dates); details are merged onto it, one call per referral, at the plan's
// pace; a details call that fails or a session that ends costs only the
// details, never the list item; and an answer that is not a referral list is an
// error, not an empty list.

import { describe, expect, it } from "vitest";

import { OPEN_EVERYTHING } from "../../../../src/ehr/mychart/pages.ts";
import { loadReferrals, referralStatusWord } from "../../../../src/ehr/mychart/referrals.ts";
import { PATHS } from "../../../../src/ehr/mychart/wire.ts";
import { AppError } from "../../../../src/lib/errors.ts";

import {
  callsTo,
  failPath,
  fakePost,
  newState,
  parseFailure,
  referralDetailsAnswer,
  referralListAnswer,
  referralNumber,
  referralToken,
  referralsState,
  sessionExpired,
} from "./page-fixtures.ts";

describe("loadReferrals: the list", () => {
  it("parses number, status, ISO dates and identity from the list entry", async () => {
    const state = referralsState([
      { n: 1, creationDate: "1/5/2026", start: "1/6/2026", end: "12/31/2026" },
    ]);
    const load = await loadReferrals(fakePost(state));
    const [item] = load.items;
    expect(item).toMatchObject({
      identity: `rfl:${referralNumber(1)}`,
      referralNumber: referralNumber(1),
      statusCode: "2",
      statusText: "Open",
      createdOn: "2026-01-05",
      validFrom: "2026-01-06",
      validThrough: "2026-12-31",
      authorizationVisible: false,
    });
    expect(load.complete).toBe(true);
    expect(load.gaps).toEqual([]);
  });

  it("passes canSeeAuthorizations on as authorizationVisible", async () => {
    const state = referralsState([{ n: 1 }]);
    state.answers.set(
      PATHS.referralList,
      referralListAnswer([{ n: 1 }], { canSeeAuthorizations: true }),
    );
    const load = await loadReferrals(fakePost(state));
    expect(load.items[0]?.authorizationVisible).toBe(true);
  });

  it("keeps an unknown status code as its digits", async () => {
    const state = referralsState([{ n: 1, status: "9", statusString: "" }]);
    const { items } = await loadReferrals(fakePost(state));
    const [item] = items;
    expect(item?.statusCode).toBe("9");
    expect(referralStatusWord("9")).toBe("code_9");
  });

  it("names the confirmed statuses and an absent one", () => {
    expect(referralStatusWord("2")).toBe("open");
    expect(referralStatusWord("6")).toBe("closed");
    expect(referralStatusWord("")).toBe("unknown");
  });

  it("does not call a list the page means to redirect from complete", async () => {
    const state = referralsState([]);
    state.answers.set(PATHS.referralList, { ...referralListAnswer([]), shouldRedirect: true });
    const load = await loadReferrals(fakePost(state));
    expect(load.complete).toBe(false);
    expect(load.gaps).toEqual([{ part: "list", reason: "part_failed", count: 1 }]);
  });

  it("an empty list is a complete load of nothing", async () => {
    const state = newState();
    state.answers.set(PATHS.referralList, referralListAnswer([]));
    const load = await loadReferrals(fakePost(state));
    expect(load).toMatchObject({ items: [], complete: true, gaps: [], requests: 1 });
  });

  it("an answer with no referralList array throws portal_parse_failed", async () => {
    for (const answer of ["<html>not json</html>", null, 42, {}, { referralList: "nope" }]) {
      const state = newState();
      state.answers.set(PATHS.referralList, answer);
      await expect(loadReferrals(fakePost(state))).rejects.toMatchObject({
        code: "portal_parse_failed",
      });
    }
  });

  it("counts a non-object row as unparsed and leaves the list incomplete", async () => {
    const state = referralsState([{ n: 1 }]);
    const answer = referralListAnswer([{ n: 1 }]);
    (answer.referralList as unknown[]).push("junk");
    state.answers.set(PATHS.referralList, answer);
    const load = await loadReferrals(fakePost(state));
    expect(load.items).toHaveLength(1);
    expect(load.gaps).toEqual([{ part: "list", reason: "unparsed", count: 1 }]);
    expect(load.complete).toBe(false);
  });
});

describe("loadReferrals: the details", () => {
  it("merges services, specialty and both sides onto the list entry", async () => {
    const state = referralsState([{ n: 1 }]);
    const load = await loadReferrals(fakePost(state));
    const [item] = load.items;
    expect(item).toMatchObject({
      detailed: true,
      specialty: "Example Specialty Consult",
      authorizationCount: 0,
      services: [
        { code: "12345", description: "SOME SERVICE DESCRIPTION" },
        { description: "FREE TEXT SERVICE WITHOUT CODE" },
      ],
      referredTo: {
        name: "Dr. Example Specialist",
        specialty: "Example Medicine",
        department: "Example Referral Dept",
        departmentSpecialty: "Example Referral Dept Specialty",
        facility: "Example Specialty Clinic",
      },
      referredBy: { name: "Dr. Example Primary", department: "Example Primary Dept" },
    });
    expect(item?.services?.[1]).not.toHaveProperty("code");
    expect(load.requests).toBe(2);
    expect(callsTo(state, PATHS.referralDetails)[0]?.body).toEqual({
      RflId: referralToken(1),
      GetFullRFL: true,
    });
  });

  it("counts the authorizations the details list", async () => {
    const state = referralsState([{ n: 1 }]);
    state.referralDetails.set(
      referralToken(1),
      referralDetailsAnswer({ n: 1 }, { authorizations: [{}, {}] }),
    );
    const { items } = await loadReferrals(fakePost(state));
    const [item] = items;
    expect(item?.authorizationCount).toBe(2);
  });

  it("skips the details call for a referral the plan knows", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }]);
    const seen: string[] = [];
    const load = await loadReferrals(fakePost(state), {
      pace: Infinity,
      stuck: () => Promise.resolve(false),
      state: (identity) => {
        seen.push(identity);
        return Promise.resolve(identity === `rfl:${referralNumber(1)}` ? "known" : "open");
      },
    });
    expect(callsTo(state, PATHS.referralDetails).map((call) => call.body.RflId)).toEqual([
      referralToken(2),
    ]);
    expect(load.items.map((item) => item.detailed)).toEqual([false, true]);
    expect(seen).toHaveLength(2);
  });

  it("limits details calls to the pace and reports the rest as backfill_pending", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);
    const load = await loadReferrals(fakePost(state), { ...OPEN_EVERYTHING, pace: 2 });
    expect(callsTo(state, PATHS.referralDetails)).toHaveLength(2);
    expect(load.items.map((item) => item.detailed)).toEqual([true, true, false, false]);
    expect(load.gaps).toEqual([{ part: "details", reason: "backfill_pending", count: 2 }]);
    // A pace is not a list failure: nothing may be marked missing wrongly, and
    // nothing here makes the list itself unproven.
    expect(load.complete).toBe(true);
  });

  it("a details call failing with portal_parse_failed is details_failed and keeps the item", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }]);
    failPath(state, PATHS.referralDetails, parseFailure(), 1);
    state.failures.set(PATHS.referralDetails, { error: parseFailure(), fromCall: 1 });
    const load = await loadReferrals(fakePost(state));
    expect(load.items).toHaveLength(2);
    expect(load.items.every((item) => !item.detailed)).toBe(true);
    expect(load.gaps).toEqual([{ part: "details", reason: "details_failed", count: 2 }]);
    expect(load.complete).toBe(true);
  });

  it("only the failing referral loses its details", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }]);
    state.referralDetails.set(referralToken(1), { nativeReport: "not an object" });
    const load = await loadReferrals(fakePost(state));
    expect(load.items.map((item) => item.detailed)).toEqual([false, true]);
    expect(load.gaps).toEqual([{ part: "details", reason: "details_failed", count: 1 }]);
  });

  it("holds back details that failed within the day, so the rest still open at the pace", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }, { n: 3 }]);
    const failing = new Set([`rfl:${referralNumber(1)}`, `rfl:${referralNumber(2)}`]);
    const load = await loadReferrals(fakePost(state), {
      pace: 1,
      stuck: () => Promise.resolve(false),
      state: (identity) => Promise.resolve(failing.has(identity) ? "failed_recently" : "open"),
    });
    expect(callsTo(state, PATHS.referralDetails).map((call) => call.body.RflId)).toEqual([
      referralToken(3),
    ]);
    expect(load.items.map((item) => item.detailed)).toEqual([false, false, true]);
    expect(load.gaps).toEqual([{ part: "details", reason: "details_failed", count: 2 }]);
  });

  it("names a failing details call's code on the item, for storage to hold back", async () => {
    const state = referralsState([{ n: 1 }]);
    failPath(state, PATHS.referralDetails, parseFailure(), 1);
    const load = await loadReferrals(fakePost(state));
    expect(load.items[0]?.detailsError).toBe("portal_parse_failed");
  });

  it("a session ending during the details stops further details calls", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }, { n: 3 }]);
    failPath(state, PATHS.referralDetails, sessionExpired(), 2);
    const load = await loadReferrals(fakePost(state));
    expect(callsTo(state, PATHS.referralDetails)).toHaveLength(2);
    expect(load.items.map((item) => item.detailed)).toEqual([true, false, false]);
    expect(load.gaps).toEqual([{ part: "details", reason: "session_ended", count: 2 }]);
  });

  it.each(["portal_bot_blocked", "portal_unreachable"] as const)(
    "%s on a details call stops the pace, and holds nothing back",
    async (code) => {
      const state = referralsState([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);
      failPath(state, PATHS.referralDetails, new AppError(code, "synthetic refusal"), 2);
      const load = await loadReferrals(fakePost(state));
      // The refused call was the last one made.
      expect(callsTo(state, PATHS.referralDetails)).toHaveLength(2);
      expect(load.items.map((item) => item.detailed)).toEqual([true, false, false, false]);
      // Neither the refused item nor the ones after it is held back a day.
      expect(load.items.some((item) => item.detailsError !== undefined)).toBe(false);
      expect(load.gaps).toEqual([{ part: "details", reason: "portal_refused", count: 3 }]);
      expect(load.stopped).toBe(code);
      expect(load.complete).toBe(true);
    },
  );

  it("a session ending in the details says so as the load's stop", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }]);
    failPath(state, PATHS.referralDetails, sessionExpired(), 1);
    const load = await loadReferrals(fakePost(state));
    expect(load.stopped).toBe("portal_session_expired");
    expect(load.items.some((item) => item.detailsError !== undefined)).toBe(false);
  });

  it("opens a referral whose last try failed only after every one that never failed", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }, { n: 3 }]);
    await loadReferrals(fakePost(state), {
      pace: Infinity,
      stuck: () => Promise.resolve(false),
      state: (identity) =>
        Promise.resolve(identity === `rfl:${referralNumber(1)}` ? "retry" : "open"),
    });
    expect(callsTo(state, PATHS.referralDetails).map((call) => call.body.RflId)).toEqual([
      referralToken(2),
      referralToken(3),
      referralToken(1),
    ]);
  });

  it("marks the referral whose details call stopped the details, for a strike", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }]);
    failPath(state, PATHS.referralDetails, new AppError("portal_unreachable", "synthetic"), 1);
    const load = await loadReferrals(fakePost(state));
    expect(load.items.map((item) => item.detailsStopper)).toEqual([
      "portal_unreachable",
      undefined,
    ]);
    expect(load.items.some((item) => item.detailsError !== undefined)).toBe(false);
  });

  it("strikes no referral for a refusal or a dead session: they say nothing about the item", async () => {
    for (const error of [new AppError("portal_bot_blocked", "synthetic"), sessionExpired()]) {
      const state = referralsState([{ n: 1 }, { n: 2 }]);
      failPath(state, PATHS.referralDetails, error, 1);
      const load = await loadReferrals(fakePost(state));
      expect(load.items.some((item) => item.detailsStopper !== undefined)).toBe(false);
      expect(load.stopped).toBe(error.code);
    }
  });

  it("calls a failing referral's gap stuck once the plan says it has failed for days", async () => {
    const state = referralsState([{ n: 1 }]);
    failPath(state, PATHS.referralDetails, parseFailure(), 1);
    const load = await loadReferrals(fakePost(state), {
      ...OPEN_EVERYTHING,
      stuck: () => Promise.resolve(true),
    });
    expect(load.gaps).toEqual([{ part: "details", reason: "details_stuck", count: 1 }]);
  });

  it("stops the details when the pass's time is spent, holding nothing back", async () => {
    const state = referralsState([{ n: 1 }, { n: 2 }]);
    let spent = false;
    const post = fakePost(state);
    const load = await loadReferrals(
      (path, label, body) => {
        spent = true;
        return post(path, label, body);
      },
      { ...OPEN_EVERYTHING, expired: () => spent },
    );
    // The list call spent it: no details call at all.
    expect(callsTo(state, PATHS.referralDetails)).toHaveLength(0);
    expect(load.gaps).toEqual([{ part: "details", reason: "pass_deadline", count: 2 }]);
    expect(load.items.some((item) => item.detailsError !== undefined)).toBe(false);
  });

  it("a session ending on the list itself is thrown", async () => {
    const state = referralsState([{ n: 1 }]);
    failPath(state, PATHS.referralList, sessionExpired());
    let caught: unknown;
    try {
      await loadReferrals(fakePost(state));
    } catch (error) {
      caught = error;
    }
    expect((caught as AppError).code).toBe("portal_session_expired");
  });
});
