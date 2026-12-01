// `portalFetch`'s redirect rules, which are the ones that decide where a
// credential can end up.
//
// The rest of `http.ts` (cookies on intermediate hops, the empty-body rule, the
// WAF/challenge mapping) is exercised through `client.test.ts` and
// `discovery.test.ts` against realistic pages. What is pinned here is only the
// movement policy, because it is a security boundary and because the cases are
// easier to read as bare hops than as a scrape.
//
// Every host is invented and under a reserved TLD.

import { describe, expect, it, vi } from "vitest";

import { portalFetch } from "../../../../src/ehr/mychart/http.ts";
import { noopLogger } from "../../../../src/lib/log.ts";

import {
  html,
  metaRedirectPageWithNoscriptDecoy,
  noscriptOnlyScriptRedirectPage,
  redirect,
  stubPortal,
} from "./fixtures.ts";

import type { AppError } from "../../../../src/lib/errors.ts";
import type { PortalFetchStub } from "./fixtures.ts";

const SITE = "https://portal.example-portal.test";
/** A second origin on the same registrable domain. */
const SIBLING = "https://alias.example-portal.test";
/** A different registrable domain entirely. */
const OFFSITE = "https://attacker.example";
/**
The same host over plain http.

Derived rather than written out: a literal `http://` URL in this repository is
rewritten to `https://` by an eslint fixer, which would quietly turn the two
downgrade tests below into tests of nothing.
*/
const INSECURE = SITE.replace("https://", "http://");

function deps(stub: PortalFetchStub) {
  return { fetchImpl: stub.fetchImpl, logger: noopLogger, jar: undefined };
}

async function errorOf(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error("expected the promise to reject");
}

