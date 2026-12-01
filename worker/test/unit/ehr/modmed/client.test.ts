// The ModMed client against a synthetic portal and identity provider.

import { describe, expect, it } from "vitest";

import { createModMedClient } from "../../../../src/ehr/modmed/client.ts";
import { createModMedAdapter } from "../../../../src/ehr/modmed/index.ts";
import { TOKEN_EXTRAS } from "../../../../src/ehr/modmed/wire.ts";
import { CookieJar, createPortalAdapter } from "../../../../src/ehr/mychart/index.ts";
import { noopLogger } from "../../../../src/lib/log.ts";

import {
  BAD_PASSWORD_PAGE,
  CLIENT_ID,
  CODE_PAGE,
  ENDPOINT,
  IDENTITY_PAGE,
  LOCKED_PAGE,
  OIDC,
  PORTAL,
  REDIRECT_URI,
  SSO,
  USERNAME_PAGE,
  appointmentRow,
  authData,
  found,
  html,
  inboxRow,
  json,
  pastRow,
  router,
  sentRow,
  tokenResponse,
} from "./fixtures.ts";

import type { AppError } from "../../../../src/lib/errors.ts";

const T0 = 1_790_000_000;
const now = (): number => T0;
/** 2026-09-22T12:00:00Z, for the `from` tests. */
const noon = (): number => 1_790_078_400;
const CREDENTIALS = { username: "owner-login", password: "owner-password" };
const AUTH_DATA_URL = `${PORTAL}/ema/ws/v3/auth/data/patient`;
const UPCOMING_URL = `${PORTAL}/ema/ws/v3/patientPortal/appointments/upcoming`;
const PAST_URL = `${PORTAL}/ema/ws/v3/patientPortal/appointments/past`;
const ACTION = `${SSO}/realms/ExampleRealm/login-actions/authenticate`;

interface Options {
  /** What the credential POST answers. Default: the hand-back with a code. */
  afterCredentials?: (state: string) => Response;
  /** Skip the login page: a live SSO cookie hands the code straight back. */
  ssoAlive?: boolean;
  authDataBody?: unknown;
  tokenStatus?: number;
  tokenBody?: Record<string, unknown>;
}

/** A complete synthetic sign-in: authorize, identity page, username page, hand-back, token. */
function signInRoutes(options: Options = {}) {
  let state = "";
  const handBack = () =>
    found(`${REDIRECT_URI}#state=${state}&session_state=x&code=synthetic-code`);
  return [
    {
      method: "GET",
      match: AUTH_DATA_URL,
      respond: () => json(options.authDataBody ?? authData()),
    },
    {
      method: "GET",
      match: `${OIDC}/auth`,
      respond: ({ url }: { url: URL }) => {
        state = url.searchParams.get("state") ?? "";
        return options.ssoAlive === true
          ? handBack()
          : html(IDENTITY_PAGE, {
              "set-cookie": "AUTH_SESSION_ID=synthetic; Path=/auth/realms/ExampleRealm/; Secure",
            });
      },
    },
    {
      method: "POST",
      match: ACTION,
      respond: ({ url }: { url: URL }) => {
        return url.searchParams.get("session_code") === "s1"
          ? html(USERNAME_PAGE)
          : (options.afterCredentials?.(state) ?? handBack());
      },
    },
    {
      method: "POST",
      match: `${OIDC}/token`,
      respond: () => json(options.tokenBody ?? tokenResponse(), {}, options.tokenStatus ?? 200),
    },
  ];
}

function client(fetchImpl: typeof fetch, clock = now, jar = new CookieJar({ now: clock })) {
  return createModMedClient({ endpoint: ENDPOINT, jar, fetchImpl, logger: noopLogger, now: clock });
}

function formOf(init: RequestInit): URLSearchParams {
  return new URLSearchParams(typeof init.body === "string" ? init.body : "");
}

