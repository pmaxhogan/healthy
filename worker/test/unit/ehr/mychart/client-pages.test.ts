// The portal clients' three list-page loaders, wired to a stub portal.
//
// What matters: each loader POSTs JSON under the instance's mount with the
// visits page's antiforgery token in a header, the token page is read once and
// shared by every page, a 200 carrying a page instead of JSON is a failure and
// never an empty list, and the `custom_oidc` client reads the same pages the
// classic one does. The parsing itself is `referrals.test.ts` and friends.

import { describe, expect, it } from "vitest";

import { createMyChartClient } from "../../../../src/ehr/mychart/client.ts";
import { CookieJar } from "../../../../src/ehr/mychart/cookie-jar.ts";
import { createCustomOidcClient } from "../../../../src/ehr/mychart/custom-oidc/client.ts";
import { noopLogger } from "../../../../src/lib/log.ts";

import { HOST, MOUNT, TOKEN_2, html, json, stubPortal, visitsListPage } from "./fixtures.ts";

import type { PortalEndpoint } from "../../../../src/ehr/mychart/discovery.ts";
import type { AppError } from "../../../../src/lib/errors.ts";
import type { PortalFetchStub } from "./fixtures.ts";

const T0 = 1_767_225_600;

const CLASSIC: PortalEndpoint = {
  baseUrl: HOST,
  mountPath: MOUNT,
  usernameField: "LoginIdentifier",
  antiforgeryFieldName: "__RequestVerificationToken",
};

const CUSTOM: PortalEndpoint = {
  ...CLASSIC,
  usernameField: "Username",
  flavor: "custom_oidc",
  authBaseUrl: HOST,
  apiBasePath: "/example-api",
};

const ANSWERS = new Map<string, unknown>([
  ["api/referrals/listReferrals", { referralList: [], canSeeAuthorizations: false }],
  ["api/health-upkeep/GetHealthUpkeepData", { upcomingOrders: {} }],
  ["api/letters/GetLettersList", { letters: [] }],
  ["api/documents/viewer/LoadOtherDocuments", { documents: [] }],
  ["api/test-results/GetCommunityInfo", { organizations: {} }],
  [
    "api/test-results/GetList",
    { newResultGroups: [], newResults: {}, areResultsFullyLoaded: true },
  ],
]);

/** A signed-in portal whose list pages answer empty, or with a page where `htmlFor` says. */
function pagesPortal(htmlFor = ""): PortalFetchStub {
  return stubPortal((call) => {
    const path = new URL(call.url).pathname;
    if (call.method === "GET" && path === `${MOUNT}Visits/VisitsList`) {
      return html(visitsListPage());
    }
    const route = path.slice(MOUNT.length);
    if (route === htmlFor && call.method === "POST") {
      return html("<!doctype html><html><body>Something went wrong</body></html>");
    }
    const answer = call.method === "POST" ? ANSWERS.get(route) : undefined;
    return answer === undefined ? new Response("not found", { status: 404 }) : json(answer);
  });
}

function classic(stub: PortalFetchStub) {
  return createMyChartClient({
    endpoint: CLASSIC,
    jar: new CookieJar({ now: () => T0 }),
    fetchImpl: stub.fetchImpl,
    logger: noopLogger,
    now: () => T0,
    random: () => 0.5,
  });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as AppError).code;
  }
  throw new Error("expected the promise to reject");
}

describe("the list pages on the classic client", () => {
  it("posts JSON under the mount with the token in a header, reading the token page once", async () => {
    const stub = pagesPortal();
    const portal = classic(stub);

    await portal.loadReferrals();
    await portal.loadUpcomingOrders();
    const documents = await portal.loadPortalDocuments();

    expect(documents.complete).toBe(true);
    const tokenPages = stub.calls.filter((call) => call.method === "GET");
    expect(tokenPages).toHaveLength(1);
    const posts = stub.calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => new URL(call.url).pathname)).toStrictEqual([
      `${MOUNT}api/referrals/listReferrals`,
      `${MOUNT}api/health-upkeep/GetHealthUpkeepData`,
      `${MOUNT}api/letters/GetLettersList`,
      `${MOUNT}api/documents/viewer/LoadOtherDocuments`,
      `${MOUNT}api/test-results/GetCommunityInfo`,
      `${MOUNT}api/test-results/GetList`,
    ]);
    for (const call of posts) {
      expect(call.headers.__requestverificationtoken).toBe(TOKEN_2);
      expect(call.headers["content-type"]).toContain("application/json");
    }
    const upkeep = JSON.parse(posts[1]?.body ?? "{}") as Record<string, unknown>;
    expect(upkeep.PageNonce).toMatch(/^[\da-f]{32}$/u);
  });

  it("refuses a page where JSON was due rather than reading it as an empty list", async () => {
    const referrals = classic(pagesPortal("api/referrals/listReferrals"));
    const orders = classic(pagesPortal("api/health-upkeep/GetHealthUpkeepData"));

    await expect(codeOf(referrals.loadReferrals())).resolves.toBe("portal_parse_failed");
    await expect(codeOf(orders.loadUpcomingOrders())).resolves.toBe("portal_parse_failed");
  });

  it("keeps a documents part that answers with a page as that part's gap", async () => {
    const load = await classic(pagesPortal("api/letters/GetLettersList")).loadPortalDocuments();

    expect(load.partComplete.letter).toBe(false);
    expect(load.gaps).toContainEqual({ part: "letters", reason: "part_unavailable", count: 1 });
  });
});

describe("the list pages on the custom_oidc client", () => {
  it("reads them through the same classic session", async () => {
    const stub = pagesPortal();
    const portal = createCustomOidcClient({
      endpoint: CUSTOM,
      jar: new CookieJar({ now: () => T0 }),
      fetchImpl: stub.fetchImpl,
      logger: noopLogger,
      now: () => T0,
      random: () => 0.5,
    });

    const orders = await portal.loadUpcomingOrders?.();

    expect(orders?.complete).toBe(true);
    expect(
      stub.calls.some((call) => call.url.endsWith(`${MOUNT}api/health-upkeep/GetHealthUpkeepData`)),
    ).toBe(true);
  });
});