describe("portalFetch: where a redirect may go", () => {
  it("follows a Location header to another origin on the same site", async () => {
    const stub = stubPortal((call) =>
      call.url.startsWith(SITE) ? redirect(`${SIBLING}/Home`) : html("<p>home</p>"),
    );

    const response = await portalFetch(deps(stub), { url: `${SITE}/Home`, endpoint: "Home" });

    expect(response.url).toBe(`${SIBLING}/Home`);
    expect(response.hops).toBe(1);
  });

  it("refuses a Location header that leaves the site, naming the origin for the UI", async () => {
    const stub = stubPortal(() => redirect(`${OFFSITE}/Home`));

    const error = await errorOf(portalFetch(deps(stub), { url: `${SITE}/Home`, endpoint: "Home" }));

    expect(error.code).toBe("portal_redirected_offsite");
    expect(error.details).toStrictEqual({ endpoint: "Home", landedOrigin: OFFSITE });
    // Refused before the second request is even made.
    expect(stub.calls).toHaveLength(1);
  });

  it("refuses a downgrade to http on the very same host", async () => {
    const stub = stubPortal(() => redirect(`${INSECURE}/Home`));

    const error = await errorOf(portalFetch(deps(stub), { url: `${SITE}/Home`, endpoint: "Home" }));

    expect(error.code).toBe("portal_insecure_redirect");
    // A scheme, never a host: this detail is safe in a log line.
    expect(error.details).toStrictEqual({ endpoint: "Home", scheme: "http:" });
    expect(stub.calls).toHaveLength(1);
  });

  it("refuses a first hop that is not https, before sending anything", async () => {
    const stub = stubPortal(() => html("<p>home</p>"));

    const error = await errorOf(
      portalFetch(deps(stub), { url: `${INSECURE}/Home`, endpoint: "Home" }),
    );

    expect(error.code).toBe("portal_insecure_redirect");
    expect(stub.calls).toStrictEqual([]);
  });

  it("follows a body redirect within the origin", async () => {
    const redirecting = `<script>window.location.href = "${SITE}/Landing";</script>`;
    const stub = stubPortal((call) => html(call.url.endsWith("/Home") ? redirecting : "<p>ok</p>"));

    const response = await portalFetch(deps(stub), {
      url: `${SITE}/Home`,
      endpoint: "Home",
      followBodyRedirects: true,
    });

    expect(response.url).toBe(`${SITE}/Landing`);
  });

  it("never follows a body redirect across an origin, even within the site", async () => {
    // A `<meta refresh>` or a `window.location` is content the page chose, and
    // the cheapest thing for a compromised page to inject. The 200 is returned
    // as-is instead, so a caller that was looking for a login form simply does
    // not find one.
    const body = `<meta http-equiv="refresh" content="0;url=${SIBLING}/Landing" />`;
    const stub = stubPortal(() => html(body));

    const response = await portalFetch(deps(stub), {
      url: `${SITE}/Home`,
      endpoint: "Home",
      followBodyRedirects: true,
    });

    expect(response.url).toBe(`${SITE}/Home`);
    expect(response.body).toBe(body);
    expect(stub.calls).toHaveLength(1);
  });

  it("follows a same-origin meta refresh outside noscript, ignoring a noscript decoy", async () => {
    // A real browser with JavaScript enabled never renders a `<noscript>`
    // element's content, so a redirect hidden inside one must not be preferred
    // over -- or confused with -- a real one that sits outside it.
    const body = metaRedirectPageWithNoscriptDecoy(`${SITE}/Landing`, `${SITE}/nojs.asp`);
    const stub = stubPortal((call) => html(call.url.endsWith("/Home") ? body : "<p>ok</p>"));

    const response = await portalFetch(deps(stub), {
      url: `${SITE}/Home`,
      endpoint: "Home",
      followBodyRedirects: true,
    });

    expect(response.url).toBe(`${SITE}/Landing`);
    expect(stub.calls.map((call) => call.url)).not.toContain(`${SITE}/nojs.asp`);
  });

  it("ignores a window.location redirect that sits inside noscript", async () => {
    const body = noscriptOnlyScriptRedirectPage(`${SITE}/nojs.asp`);
    const stub = stubPortal(() => html(body));

    const response = await portalFetch(deps(stub), {
      url: `${SITE}/Home`,
      endpoint: "Home",
      followBodyRedirects: true,
    });

    expect(response.url).toBe(`${SITE}/Home`);
    expect(response.body).toBe(body);
    expect(stub.calls).toHaveLength(1);
  });

  it.each([
    ["bare location", (t: string) => `<script>location = "${t}";</script>`],
    ["window.location", (t: string) => `<script>window.location = "${t}";</script>`],
    ["document.location", (t: string) => `<script>document.location = "${t}";</script>`],
    ["self.location", (t: string) => `<script>self.location = "${t}";</script>`],
    ["window.location.href", (t: string) => `<script>window.location.href = "${t}";</script>`],
    ["location.replace(", (t: string) => `<script>location.replace("${t}");</script>`],
    ["location.assign(", (t: string) => `<script>location.assign("${t}");</script>`],
  ])("follows a same-origin %s redirect", async (_label, page) => {
    const stub = stubPortal((call) =>
      html(call.url.endsWith("/Home") ? page(`${SITE}/Landing`) : "<p>ok</p>"),
    );

    const response = await portalFetch(deps(stub), {
      url: `${SITE}/Home`,
      endpoint: "Home",
      followBodyRedirects: true,
    });

    expect(response.url).toBe(`${SITE}/Landing`);
  });

  it.each([
    ["top.location", (t: string) => `<script>top.location = "${t}";</script>`],
    ["parent.location", (t: string) => `<script>parent.location = "${t}";</script>`],
    ["window.top.location", (t: string) => `<script>window.top.location = "${t}";</script>`],
    ["window.parent.location", (t: string) => `<script>window.parent.location = "${t}";</script>`],
    ["top.location.replace(", (t: string) => `<script>top.location.replace("${t}");</script>`],
  ])(
    "never follows a %s assignment -- it only fires when the page is framed",
    async (_label, page) => {
      // This is the shape of a classic login page's clickjacking guard:
      // `if (self === top) { ... } else { top.location = "..."; }`. String
      // scanning cannot know the `else` branch never ran on an un-framed load,
      // so the one safe rule is to never read any of these as a redirect.
      const body = page(`${SITE}/elsewhere`);
      const stub = stubPortal(() => html(body));

      const response = await portalFetch(deps(stub), {
        url: `${SITE}/Home`,
        endpoint: "Home",
        followBodyRedirects: true,
      });

      expect(response.url).toBe(`${SITE}/Home`);
      expect(response.body).toBe(body);
      expect(stub.calls).toHaveLength(1);
    },
  );
});