describe("discovery through the routing adapter", () => {
  it("recognises a ModMed practice from its patient sign-in document", async () => {
    const stub = router([{ method: "GET", match: AUTH_DATA_URL, respond: () => json(authData()) }]);
    const endpoint = await createPortalAdapter().discover(
      { baseUrl: PORTAL },
      { fetchImpl: stub.fetchImpl, logger: noopLogger, now: () => T0 },
    );
    expect(endpoint).toEqual(ENDPOINT);
  });

  it("falls back to MyChart discovery when the document is not there", async () => {
    const stub = router([
      { method: "GET", match: AUTH_DATA_URL, respond: () => new Response("nope", { status: 404 }) },
    ]);
    await expect(
      createPortalAdapter().discover(
        { baseUrl: PORTAL },
        { fetchImpl: stub.fetchImpl, logger: noopLogger, now: () => T0 },
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^portal_/u) as string });
    // MyChart's probes ran after ModMed's answered "not here".
    expect(stub.calls.length).toBeGreaterThan(1);
    expect(
      stub.calls.slice(1).some((call) => call.url.pathname !== "/ema/ws/v3/auth/data/patient"),
    ).toBe(true);
  });

  it("refuses a deployment whose identity provider is not https", async () => {
    const body = authData();
    (body as { keycloakConfig: { authServerUrl: string } }).keycloakConfig.authServerUrl =
      SSO.replace("https://", "http://");
    const stub = router([{ method: "GET", match: AUTH_DATA_URL, respond: () => json(body) }]);
    const modmedOnly = createModMedAdapter();
    await expect(
      modmedOnly.discover(
        { baseUrl: PORTAL },
        { fetchImpl: stub.fetchImpl, logger: noopLogger, now: () => T0 },
      ),
    ).rejects.toMatchObject({ code: "portal_parse_failed" });
  });
});