describe("portalFetch: caller headers on a hop that changed origin", () => {
  it("sends them on the first hop and drops them once the origin changes", async () => {
    const stub = stubPortal((call) =>
      call.url.startsWith(SITE) ? redirect(`${SIBLING}/Home`) : html("<p>home</p>"),
    );

    await portalFetch(deps(stub), {
      url: `${SITE}/Home`,
      endpoint: "Home",
      // Today an antiforgery token; an `Authorization` header the day one exists.
      headers: { "x-antiforgery": "token-value" },
    });

    expect(stub.calls[0]?.headers["x-antiforgery"]).toBe("token-value");
    expect(stub.calls[1]?.headers["x-antiforgery"]).toBeUndefined();
    // The browser-shaped headers still go, so the hop still looks like a browser.
    expect(stub.calls[1]?.headers.accept).toBeDefined();
  });
});

describe("portalFetch: calls fetchImpl unbound", () => {
  it("never invokes it as a property access on deps", async () => {
    // Stands in for workerd's native `fetch`, which throws "Illegal invocation"
    // for any `this` other than itself or `undefined`. A property-access call
    // -- `deps.fetchImpl(...)` -- sets `this` to `deps`, which this would catch;
    // a real portal account's sign-in broke exactly this way in production,
    // because the default `fetchImpl` (`resolveDeps`/`portalDeps`) is the raw
    // global reference and `portalFetch` used to call it as `deps.fetchImpl(...)`.
    function strictFetch(this: unknown): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(new Response("ok"));
    }

    const response = await portalFetch(
      { fetchImpl: strictFetch, logger: noopLogger, jar: undefined },
      { url: `${SITE}/Home`, endpoint: "Home" },
    );

    expect(response.status).toBe(200);
  });
});

describe("portalFetch: an upstream 5xx", () => {
  it("logs portal.upstream_error and still reports portal_unreachable", async () => {
    const warn = vi.fn();
    const logger = { ...noopLogger, warn };
    const stub = stubPortal(() => new Response("boom", { status: 502 }));

    const error = await errorOf(
      portalFetch(
        { fetchImpl: stub.fetchImpl, logger, jar: undefined },
        { url: `${SITE}/Home`, endpoint: "Home" },
      ),
    );

    expect(error.code).toBe("portal_unreachable");
    expect(warn).toHaveBeenCalledWith("portal.upstream_error", {
      endpoint: "Home",
      status: 502,
      hops: 0,
    });
  });
});

/** What `fetch` takes as its first argument. */
type FetchInput = Parameters<typeof fetch>[0];

/** A fetch that never answers until its signal aborts it, as a hung portal would. */
function hangingFetch(_input: FetchInput, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("aborted", "AbortError"));
    });
  });
}

/** A fetch whose headers arrive and whose body then stalls until aborted. */
function stalledFetch(_input: FetchInput, init?: RequestInit): Promise<Response> {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{"));
      init?.signal?.addEventListener("abort", () => {
        controller.error(new DOMException("aborted", "AbortError"));
      });
    },
  });
  return Promise.resolve(new Response(body, { headers: { "content-type": "application/json" } }));
}

describe("portalFetch: a request deadline", () => {
  it("gives up on a portal that never answers, as portal_unreachable", async () => {
    const error = await errorOf(
      portalFetch(
        { fetchImpl: hangingFetch, logger: noopLogger, jar: undefined },
        { url: `${SITE}/api/x`, endpoint: "Hung", timeoutMs: 5 },
      ),
    );
    expect(error.code).toBe("portal_unreachable");
  });

  it("gives up on an answer whose body stalls after its headers", async () => {
    const error = await errorOf(
      portalFetch(
        { fetchImpl: stalledFetch, logger: noopLogger, jar: undefined },
        { url: `${SITE}/api/x`, endpoint: "Stalled", timeoutMs: 5 },
      ),
    );
    expect(error.code).toBe("portal_unreachable");
  });

  it("is not applied to a request that names none", async () => {
    let signalled = false;
    const seen = (_input: FetchInput, init?: RequestInit): Promise<Response> => {
      signalled = init?.signal !== undefined;
      return Promise.resolve(new Response("ok"));
    };
    await portalFetch(
      { fetchImpl: seen, logger: noopLogger, jar: undefined },
      { url: `${SITE}/Home`, endpoint: "Home" },
    );
    expect(signalled).toBe(false);
  });
});