describe("login", () => {
  it("switches to the username form, signs in and keeps the token pair", async () => {
    const stub = router(signInRoutes());
    const portal = client(stub.fetchImpl);

    await expect(portal.login(CREDENTIALS)).resolves.toBe("signed_in");

    const authorize = stub.calls.find((call) => call.url.pathname.endsWith("/auth"));
    expect(authorize?.url.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(authorize?.url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize?.url.searchParams.get("client_id")).toBe(CLIENT_ID);

    const posts = stub.calls.filter(
      (call) => call.method === "POST" && call.url.pathname.includes("login-actions"),
    );
    expect(formOf(posts[0]!.init).get("submitAction")).toBe("loginWithUsername");
    expect(formOf(posts[0]!.init).has("password")).toBe(false);
    const credentialPost = formOf(posts[1]!.init);
    expect(credentialPost.get("username")).toBe("owner-login");
    expect(credentialPost.get("password")).toBe("owner-password");
    expect(credentialPost.get("firm")).toBe("example-practice.example.test");
    // The password went to the identity provider and nowhere else.
    expect(
      stub.calls.filter((call) => formOf(call.init).has("password")).map((call) => call.url.origin),
    ).toStrictEqual([new URL(SSO).origin]);

    const token = stub.calls.find((call) => call.url.pathname.endsWith("/token"));
    const tokenForm = formOf(token!.init);
    expect(tokenForm.get("grant_type")).toBe("authorization_code");
    expect(tokenForm.get("code")).toBe("synthetic-code");
    expect(tokenForm.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(tokenForm.get("code_verifier")?.length).toBeGreaterThan(40);

    expect(portal.jar.getExtra(TOKEN_EXTRAS.accessToken)).toBe("synthetic-access-1");
    expect(portal.jar.getExtra(TOKEN_EXTRAS.accessExpiresAt)).toBe(String(T0 + 900));
    expect(portal.jar.getExtra(TOKEN_EXTRAS.refreshExpiresAt)).toBe(String(T0 + 7200));
    // Keycloak's own cookie is kept for the next sign-in.
    expect(portal.jar.serialise()).toContain("AUTH_SESSION_ID");
  });

  it("takes the code straight back when the identity provider's session is still alive", async () => {
    const stub = router(signInRoutes({ ssoAlive: true }));
    await expect(client(stub.fetchImpl).login(CREDENTIALS)).resolves.toBe("signed_in");
    expect(stub.calls.some((call) => formOf(call.init).has("password"))).toBe(false);
  });

  it.each([
    ["a one-time-code challenge", CODE_PAGE, "portal_code_challenge"],
    ["a rejected password", BAD_PASSWORD_PAGE, "portal_login_failed"],
    ["a locked account", LOCKED_PAGE, "portal_locked"],
    ["a page it cannot read", "<html><body>Something else</body></html>", "portal_parse_failed"],
  ])("classifies %s", async (_label, page, code) => {
    const stub = router(signInRoutes({ afterCredentials: () => html(page) }));
    await expect(client(stub.fetchImpl).login(CREDENTIALS)).rejects.toMatchObject({ code });
  });

  it("refuses to send the password when the practice now names another identity provider", async () => {
    const moved = authData();
    (moved as { keycloakConfig: { authServerUrl: string } }).keycloakConfig.authServerUrl =
      "https://elsewhere.example.test/auth";
    const stub = router(signInRoutes({ authDataBody: moved }));
    await expect(client(stub.fetchImpl).login(CREDENTIALS)).rejects.toMatchObject({
      code: "portal_origin_unconfirmed",
    });
    expect(stub.calls.some((call) => formOf(call.init).has("password"))).toBe(false);
  });

  it("refuses a hand-back whose state does not match", async () => {
    const stub = router(
      signInRoutes({
        afterCredentials: () => found(`${REDIRECT_URI}#state=forged&code=synthetic-code`),
      }),
    );
    await expect(client(stub.fetchImpl).login(CREDENTIALS)).rejects.toMatchObject({
      code: "portal_parse_failed",
    });
  });

  it("refuses a hand-back to anywhere but the portal's own app", async () => {
    const stub = router(
      signInRoutes({
        afterCredentials: (state) => found(`https://evil.example.test/#state=${state}&code=c`),
      }),
    );
    await expect(client(stub.fetchImpl).login(CREDENTIALS)).rejects.toMatchObject({
      code: "portal_redirected_offsite",
    });
  });

  it("never answers a code itself", async () => {
    const stub = router([]);
    await expect(
      client(stub.fetchImpl).secondaryValidation.sendCode("email"),
    ).rejects.toMatchObject({
      code: "portal_code_challenge",
    } satisfies Partial<AppError>);
  });
});

/** A jar already holding a live token pair. */
function signedInJar(accessLeft = 600, refreshLeft = 3600): CookieJar {
  const jar = new CookieJar({ now });
  jar.setExtra(TOKEN_EXTRAS.accessToken, "synthetic-access-0");
  jar.setExtra(TOKEN_EXTRAS.accessExpiresAt, String(T0 + accessLeft));
  jar.setExtra(TOKEN_EXTRAS.refreshToken, "synthetic-refresh-0");
  jar.setExtra(TOKEN_EXTRAS.refreshExpiresAt, String(T0 + refreshLeft));
  return jar;
}

describe("reading appointments", () => {
  it("reads every page, with the bearer token, until the reported count", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => appointmentRow({ id: 1000 + index }));
    const stub = router([
      {
        method: "GET",
        match: UPCOMING_URL,
        respond: ({ url }) => {
          const page = Number(url.searchParams.get("paging.pageNumber"));
          const size = Number(url.searchParams.get("paging.pageSize"));
          const slice = rows.slice((page - 1) * size, page * size);
          return json(slice, { count: "60", pagenumber: String(page), pagesize: String(size) });
        },
      },
    ]);
    const visits = await client(stub.fetchImpl, now, signedInJar()).loadUpcoming("Europe/Lisbon");

    expect(visits).toHaveLength(60);
    expect(stub.calls).toHaveLength(2);
    for (const call of stub.calls) {
      expect(new Headers(call.init.headers).get("authorization")).toBe("Bearer synthetic-access-0");
      expect(call.url.searchParams.get("selector")).toContain("physician(fullNameComplete)");
      expect(call.url.searchParams.get("from")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/u);
    }
  });

  it("stops on an empty page even when the count header lies", async () => {
    const stub = router([
      {
        method: "GET",
        match: UPCOMING_URL,
        respond: ({ url }) =>
          json(
            url.searchParams.get("paging.pageNumber") === "1"
              ? Array.from({ length: 50 }, (_, i) => appointmentRow({ id: i }))
              : [],
            {
              count: "500",
            },
          ),
      },
    ]);
    const visits = await client(stub.fetchImpl, now, signedInJar()).loadUpcoming("Europe/Lisbon");
    expect(visits).toHaveLength(50);
    expect(stub.calls).toHaveLength(2);
  });

  it("reads the past list as completed visits, without its clinical text", async () => {
    const stub = router([
      { method: "GET", match: PAST_URL, respond: () => json([pastRow()], { count: "1" }) },
    ]);
    const [visit] = await client(stub.fetchImpl, now, signedInJar()).loadPast("Europe/Lisbon");
    expect(visit).toMatchObject({
      csn: "visit:70001",
      status: "completed",
      practitioner: "Pat Example, MD",
    });
    expect(JSON.stringify(visit)).not.toContain("clinical");
  });

  it("refreshes an access token that is about to lapse, and keeps the rotated pair", async () => {
    const stub = router([
      {
        method: "POST",
        match: `${OIDC}/token`,
        respond: () =>
          json(
            tokenResponse({
              access_token: "synthetic-access-2",
              refresh_token: "synthetic-refresh-2",
            }),
          ),
      },
      { method: "GET", match: UPCOMING_URL, respond: () => json([], { count: "0" }) },
    ]);
    const portal = client(stub.fetchImpl, now, signedInJar(30));
    await portal.loadUpcoming("Europe/Lisbon");

    const refresh = stub.calls.find((call) => call.method === "POST");
    expect(formOf(refresh!.init).get("grant_type")).toBe("refresh_token");
    expect(formOf(refresh!.init).get("refresh_token")).toBe("synthetic-refresh-0");
    expect(portal.jar.getExtra(TOKEN_EXTRAS.refreshToken)).toBe("synthetic-refresh-2");
    const get = stub.calls.find((call) => call.method === "GET");
    expect(new Headers(get!.init.headers).get("authorization")).toBe("Bearer synthetic-access-2");
  });

  it("reports a refused refresh as an expired session, and a dead session as not alive", async () => {
    const stub = router([
      {
        method: "POST",
        match: `${OIDC}/token`,
        respond: () => json({ error: "invalid_grant" }, {}, 400),
      },
    ]);
    await expect(
      client(stub.fetchImpl, now, signedInJar(0)).loadUpcoming("Europe/Lisbon"),
    ).rejects.toMatchObject({ code: "portal_session_expired" });
    await expect(client(stub.fetchImpl, now, signedInJar(0)).isSessionAlive()).resolves.toBe(false);
  });

  it("treats a lapsed refresh token as expired without asking the identity provider", async () => {
    const stub = router([]);
    await expect(client(stub.fetchImpl, now, signedInJar(0, -1)).isSessionAlive()).resolves.toBe(
      false,
    );
    expect(stub.calls).toHaveLength(0);
  });

  it("retries a 500 once on a refreshed token, which is how the API answers a bad one", async () => {
    let gets = 0;
    const stub = router([
      {
        method: "POST",
        match: `${OIDC}/token`,
        respond: () => json(tokenResponse({ access_token: "synthetic-access-3" })),
      },
      {
        method: "GET",
        match: UPCOMING_URL,
        respond: () => {
          gets += 1;
          return gets === 1
            ? json({ statusCode: 500 }, {}, 500)
            : json([appointmentRow()], { count: "1" });
        },
      },
    ]);
    const visits = await client(stub.fetchImpl, now, signedInJar()).loadUpcoming("Europe/Lisbon");
    expect(visits).toHaveLength(1);
    expect(gets).toBe(2);
  });

  it("calls a session alive only when an authenticated list call works", async () => {
    const stub = router([
      { method: "GET", match: UPCOMING_URL, respond: () => json([], { count: "0" }) },
    ]);
    await expect(client(stub.fetchImpl, now, signedInJar()).isSessionAlive()).resolves.toBe(true);
    expect(stub.calls[0]?.url.searchParams.get("paging.pageSize")).toBe("1");
    // The list answers a 500 without `from`, so the probe always sends one.
    expect(stub.calls[0]?.url.searchParams.get("from")).toMatch(/T00:00:00\.000Z$/u);
  });

  it("retries a 403 on a refreshed token, and keeps the code when the retry is refused too", async () => {
    let gets = 0;
    const stub = router([
      { method: "POST", match: `${OIDC}/token`, respond: () => json(tokenResponse()) },
      {
        method: "GET",
        match: UPCOMING_URL,
        respond: () => {
          gets += 1;
          return new Response("<html>denied</html>", { status: 403 });
        },
      },
    ]);
    await expect(client(stub.fetchImpl, now, signedInJar()).isSessionAlive()).rejects.toMatchObject(
      { code: "portal_bot_blocked" },
    );
    expect(gets).toBe(2);
    expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("reads a 403 whose refresh is refused as a dead session", async () => {
    const stub = router([
      {
        method: "POST",
        match: `${OIDC}/token`,
        respond: () => json({ error: "invalid_grant" }, {}, 400),
      },
      {
        method: "GET",
        match: UPCOMING_URL,
        respond: () => new Response("<html>denied</html>", { status: 403 }),
      },
    ]);
    await expect(client(stub.fetchImpl, now, signedInJar()).isSessionAlive()).resolves.toBe(false);
  });
});

describe("reading secure messages", () => {
  const INBOX_URL = `${PORTAL}/ema/ws/v3/intramail/inbox`;
  const SENT_URL = `${PORTAL}/ema/ws/v3/intramail/sent`;

  it("reads both folders to the end, joins replies, and never writes", async () => {
    const inbox = Array.from({ length: 51 }, (_, index) =>
      inboxRow({
        id: 7000 + index,
        subject: index === 3 ? "RE: Notice 3" : `Notice ${String(index)}`,
      }),
    );
    const stub = router([
      {
        method: "GET",
        match: INBOX_URL,
        respond: ({ url }) => {
          const page = Number(url.searchParams.get("paging.pageNumber"));
          const size = Number(url.searchParams.get("paging.pageSize"));
          return json(inbox.slice((page - 1) * size, page * size), { count: "51" });
        },
      },
      {
        method: "GET",
        match: SENT_URL,
        respond: () => json([sentRow({ subject: "Notice 3" })], { count: "1" }),
      },
    ]);
    const result = await client(stub.fetchImpl, now, signedInJar()).loadMessages();

    expect(result.complete).toBe(true);
    expect(result.gaps).toStrictEqual([]);
    expect(result.pages).toBe(3);
    // 51 inbox messages, one of which the sent message started: 51 conversations.
    expect(result.threads).toHaveLength(51);
    expect(result.threads.flatMap((thread) => thread.messages)).toHaveLength(52);
    expect(stub.calls.every((call) => call.method === "GET")).toBe(true);
    expect(stub.calls.some((call) => call.url.pathname.includes("/flags"))).toBe(false);
    const selector = stub.calls[0]?.url.searchParams.get("selector") ?? "";
    expect(selector).toContain("messageBody");
    expect(selector).toContain("fileAttachments");
  });

  it("downloads an attachment by its id, with the bearer token", async () => {
    const stub = router([
      {
        method: "GET",
        match: `${PORTAL}/ema/ws/v3/documents/FILE_ATTACHMENT/801/inline`,
        respond: () =>
          new Response(new Uint8Array([37, 80, 68, 70]), {
            status: 200,
            headers: { "content-type": "application/pdf;charset=UTF-8" },
          }),
      },
    ]);
    const file = await client(stub.fetchImpl, now, signedInJar()).loadMessageAttachment({
      dcsId: "801",
      fileExtension: "PDF",
      organizationId: "",
    });
    expect(file.contentType).toBe("application/pdf");
    expect([...file.bytes]).toStrictEqual([37, 80, 68, 70]);
    expect(new Headers(stub.calls[0]?.init.headers).get("authorization")).toBe(
      "Bearer synthetic-access-0",
    );
  });
});

describe("review fixes", () => {
  it("refuses to post the password to a form that points off the identity provider", async () => {
    const offsite = USERNAME_PAGE.replace(
      /action="[^"]+"/u,
      'action="https://collector.example.test/login"',
    );
    const routes = signInRoutes();
    // The second login-actions answer (after "Login with Username") is the
    // tampered form; the routes' own handler answers the first.
    const tampered = routes.map((route) =>
      route.match === ACTION ? { ...route, respond: () => html(offsite) } : route,
    );
    const stub = router([
      ...tampered.filter((route) => route.match !== ACTION),
      {
        method: "POST",
        match: ACTION,
        respond: () => html(offsite),
      },
    ]);
    await expect(client(stub.fetchImpl).login(CREDENTIALS)).rejects.toMatchObject({
      code: "portal_redirected_offsite",
    });
    expect(stub.calls.some((call) => formOf(call.init).has("password"))).toBe(false);
    expect(stub.calls.some((call) => call.url.origin === "https://collector.example.test")).toBe(
      false,
    );
  });

  it("keeps reading when the server pages smaller than asked, until the count", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => appointmentRow({ id: 2000 + index }));
    const stub = router([
      {
        method: "GET",
        match: UPCOMING_URL,
        respond: ({ url }) => {
          // Asked for 50, the server caps every page at 20 and says so.
          const page = Number(url.searchParams.get("paging.pageNumber"));
          return json(rows.slice((page - 1) * 20, page * 20), {
            count: "60",
            pagesize: "20",
            pagenumber: String(page),
          });
        },
      },
    ]);
    const visits = await client(stub.fetchImpl, now, signedInJar()).loadUpcoming("UTC");
    expect(visits).toHaveLength(60);
    expect(stub.calls).toHaveLength(3);
  });

  it("uses the echoed page size as the short-page signal when there is no count", async () => {
    const rows = Array.from({ length: 30 }, (_, index) => appointmentRow({ id: 3000 + index }));
    const stub = router([
      {
        method: "GET",
        match: UPCOMING_URL,
        respond: ({ url }) => {
          const page = Number(url.searchParams.get("paging.pageNumber"));
          return json(rows.slice((page - 1) * 20, page * 20), { pagesize: "20" });
        },
      },
    ]);
    const visits = await client(stub.fetchImpl, now, signedInJar()).loadUpcoming("UTC");
    expect(visits).toHaveLength(30);
    expect(stub.calls).toHaveLength(2);
  });

  it("reports messages incomplete when a list ends short of its own count", async () => {
    const stub = router([
      {
        method: "GET",
        match: `${PORTAL}/ema/ws/v3/intramail/inbox`,
        respond: ({ url }) =>
          json(url.searchParams.get("paging.pageNumber") === "1" ? [inboxRow()] : [], {
            count: "5",
          }),
      },
      {
        method: "GET",
        match: `${PORTAL}/ema/ws/v3/intramail/sent`,
        respond: () => json([], { count: "0" }),
      },
    ]);
    const result = await client(stub.fetchImpl, now, signedInJar()).loadMessages();
    expect(result.complete).toBe(false);
    expect(result.threads).toHaveLength(1);
    // Why: the inbox list ended short; the sent list was fine.
    expect(result.gaps).toStrictEqual([{ folder: "inbox", reason: "list_short", count: 1 }]);
  });

  it("keeps the token pair when a refresh fails for any reason but a refused grant", async () => {
    const stub = router([
      {
        method: "POST",
        match: `${OIDC}/token`,
        respond: () => new Response("down", { status: 503 }),
      },
    ]);
    const jar = signedInJar(0);
    await expect(client(stub.fetchImpl, now, jar).loadUpcoming("UTC")).rejects.toMatchObject({
      code: "portal_unreachable",
    });
    expect(jar.getExtra(TOKEN_EXTRAS.refreshToken)).toBe("synthetic-refresh-0");
  });

  it.each([
    // East of UTC: the true instant of local midnight is earlier than the app's form.
    ["Asia/Tokyo", "2026-09-21T15:00:00.000Z"],
    // West of UTC: the app's local-date form is the earlier one.
    ["America/Denver", "2026-09-22T00:00:00.000Z"],
    ["UTC", "2026-09-22T00:00:00.000Z"],
  ])("never sends a from later than local midnight in %s", async (zone, from) => {
    const stub = router([
      { method: "GET", match: UPCOMING_URL, respond: () => json([], { count: "0" }) },
    ]);
    const jar = new CookieJar({ now: noon });
    jar.setExtra(TOKEN_EXTRAS.accessToken, "synthetic-access-0");
    jar.setExtra(TOKEN_EXTRAS.accessExpiresAt, String(noon() + 600));
    await client(stub.fetchImpl, noon, jar).loadUpcoming(zone);
    expect(stub.calls[0]?.url.searchParams.get("from")).toBe(from);
  });

  it("stops discovery at a bot wall instead of probing on with MyChart's candidates", async () => {
    const stub = router([
      { method: "GET", match: AUTH_DATA_URL, respond: () => new Response("", { status: 403 }) },
    ]);
    await expect(
      createPortalAdapter().discover(
        { baseUrl: PORTAL },
        { fetchImpl: stub.fetchImpl, logger: noopLogger, now: () => T0 },
      ),
    ).rejects.toMatchObject({ code: "portal_bot_blocked" });
    expect(stub.calls).toHaveLength(1);
  });
});
