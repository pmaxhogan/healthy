// The client's whole job is to tell four indistinguishable HTTP 200s apart --
// signed in, needs a code, wrong password, session died -- so most of these tests
// are about *where the redirect chain stopped* rather than about a status code.
//
// Two of them are about request shape rather than behaviour, and they are the
// ones most likely to be broken by an innocent refactor: `LoadUpcoming` must
// carry no body and no `Content-Type` (a WAF in front of these endpoints rejects
// the `text/plain` a runtime adds to an empty string body), and a cookie picked
// up on an intermediate 302 must be sent on the next hop.

import { describe, expect, it } from "vitest";

import { createMyChartClient, downloadTarget } from "../../../../src/ehr/mychart/client.ts";
import { CookieJar } from "../../../../src/ehr/mychart/cookie-jar.ts";
import { DEVICE_ID_EXTRA_KEY } from "../../../../src/ehr/mychart/wire.ts";
import { makeLogger, noopLogger } from "../../../../src/lib/log.ts";

import {
  CHALLENGE_PAGE,
  CLINIC_ZONE,
  codeEntryPage,
  HOME_PAGE,
  HOST,
  html,
  json,
  HOME_PAGE_WITH_INNOCENT_MARKERS,
  LOGIN_LOCKED_PAGE,
  LOGIN_PAGE_CAPTCHA_REQUIRED,
  LOGIN_PAGE_ENCODED_TOKEN,
  LOGIN_PAGE_WITH_INNOCENT_MARKERS,
  LOGIN_REJECTED_PAGE,
  LOGIN_REJECTED_WITH_INNOCENT_MARKERS,
  loginPageEnvelope,
  loginPageNew,
  loginPageOld,
  loginPageWithLoginField,
  loginPageWithUnrelatedForm,
  METHOD_CHOICE_PAGE,
  MOUNT,
  OPENID_STUB_PAGE,
  pastPayload,
  redirect,
  routed,
  stubPortal,
  TOKEN,
  TOKEN_2,
  twoFactorPage,
  upcomingPayload,
  visitsListPage,
} from "./fixtures.ts";
import {
  EXTERNAL_ORG,
  LOCAL_ORG,
  NURSE_KEY,
  answerMessageCenter,
  message,
  messageCenter,
} from "./message-fixtures.ts";

import type { PortalClient } from "../../../../src/ehr/mychart/client.ts";
import type { PortalEndpoint } from "../../../../src/ehr/mychart/discovery.ts";
import type { AppError } from "../../../../src/lib/errors.ts";
import type { PortalCall, PortalFetchStub } from "./fixtures.ts";

const T0 = 1_767_225_600;
const CREDENTIALS = { username: "owner-login", password: "owner-password" };
const OWNER_ZONE = "UTC";

const ENDPOINT: PortalEndpoint = {
  baseUrl: HOST,
  mountPath: MOUNT,
  usernameField: "LoginIdentifier",
  antiforgeryFieldName: "__RequestVerificationToken",
};

function client(stub: PortalFetchStub, jar = new CookieJar({ now: () => T0 })): PortalClient {
  return createMyChartClient({
    endpoint: ENDPOINT,
    jar,
    fetchImpl: stub.fetchImpl,
    logger: noopLogger,
    now: () => T0,
    // Pinned so a URL a test asserts on is deterministic.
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

function bodyOf(call: PortalCall | undefined): URLSearchParams {
  return new URLSearchParams(call?.body ?? "");
}

/** A form's field names, sorted, so an exact-shape assertion does not depend on order. */
function sortedKeys(form: URLSearchParams): string[] {
  const keys: string[] = [];
  for (const key of form.keys()) keys.push(key);
  return keys.toSorted((a, b) => a.localeCompare(b));
}

function find(stub: PortalFetchStub, method: string, suffix: string): PortalCall | undefined {
  return stub.calls.find(
    (call) => call.method === method && new URL(call.url).pathname.endsWith(suffix),
  );
}

/** A portal that signs in straight through, then serves the visits list. */
function signedInPortal(payload: unknown = upcomingPayload()): PortalFetchStub {
  return routed({
    "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    "POST /MyChart/Authentication/Login/DoLogin": () => redirect(`${HOST}/MyChart/Home/Index`),
    "GET /MyChart/Home/Index": () => html(HOME_PAGE),
    "GET /MyChart/Home": () => html(HOME_PAGE),
    "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
    "POST /MyChart/Visits/VisitsList/LoadUpcoming": () => json(payload),
  });
}

/** A portal serving the two-form envelope page and signing straight through. */
function envelopePortal(): PortalFetchStub {
  return routed({
    "GET /MyChart/Authentication/Login": () => html(loginPageEnvelope()),
    "POST /MyChart/Authentication/Login/DoLogin": () => redirect(`${HOST}/MyChart/Home/Index`),
    "GET /MyChart/Home/Index": () => html(HOME_PAGE),
  });
}

describe("login", () => {
  it("takes the token off the login page and posts it with the credentials", async () => {
    const stub = signedInPortal();

    await expect(client(stub).login(CREDENTIALS)).resolves.toBe("signed_in");

    const post = find(stub, "POST", "/DoLogin");
    const form = bodyOf(post);
    expect(form.get("__RequestVerificationToken")).toBe(TOKEN);
    expect(form.get("LoginIdentifier")).toBe(CREDENTIALS.username);
    expect(form.get("Password")).toBe(CREDENTIALS.password);
    // A hidden field the page pre-filled is echoed back, as a browser would.
    expect(form.get("Redirect")).toBe("/MyChart/Home");
    expect(post?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });

  it("uses the field name the page actually has, not the one discovery recorded", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageOld()),
      "POST /MyChart/Authentication/Login/DoLogin": () => redirect(`${HOST}/MyChart/Home/Index`),
      "GET /MyChart/Home/Index": () => html(HOME_PAGE),
    });

    await client(stub).login(CREDENTIALS);

    const form = bodyOf(find(stub, "POST", "/DoLogin"));
    expect(form.get("Username")).toBe(CREDENTIALS.username);
    expect(form.get("LoginIdentifier")).toBeNull();
  });

  it("recognises the third username field, Login, and posts it as Login=", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageWithLoginField()),
      "POST /MyChart/Authentication/Login/DoLogin": () => redirect(`${HOST}/MyChart/Home/Index`),
      "GET /MyChart/Home/Index": () => html(HOME_PAGE),
    });

    await client(stub).login(CREDENTIALS);

    const form = bodyOf(find(stub, "POST", "/DoLogin"));
    expect(form.get("Login")).toBe(CREDENTIALS.username);
    expect(form.get("LoginIdentifier")).toBeNull();
    expect(form.get("Username")).toBeNull();
  });

  it("sends jsenabled as a JS-enabled browser would, not the page's own default", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageWithLoginField()),
      "POST /MyChart/Authentication/Login/DoLogin": () => redirect(`${HOST}/MyChart/Home/Index`),
      "GET /MyChart/Home/Index": () => html(HOME_PAGE),
    });

    await client(stub).login(CREDENTIALS);

    // The fixture's own value is "0"; a JS-enabled browser would have flipped it.
    expect(bodyOf(find(stub, "POST", "/DoLogin")).get("jsenabled")).toBe("1");
  });

  it("does not invent a jsenabled field on a page that never rendered one", async () => {
    const stub = signedInPortal();

    await client(stub).login(CREDENTIALS);

    expect(bodyOf(find(stub, "POST", "/DoLogin")).get("jsenabled")).toBeNull();
  });

  it("echoes only the posted form's own inputs, never a field from an unrelated form on the page", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageWithUnrelatedForm()),
      "POST /MyChart/Authentication/Login/DoLogin": () => redirect(`${HOST}/MyChart/Home/Index`),
      "GET /MyChart/Home/Index": () => html(HOME_PAGE),
    });

    await client(stub).login(CREDENTIALS);

    const form = bodyOf(find(stub, "POST", "/DoLogin"));
    // The posted form's own hidden field is still echoed, as a browser would.
    expect(form.get("Redirect")).toBe("/MyChart/Home");
    // The search form's field must never reach DoLogin.
    expect(form.get("q")).toBeNull();
  });

  it("reports portal_captcha_required, not portal_login_failed, when the portal asks for a captcha", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageWithLoginField()),
      "POST /MyChart/Authentication/Login/DoLogin": () => html(LOGIN_PAGE_CAPTCHA_REQUIRED),
    });

    await expect(codeOf(client(stub).login(CREDENTIALS))).resolves.toBe("portal_captcha_required");
  });

  it("decodes an entity-escaped token before echoing it back", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(LOGIN_PAGE_ENCODED_TOKEN),
      "POST /MyChart/Authentication/Login/DoLogin": () => redirect(`${HOST}/MyChart/Home/Index`),
      "GET /MyChart/Home/Index": () => html(HOME_PAGE),
    });

    await client(stub).login(CREDENTIALS);

    expect(bodyOf(find(stub, "POST", "/DoLogin")).get("__RequestVerificationToken")).toBe(
      "aa+bb&cc",
    );
  });

  it("signs in even though the login page carries a frame-busting clickjacking guard", async () => {
    // The classic client's own page fetches (`tokenPage`) must not treat the
    // guard's `top.location` assignment as a redirect either -- the same bug
    // as discovery's, reached from the authenticated client instead.
    const guardedLogin = `<!doctype html><html><head><script>
      if (self === top) {
        // not framed; nothing to do
      } else {
        top.location = "/MyChart/Home/LogOut";
      }
    </script></head><body>
      <form action="/MyChart/Authentication/Login/DoLogin" method="post">
        <input type="hidden" name="__RequestVerificationToken" value="${TOKEN}" />
        <input type="text" name="LoginIdentifier" value="" />
        <input type="password" name="Password" value="" />
      </form>
    </body></html>`;
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(guardedLogin),
      "POST /MyChart/Authentication/Login/DoLogin": () => redirect(`${HOST}/MyChart/Home/Index`),
      "GET /MyChart/Home/Index": () => html(HOME_PAGE),
    });

    await expect(client(stub).login(CREDENTIALS)).resolves.toBe("signed_in");
  });

  it("reports awaiting_code when the portal redirects to the challenge page", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
      "POST /MyChart/Authentication/Login/DoLogin": () =>
        redirect(`${HOST}/MyChart/Authentication/SecondaryValidation`),
      "GET /MyChart/Authentication/SecondaryValidation": () => html(twoFactorPage()),
    });

    await expect(client(stub).login(CREDENTIALS)).resolves.toBe("awaiting_code");
  });

  it("reports awaiting_code when the portal lands on a delivery-method choice page, even off the SecondaryValidation path", async () => {
    // Not every deployment shows the choice under a URL containing
    // "secondaryvalidation", and its markup carries none of the code-entry
    // page's own markers either -- without `MARKERS.deliveryMethodChoice` this
    // would fall through and read as a completed sign-in.
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
      "POST /MyChart/Authentication/Login/DoLogin": () =>
        redirect(`${HOST}/MyChart/Authentication/VerificationMethod`),
      "GET /MyChart/Authentication/VerificationMethod": () => html(METHOD_CHOICE_PAGE),
    });

    await expect(client(stub).login(CREDENTIALS)).resolves.toBe("awaiting_code");
  });

  it("reports portal_login_failed when the login form comes back with an error", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
      "POST /MyChart/Authentication/Login/DoLogin": () => html(LOGIN_REJECTED_PAGE),
    });

    await expect(codeOf(client(stub).login(CREDENTIALS))).resolves.toBe("portal_login_failed");
  });

  it("reports portal_locked rather than a plain failure when the account is locked", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
      "POST /MyChart/Authentication/Login/DoLogin": () => html(LOGIN_LOCKED_PAGE),
    });

    await expect(codeOf(client(stub).login(CREDENTIALS))).resolves.toBe("portal_locked");
  });

  it("calls a wrong password a wrong password, even on a form full of innocent markers", async () => {
    // `disabled` on the submit button and a reCAPTCHA tag in the head are both
    // ordinary. Reading either as "locked" would stop the retry loop for the day
    // over a typo.
    const stub = routed({
      "GET /MyChart/Authentication/Login": () => html(LOGIN_PAGE_WITH_INNOCENT_MARKERS),
      "POST /MyChart/Authentication/Login/DoLogin": () =>
        html(LOGIN_REJECTED_WITH_INNOCENT_MARKERS),
    });

    await expect(codeOf(client(stub).login(CREDENTIALS))).resolves.toBe("portal_login_failed");
  });

  it("reports portal_bot_blocked for a 429, carrying its Retry-After", async () => {
    const stub = stubPortal(
      () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
    );

    // The Retry-After is carried on the error so a whole run can back off,
    // rather than this one call retrying into the same wall.
    await expect(client(stub).login(CREDENTIALS)).rejects.toMatchObject({
      code: "portal_bot_blocked",
      retryAfterMs: 120_000,
    });
  });

  it("reports portal_bot_blocked for a challenge page served as a 200", async () => {
    const stub = stubPortal(() => html(CHALLENGE_PAGE));

    await expect(codeOf(client(stub).login(CREDENTIALS))).resolves.toBe("portal_bot_blocked");
  });

  it("reports portal_parse_failed when the login page carries no token", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () =>
        html(`<form><input name="LoginIdentifier"/><input name="Password"/></form>`),
    });

    await expect(codeOf(client(stub).login(CREDENTIALS))).resolves.toBe("portal_parse_failed");
  });

  it("reports portal_unreachable for a 500 and for a transport failure", async () => {
    const serverError = stubPortal(() => new Response("boom", { status: 500 }));
    const refused = stubPortal(() => {
      throw new TypeError("connection refused");
    });

    await expect(codeOf(client(serverError).login(CREDENTIALS))).resolves.toBe(
      "portal_unreachable",
    );
    await expect(codeOf(client(refused).login(CREDENTIALS))).resolves.toBe("portal_unreachable");
  });

  it("never re-sends the credentials to another origin on a 307", async () => {
    const elsewhere = "https://elsewhere.example-portal.test";
    const stub = stubPortal((call) => {
      const { origin, pathname } = new URL(call.url);
      if (pathname === "/MyChart/Authentication/Login" && origin === HOST) {
        return html(loginPageNew());
      }
      return pathname === "/MyChart/Authentication/Login/DoLogin"
        ? redirect(`${elsewhere}/collect`, [], 307)
        : html(HOME_PAGE);
    });

    await client(stub).login(CREDENTIALS);

    const offsite = stub.calls.filter((call) => new URL(call.url).origin === elsewhere);
    expect(offsite).toHaveLength(1);
    expect(offsite[0]?.method).toBe("GET");
    expect(offsite[0]?.body).toBeUndefined();
  });
});

/** Invented stand-ins for the portal-issued remembered-device ids. */
const ISSUED_DEVICE_ID = "synthetic-remembered-device-0001";
const ROTATED_DEVICE_ID = "synthetic-remembered-device-0002";

/**
The code step as the capture showed it: the challenge page reached with
`ranDeviceCheck=1`, XHRs answering JSON, then `inside.asp` redirecting
through an intermediate hop to a Home page that carries a token.
*/
function validatingPortal(
  overrides: {
    validate?: () => Response;
    reconcile?: () => Response;
    home?: () => Response;
  } = {},
): PortalFetchStub {
  return routed({
    "GET /MyChart/Authentication/SecondaryValidation": () => html(codeEntryPage()),
    "POST /MyChart/Authentication/SecondaryValidation/SendCode": () => json({ Success: true }),
    "POST /MyChart/Authentication/SecondaryValidation/Validate":
      overrides.validate ?? (() => json({ Success: true, RememberDeviceId: ISSUED_DEVICE_ID })),
    "GET /MyChart/inside.asp": () => redirect(`${HOST}/MyChart/InsideAsp/Mode`, ["hop1=a; Path=/"]),
    "GET /MyChart/InsideAsp/Mode": () => redirect(`${HOST}/MyChart/Home`, ["hop2=b; Path=/"]),
    "GET /MyChart/Home": overrides.home ?? (() => html(visitsListPage(TOKEN))),
    "POST /MyChart/Authentication/RememberDevices/ReconcileWebDevice":
      overrides.reconcile ?? (() => json({ deviceId: ISSUED_DEVICE_ID, forceUpdate: false })),
  });
}

describe("login envelope (the classic script's LoginInfo POST)", () => {
  it("posts exactly the token, an empty DeviceId, empty forMobile/postLoginUrl and base64'd LoginInfo -- never jsenabled or the credentials as siblings", async () => {
    const stub = envelopePortal();
    const portal = createMyChartClient({
      endpoint: ENDPOINT,
      jar: new CookieJar({ now: () => T0 }),
      fetchImpl: stub.fetchImpl,
      logger: noopLogger,
      now: () => T0,
      random: () => 0.5,
      // Never consulted by the classic client: the portal issues the id.
      generateDeviceId: () => "never-sent",
    });

    await expect(portal.login(CREDENTIALS)).resolves.toBe("signed_in");

    const form = bodyOf(find(stub, "POST", "/DoLogin"));
    expect(form.get("__RequestVerificationToken")).toBe(TOKEN);
    // A first sign-in sends the field empty, as the captured browser did.
    expect(form.get("DeviceId")).toBe("");
    // The page's own URL carried neither, so both are sent empty.
    expect(form.get("forMobile")).toBe("");
    expect(form.get("postLoginUrl")).toBe("");
    // No sibling credential fields, and no jsenabled: the script never puts
    // either on this form.
    expect(form.get("jsenabled")).toBeNull();
    expect(form.get("LoginIdentifier")).toBeNull();
    expect(form.get("Password")).toBeNull();

    const loginInfo: unknown = JSON.parse(form.get("LoginInfo") ?? "");
    expect(loginInfo).toStrictEqual({
      Type: "StandardLogin",
      Credentials: {
        LoginIdentifier: Buffer.from(CREDENTIALS.username, "utf8").toString("base64"),
        Password: Buffer.from(CREDENTIALS.password, "utf8").toString("base64"),
      },
    });
    // Decode both back, so the assertion above cannot pass by coincidence.
    const credentials = (
      loginInfo as { Credentials: { LoginIdentifier: string; Password: string } }
    ).Credentials;
    expect(Buffer.from(credentials.LoginIdentifier, "base64").toString("utf8")).toBe(
      CREDENTIALS.username,
    );
    expect(Buffer.from(credentials.Password, "base64").toString("utf8")).toBe(CREDENTIALS.password);
  });

  it("echoes forMobile and postLoginUrl off the login page's own query string when it carries them", async () => {
    const stub = stubPortal((call) => {
      const { pathname, search } = new URL(call.url);
      if (pathname === "/MyChart/Authentication/Login" && search === "") {
        return redirect(
          `${HOST}/MyChart/Authentication/Login?forMobile=true&postLoginUrl=%2FMyChart%2FHome`,
        );
      }
      if (pathname === "/MyChart/Authentication/Login") return html(loginPageEnvelope());
      return pathname === "/MyChart/Authentication/Login/DoLogin"
        ? redirect(`${HOST}/MyChart/Home/Index`)
        : html(HOME_PAGE);
    });

    await client(stub).login(CREDENTIALS);

    const form = bodyOf(find(stub, "POST", "/DoLogin"));
    expect(form.get("forMobile")).toBe("true");
    expect(form.get("postLoginUrl")).toBe("/MyChart/Home");
  });

  it("sends the portal-issued device id on a later login, once a Validate has issued one", async () => {
    const jar = new CookieJar({ now: () => T0 });

    const firstStub = envelopePortal();
    await client(firstStub, jar).login(CREDENTIALS);
    expect(bodyOf(find(firstStub, "POST", "/DoLogin")).get("DeviceId")).toBe("");
    expect(jar.getExtra(DEVICE_ID_EXTRA_KEY)).toBeNull();

    await client(validatingPortal(), jar).secondaryValidation.validate("123456");
    expect(jar.getExtra(DEVICE_ID_EXTRA_KEY)).toBe(ISSUED_DEVICE_ID);

    const secondStub = envelopePortal();
    await client(secondStub, jar).login(CREDENTIALS);
    expect(bodyOf(find(secondStub, "POST", "/DoLogin")).get("DeviceId")).toBe(ISSUED_DEVICE_ID);
  });

  it("never sends the id an earlier release minted for itself under the old key", async () => {
    const jar = new CookieJar({ now: () => T0 });
    jar.setExtra("classic.deviceId", "self-minted-uuid");
    const stub = envelopePortal();

    await client(stub, jar).login(CREDENTIALS);

    expect(bodyOf(find(stub, "POST", "/DoLogin")).get("DeviceId")).toBe("");
  });
});

describe("cookies", () => {
  it("keeps a cookie set on an intermediate redirect and sends it on the next hop", async () => {
    const stub = stubPortal((call) => {
      const { pathname } = new URL(call.url);
      if (pathname === "/MyChart/Authentication/Login") return html(loginPageNew());
      if (pathname === "/MyChart/Authentication/Login/DoLogin") {
        return redirect(`${HOST}/MyChart/Home/Index`, [
          "MCSession=session-1; Path=/; Secure; HttpOnly",
          "trust=device-1; Path=/; Max-Age=7776000",
        ]);
      }
      return html(HOME_PAGE);
    });
    const jar = new CookieJar({ now: () => T0 });

    await client(stub, jar).login(CREDENTIALS);

    // The hop after the 302 is where the cookies first become visible; the jar
    // exists precisely because a runtime-followed redirect would have eaten them.
    const home = find(stub, "GET", "/Home/Index");
    expect(home?.headers.cookie).toBe("MCSession=session-1; trust=device-1");
    expect(jar.has(`${HOST}/MyChart/`, "trust")).toBe(true);
  });

  it("exposes the jar so the caller can seal it after a failed sign-in too", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/Login": () =>
        html(loginPageNew(), { headers: { "set-cookie": "MCSession=partial; Path=/" } }),
      "POST /MyChart/Authentication/Login/DoLogin": () => html(LOGIN_REJECTED_PAGE),
    });
    const jar = new CookieJar({ now: () => T0 });
    const portal = client(stub, jar);

    await expect(codeOf(portal.login(CREDENTIALS))).resolves.toBe("portal_login_failed");
    expect(portal.jar).toBe(jar);
    expect(JSON.parse(jar.serialise())).toMatchObject({ v: 1 });
    expect(jar.size).toBe(1);
  });
});

describe("secondaryValidation.sendCode", () => {
  it("posts the captured body as the page's own XHR: token in a header, cache-buster on the URL", async () => {
    const stub = validatingPortal();

    await client(stub).secondaryValidation.sendCode("email");

    // The code-entry page, reached the way the device-check stub sends a browser.
    const page = find(stub, "GET", "/SecondaryValidation");
    expect(new URL(page?.url ?? "").searchParams.get("ranDeviceCheck")).toBe("1");

    const posts = stub.calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(1);
    const post = posts[0];
    expect(new URL(post?.url ?? "").pathname).toBe(
      "/MyChart/Authentication/SecondaryValidation/SendCode",
    );
    expect(new URL(post?.url ?? "").searchParams.get("noCache")).not.toBeNull();
    expect(post?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(post?.headers["x-requested-with"]).toBe("XMLHttpRequest");
    expect(post?.headers.__requestverificationtoken).toBe(TOKEN_2);
    const form = bodyOf(post);
    expect(sortedKeys(form)).toStrictEqual(["deliveryMethodEmail", "resendCode", "workflow"]);
    expect(form.get("deliveryMethodEmail")).toBe("true");
    expect(form.get("resendCode")).toBe("false");
    expect(form.get("workflow")).toBe("1");
  });

  it("reports portal_login_failed when the portal answers Success:false", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/SecondaryValidation": () => html(codeEntryPage()),
      "POST /MyChart/Authentication/SecondaryValidation/SendCode": () => json({ Success: false }),
    });

    await expect(client(stub).secondaryValidation.sendCode("email")).rejects.toMatchObject({
      code: "portal_login_failed",
      details: { endpoint: "SendCode" },
    });
    expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("reports portal_login_failed for a 400", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/SecondaryValidation": () => html(codeEntryPage()),
      "POST /MyChart/Authentication/SecondaryValidation/SendCode": () =>
        new Response("no", { status: 400 }),
    });

    await expect(codeOf(client(stub).secondaryValidation.sendCode("email"))).resolves.toBe(
      "portal_login_failed",
    );
  });

  it("never reads a page served with a 200 as a code having been sent", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/SecondaryValidation": () => html(codeEntryPage()),
      "POST /MyChart/Authentication/SecondaryValidation/SendCode": () => html(METHOD_CHOICE_PAGE),
    });

    await expect(codeOf(client(stub).secondaryValidation.sendCode("email"))).resolves.toBe(
      "portal_login_failed",
    );
  });

  it("still accepts an empty 200 -- the refusal shape was never captured", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/SecondaryValidation": () => html(codeEntryPage()),
      "POST /MyChart/Authentication/SecondaryValidation/SendCode": () => new Response(""),
    });

    await client(stub).secondaryValidation.sendCode("email");

    expect(stub.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });
});

describe("secondaryValidation.validate", () => {
  it("posts the captured body as an XHR, with a fresh token in a header", async () => {
    const stub = validatingPortal();

    await client(stub).secondaryValidation.validate("123456");

    const post = find(stub, "POST", "/Validate");
    expect(new URL(post?.url ?? "").searchParams.get("noCache")).not.toBeNull();
    expect(post?.headers["x-requested-with"]).toBe("XMLHttpRequest");
    expect(post?.headers.__requestverificationtoken).toBe(TOKEN_2);
    const form = bodyOf(post);
    expect(sortedKeys(form)).toStrictEqual([
      "DeviceId",
      "EnrollDeviceTrackingOnRemember",
      "IsPostLogin2FA",
      "isTOTP",
      "RememberMe",
      "TwoFactorCode",
      "Workflow",
    ]);
    expect(form.get("TwoFactorCode")).toBe("123456");
    expect(form.get("RememberMe")).toBe("checked");
    expect(form.get("IsPostLogin2FA")).toBe("false");
    expect(form.get("EnrollDeviceTrackingOnRemember")).toBe("false");
    expect(form.get("Workflow")).toBe("1");
    expect(form.get("isTOTP")).toBe("false");
    // Nothing issued yet, so empty -- as the captured first sign-in sent it.
    expect(form.get("DeviceId")).toBe("");
  });

  it("sends RememberMe empty, never omitted, when the caller says not to trust the device", async () => {
    const stub = validatingPortal();

    await client(stub).secondaryValidation.validate("123456", false);

    expect(bodyOf(find(stub, "POST", "/Validate")).get("RememberMe")).toBe("");
  });

  it("stores the issued device id and sends it on the next Validate", async () => {
    const jar = new CookieJar({ now: () => T0 });

    await client(validatingPortal(), jar).secondaryValidation.validate("123456");
    expect(jar.getExtra(DEVICE_ID_EXTRA_KEY)).toBe(ISSUED_DEVICE_ID);

    const second = validatingPortal();
    await client(second, jar).secondaryValidation.validate("654321");
    expect(bodyOf(find(second, "POST", "/Validate")).get("DeviceId")).toBe(ISSUED_DEVICE_ID);
  });

  it("walks inside.asp's redirect chain to Home, keeping every hop's cookie", async () => {
    const stub = validatingPortal();
    const jar = new CookieJar({ now: () => T0 });

    await client(stub, jar).secondaryValidation.validate("123456");

    const paths = stub.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`);
    expect(paths).toStrictEqual([
      "GET /MyChart/Authentication/SecondaryValidation",
      "POST /MyChart/Authentication/SecondaryValidation/Validate",
      "GET /MyChart/inside.asp",
      "GET /MyChart/InsideAsp/Mode",
      "GET /MyChart/Home",
      "POST /MyChart/Authentication/RememberDevices/ReconcileWebDevice",
    ]);
    expect(find(stub, "GET", "/Home")?.headers.cookie).toBe("hop1=a; hop2=b");
  });

  it("reconciles the device the way a signed-in page's script does", async () => {
    const stub = validatingPortal();

    await client(stub).secondaryValidation.validate("123456");

    const post = find(stub, "POST", "/ReconcileWebDevice");
    expect(new URL(post?.url ?? "").searchParams.get("noCache")).not.toBeNull();
    expect(post?.headers["x-requested-with"]).toBe("XMLHttpRequest");
    // Home's own token, not the challenge page's.
    expect(post?.headers.__requestverificationtoken).toBe(TOKEN);
    const form = bodyOf(post);
    expect(sortedKeys(form)).toStrictEqual(["deviceId", "skipSessionCheck"]);
    expect(form.get("deviceId")).toBe(ISSUED_DEVICE_ID);
    expect(form.get("skipSessionCheck")).toBe("false");
  });

  it("takes the reconciled id when the portal says forceUpdate", async () => {
    const jar = new CookieJar({ now: () => T0 });
    const stub = validatingPortal({
      reconcile: () => json({ deviceId: ROTATED_DEVICE_ID, forceUpdate: true }),
    });

    await client(stub, jar).secondaryValidation.validate("123456");

    expect(jar.getExtra(DEVICE_ID_EXTRA_KEY)).toBe(ROTATED_DEVICE_ID);
  });

  it("keeps the stored id when the reconciled answer does not force an update", async () => {
    const jar = new CookieJar({ now: () => T0 });
    const stub = validatingPortal({
      reconcile: () => json({ deviceId: ROTATED_DEVICE_ID, forceUpdate: false }),
    });

    await client(stub, jar).secondaryValidation.validate("123456");

    expect(jar.getExtra(DEVICE_ID_EXTRA_KEY)).toBe(ISSUED_DEVICE_ID);
  });

  it("does not fail a successful sign-in when the reconcile call fails", async () => {
    const stub = validatingPortal({ reconcile: () => new Response("boom", { status: 500 }) });

    await expect(client(stub).secondaryValidation.validate("123456")).resolves.toBeUndefined();
  });

  it("reports portal_2fa_rejected for Success:false with InvalidTwoFactorCode", async () => {
    const stub = validatingPortal({
      validate: () => json({ Success: false, InvalidTwoFactorCode: true }),
    });

    await expect(client(stub).secondaryValidation.validate("000000")).rejects.toMatchObject({
      code: "portal_2fa_rejected",
      details: { endpoint: "Validate", invalidCode: true },
    });
    expect(find(stub, "GET", "/inside.asp")).toBeUndefined();
  });

  it("reports portal_login_failed when the portal says the sign-in must start over", async () => {
    const stub = validatingPortal({ validate: () => json({ Success: false, MustLogout: true }) });

    await expect(codeOf(client(stub).secondaryValidation.validate("000000"))).resolves.toBe(
      "portal_login_failed",
    );
  });

  it("reports portal_2fa_rejected when the chain after a success still ends on the challenge", async () => {
    const stub = validatingPortal({
      home: () => redirect(`${HOST}/MyChart/Authentication/SecondaryValidation`),
    });

    await expect(codeOf(client(stub).secondaryValidation.validate("123456"))).resolves.toBe(
      "portal_2fa_rejected",
    );
  });

  it("reports portal_2fa_rejected when the answer is a page rather than JSON", async () => {
    const stub = validatingPortal({ validate: () => html(codeEntryPage()) });

    await expect(codeOf(client(stub).secondaryValidation.validate("000000"))).resolves.toBe(
      "portal_2fa_rejected",
    );
  });

  it("reports portal_login_failed when it is bounced all the way back to login", async () => {
    const stub = routed({
      "GET /MyChart/Authentication/SecondaryValidation": () => html(codeEntryPage()),
      "POST /MyChart/Authentication/SecondaryValidation/Validate": () =>
        redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    });

    await expect(codeOf(client(stub).secondaryValidation.validate("000000"))).resolves.toBe(
      "portal_login_failed",
    );
  });
});

describe("loadUpcoming", () => {
  it("sends the documented query and NO body and NO Content-Type", async () => {
    const stub = signedInPortal();

    await client(stub).loadUpcoming(OWNER_ZONE);

    const post = find(stub, "POST", "/LoadUpcoming");
    const query = new URL(post?.url ?? "").searchParams;
    expect(query.get("timeZone")).toBe(OWNER_ZONE);
    expect(query.get("ComponentNumber")).toBe("5");
    expect(query.get("noCache")).toBe("500000000000000");
    // The two assertions this whole file exists for.
    expect(post?.body).toBeUndefined();
    expect(post?.headers["content-type"]).toBeUndefined();
    // With no body there is nowhere to put the token but a header.
    expect(post?.headers.__requestverificationtoken).toBe(TOKEN_2);
    expect(post?.headers["x-requested-with"]).toBe("XMLHttpRequest");
    expect(post?.headers.accept).toContain("application/json");
  });

  it("puts a cache-buster on the token page too", async () => {
    const stub = signedInPortal();

    await client(stub).loadUpcoming(OWNER_ZONE);

    const get = find(stub, "GET", "/Visits/VisitsList");
    expect(new URL(get?.url ?? "").searchParams.get("noCache")).toBe("500000000000000");
  });

  it("parses all three buckets, with the clinic's zone on each visit", async () => {
    const stub = signedInPortal();

    const visits = await client(stub).loadUpcoming(OWNER_ZONE);

    expect(visits).toHaveLength(4);
    expect(visits[0]?.timeZone).toBe(CLINIC_ZONE);
    expect(visits.map((visit) => visit.status)).toStrictEqual([
      "in_progress",
      "confirmed",
      "canceled",
      "no_show",
    ]);
  });

  it("reports portal_session_expired when the token page bounces to login", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    });

    await expect(codeOf(client(stub).loadUpcoming(OWNER_ZONE))).resolves.toBe(
      "portal_session_expired",
    );
  });

  it("reports portal_session_expired when the JSON call itself bounces to login", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/Visits/VisitsList/LoadUpcoming": () =>
        redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    });

    await expect(codeOf(client(stub).loadUpcoming(OWNER_ZONE))).resolves.toBe(
      "portal_session_expired",
    );
  });

  it("reports portal_2fa_required when an authenticated call lands on the challenge page", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () =>
        redirect(`${HOST}/MyChart/Authentication/SecondaryValidation`),
      "GET /MyChart/Authentication/SecondaryValidation": () => html(twoFactorPage()),
    });

    await expect(codeOf(client(stub).loadUpcoming(OWNER_ZONE))).resolves.toBe(
      "portal_2fa_required",
    );
  });

  it("reports portal_parse_failed when the body is not JSON", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/Visits/VisitsList/LoadUpcoming": () => new Response("<html>nope</html>"),
    });

    await expect(codeOf(client(stub).loadUpcoming(OWNER_ZONE))).resolves.toBe(
      "portal_parse_failed",
    );
  });

  it("is an empty list when the portal has nothing upcoming", async () => {
    const stub = signedInPortal({
      InProgressVisits: [],
      NextNDaysVisits: [],
      LaterVisitsList: [],
    });

    await expect(client(stub).loadUpcoming(OWNER_ZONE)).resolves.toStrictEqual([]);
  });
});

describe("isSessionAlive", () => {
  it("is true when an authenticated page answers", async () => {
    const stub = signedInPortal();

    await expect(client(stub).isSessionAlive()).resolves.toBe(true);
  });

  it("is true on a signed-in page that links to two-step settings and can change a password", async () => {
    // A `SecondaryValidation` link and a password input are both things a real
    // chart page carries. Either one read as a marker would make every
    // authenticated call report a pending code or a dead session.
    const stub = routed({ "GET /MyChart/Home": () => html(HOME_PAGE_WITH_INNOCENT_MARKERS) });

    await expect(client(stub).isSessionAlive()).resolves.toBe(true);
  });

  it("is false when the portal bounces to the login page", async () => {
    const stub = routed({
      "GET /MyChart/Home": () => redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    });

    await expect(client(stub).isSessionAlive()).resolves.toBe(false);
  });

  it("is false when the portal answers the login HTML with a 200 and no redirect", async () => {
    const stub = routed({ "GET /MyChart/Home": () => html(loginPageNew()) });

    await expect(client(stub).isSessionAlive()).resolves.toBe(false);
  });

  it("is false when the challenge page is still pending", async () => {
    const stub = routed({ "GET /MyChart/Home": () => html(twoFactorPage()) });

    await expect(client(stub).isSessionAlive()).resolves.toBe(false);
  });

  it("lets a bot block propagate rather than reporting a dead session", async () => {
    const stub = stubPortal(() => new Response("no", { status: 403 }));

    await expect(codeOf(client(stub).isSessionAlive())).resolves.toBe("portal_bot_blocked");
  });
});

describe("request shape", () => {
  it("follows redirects by hand on every call", async () => {
    const stub = signedInPortal();

    await client(stub).login(CREDENTIALS);

    for (const call of stub.calls) expect(call.redirect).toBe("manual");
  });

  it("sends a browser-shaped User-Agent and never a text/plain content type", async () => {
    const stub = signedInPortal();
    const portal = client(stub);

    await portal.login(CREDENTIALS);
    await portal.loadUpcoming(OWNER_ZONE);

    for (const call of stub.calls) {
      expect(call.headers["user-agent"]).toContain("Mozilla/5.0");
      expect(call.headers["content-type"]).not.toBe("text/plain");
    }
    // Every GET, and the bodyless POST, must carry no content type at all.
    const bodyless = stub.calls.filter((call) => call.body === undefined);
    expect(bodyless.length).toBeGreaterThan(0);
    for (const call of bodyless) expect(call.headers["content-type"]).toBeUndefined();
  });

  it("gives up on a redirect loop with portal_parse_failed", async () => {
    const stub = stubPortal((call) => redirect(`${call.url}/on`));

    await expect(codeOf(client(stub).isSessionAlive())).resolves.toBe("portal_parse_failed");
    expect(stub.calls.length).toBeLessThanOrEqual(12);
  });
});

/** A portal whose visits page serves the token and whose LoadPast answers JSON. */
function pastPortal(): PortalFetchStub {
  const payload = pastPayload();
  return routed({
    "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
    "POST /MyChart/Visits/VisitsList/LoadPast": () => json(payload),
  });
}

describe("loadPast", () => {
  it("sends the documented query, no body and the token in a header", async () => {
    const stub = pastPortal();

    await client(stub).loadPast(OWNER_ZONE, "2026-01-01T00:00:00Z");

    const post = find(stub, "POST", "/LoadPast");
    const query = new URL(post?.url ?? "").searchParams;
    expect(query.get("loadpast")).toBe("1");
    expect(query.get("searchString")).toBe("");
    expect(query.get("ComponentNumber")).toBe("7");
    expect(query.get("oldestRenderedDate")).toBe("2026-01-01T00:00:00Z");
    expect(post?.body).toBeUndefined();
    expect(post?.headers["content-type"]).toBeUndefined();
    expect(post?.headers.__requestverificationtoken).toBe(TOKEN_2);
  });

  it("flattens the per-organisation buckets into one list", async () => {
    const stub = pastPortal();

    const visits = await client(stub).loadPast(OWNER_ZONE);

    expect(visits.map((visit) => visit.csn)).toStrictEqual(["csn-past-one", "csn-past-two"]);
  });

  it("asks for the first page when no boundary is given", async () => {
    const stub = pastPortal();

    await client(stub).loadPast(OWNER_ZONE);

    expect(
      new URL(find(stub, "POST", "/LoadPast")?.url ?? "").searchParams.get("oldestRenderedDate"),
    ).toBe("");
  });

  it("reports portal_session_expired when the call bounces to login", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/Visits/VisitsList/LoadPast": () =>
        redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    });

    await expect(codeOf(client(stub).loadPast(OWNER_ZONE))).resolves.toBe("portal_session_expired");
  });
});

describe("a 200 that is a page where JSON was expected", () => {
  // The silent-failure mode a live capture found: with a missing or misnamed
  // antiforgery header these endpoints answer 200 with an HTML page rather than a
  // 4xx. Reading that as "no appointments" would ghost the owner's calendar.
  const CHART_PAGE = "<!doctype html><html><body><h1>Your chart</h1></body></html>";

  it("is portal_parse_failed on LoadUpcoming, never an empty day", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/Visits/VisitsList/LoadUpcoming": () => html(CHART_PAGE),
    });

    await expect(codeOf(client(stub).loadUpcoming(OWNER_ZONE))).resolves.toBe(
      "portal_parse_failed",
    );
  });

  it("is portal_parse_failed on LoadPast, never an empty history", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/Visits/VisitsList/LoadPast": () => html(CHART_PAGE),
    });

    await expect(codeOf(client(stub).loadPast(OWNER_ZONE))).resolves.toBe("portal_parse_failed");
  });

  it("is portal_session_expired when that page is the OpenID handoff stub", async () => {
    // A `custom_oidc` deployment's bounce: a 200 whose body has no login form at
    // all, so only the handoff marker tells it apart from a signed-in page.
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/Visits/VisitsList/LoadUpcoming": () => html(OPENID_STUB_PAGE),
    });

    await expect(codeOf(client(stub).loadUpcoming(OWNER_ZONE))).resolves.toBe(
      "portal_session_expired",
    );
  });

  it("still reads JSON a deployment mislabels as text/html", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/Visits/VisitsList/LoadUpcoming": () => html(JSON.stringify(upcomingPayload())),
    });

    await expect(client(stub).loadUpcoming(OWNER_ZONE)).resolves.toHaveLength(4);
  });
});

describe("isSessionAlive needs positive evidence", () => {
  // The regression these pin down: a liveness check that said "alive" for a
  // session nobody was signed in to. A keepalive answers an anonymous session as
  // readily as a signed-in one, and a shell page on the same host carries no
  // login-form marker, so neither may count -- only a chain that ends on `Home`.

  it("never asks KeepAlive, whatever it would have answered", async () => {
    const stub = routed({
      "GET /MyChart/Home/KeepAlive": () => json(1),
      "GET /MyChart/Home": () => redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(OPENID_STUB_PAGE),
    });

    await expect(client(stub).isSessionAlive()).resolves.toBe(false);
    expect(find(stub, "GET", "/MyChart/Home/KeepAlive")).toBeUndefined();
  });

  it("is false when a dead session is sent to the OpenID stub", async () => {
    const stub = routed({
      "GET /MyChart/Home": () => redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => redirect(`${HOST}/MyChart/OpenId?op=synthetic`),
      "GET /MyChart/OpenId": () => html(OPENID_STUB_PAGE),
    });

    await expect(client(stub).isSessionAlive()).resolves.toBe(false);
  });

  it("is false when the chain ends on a page off the mount that is no login form", async () => {
    // The shape of a login shell served from the same host: a script-rendered
    // page with nothing on it any login-form marker would match.
    const stub = routed({
      "GET /MyChart/Home": () => redirect(`${HOST}/app/welcome`),
      "GET /app/welcome": () =>
        html("<!doctype html><html><body><app-root></app-root></body></html>"),
    });

    await expect(client(stub).isSessionAlive()).resolves.toBe(false);
  });

  it("is true when Home redirects to a page below itself", async () => {
    const stub = routed({
      "GET /MyChart/Home": () => redirect(`${HOST}/MyChart/Home/Index`),
      "GET /MyChart/Home/Index": () => html(HOME_PAGE),
    });

    await expect(client(stub).isSessionAlive()).resolves.toBe(true);
  });

  it("logs the landing kind, the status and the hop count, and never a URL", async () => {
    const lines: string[] = [];
    const logger = makeLogger(
      {},
      {
        sink: (_level, line) => {
          lines.push(line);
        },
      },
    );
    const stub = routed({
      "GET /MyChart/Home": () => redirect(`${HOST}/app/welcome`),
      "GET /app/welcome": () => html("<!doctype html><html><body></body></html>"),
    });
    const portal = createMyChartClient({
      endpoint: ENDPOINT,
      jar: new CookieJar({ now: () => T0 }),
      fetchImpl: stub.fetchImpl,
      logger,
      now: () => T0,
      random: () => 0.5,
    });

    await portal.isSessionAlive();

    const check = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.event === "portal.session_check");
    expect(check).toMatchObject({
      endpoint: "Home",
      status: 200,
      hops: 1,
      landed: "other",
      alive: false,
    });
    expect(lines.join(" ")).not.toContain(HOST);
    expect(lines.join(" ")).not.toContain("/app/");
  });
});

describe("a deployment that signs in through OpenID Connect", () => {
  it("refuses to post a password at a login page that is a redirect stub", async () => {
    const stub = routed({ "GET /MyChart/Authentication/Login": () => html(OPENID_STUB_PAGE) });

    await expect(codeOf(client(stub).login(CREDENTIALS))).resolves.toBe("portal_parse_failed");
    // The credentials never went anywhere: the only call was the page fetch.
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.method).toBe("GET");
  });
});

/** A signed-in portal whose Message Center answers from a synthetic mailbox. */
function messagePortal(state = messageCenter()): PortalFetchStub {
  const prefix = "/MyChart/";
  return stubPortal((call) => {
    const path = new URL(call.url).pathname;
    if (path === "/MyChart/Visits/VisitsList" && call.method === "GET") {
      return html(visitsListPage());
    }
    if (call.method === "POST" && path.startsWith(`${prefix}api/conversations/`)) {
      const body = JSON.parse(call.body ?? "{}") as Record<string, unknown>;
      return json(answerMessageCenter(state, path.slice(prefix.length), body));
    }
    return new Response("not found", { status: 404 });
  });
}

describe("loadMessages", () => {
  it("posts JSON with the visits page's token in a header and a fresh nonce", async () => {
    const state = messageCenter({
      conversations: [
        {
          id: "c1",
          organizationId: LOCAL_ORG,
          tag: 1,
          subject: "Invented subject",
          messages: [message("m1", 1, { empKey: NURSE_KEY })],
        },
      ],
    });
    const stub = messagePortal(state);

    const result = await client(stub).loadMessages();

    expect(result.threads).toHaveLength(1);
    const list = find(stub, "POST", "/api/conversations/GetConversationList");
    expect(list?.headers.__requestverificationtoken).toBe(TOKEN_2);
    expect(list?.headers["content-type"]).toContain("application/json");
    const body = JSON.parse(list?.body ?? "{}") as Record<string, unknown>;
    expect(body.PageNonce).toMatch(/^[\da-f]{32}$/u);
    expect(body.searchQuery).toBe("");
  });

  it("parses a message whose body quotes the sign-in page's own markers", async () => {
    const quoting =
      '<p>Welcome! Sign in at <a href="/MyChart/Authentication/Login/DoLogin">this link</a> ' +
      'with your <input name="username"> and enter the TwoFactorCode we send.</p>';
    const state = messageCenter({
      conversations: [
        {
          id: "welcome",
          organizationId: LOCAL_ORG,
          tag: 6,
          subject: "Invented welcome",
          messages: [message("w1", 1, { displayName: "Messaging System" }, quoting)],
        },
      ],
    });

    const result = await client(messagePortal(state)).loadMessages();

    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.messages[0]?.body).toContain("TwoFactorCode");
  });

  it("reads a 200 carrying a page as a token failure, not an empty inbox", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/conversations/GetOrganizations": () =>
        html("<html><body>An error page</body></html>"),
    });

    await expect(codeOf(client(stub).loadMessages())).resolves.toBe("portal_parse_failed");
  });

  it("reports portal_session_expired when the token page bounces to login", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    });

    await expect(codeOf(client(stub).loadMessages())).resolves.toBe("portal_session_expired");
  });
});

describe("loadMessages, a linked organisation's summary missing", () => {
  it("loads the Home feed as the page does, reads the folder again, and logs the outcome as counts", async () => {
    const lines: string[] = [];
    const logger = makeLogger(
      {},
      {
        sink: (_level, line) => {
          lines.push(line);
        },
      },
    );
    const state = messageCenter({
      organizations: [
        { id: LOCAL_ORG, name: "Example Health", local: true },
        { id: EXTERNAL_ORG, name: "Other Example Clinic", local: false },
      ],
      conversations: [
        {
          id: "c1",
          organizationId: EXTERNAL_ORG,
          tag: 1,
          subject: "Invented subject",
          messages: [message("m1", 1, { empKey: NURSE_KEY })],
        },
      ],
    });
    const fed = { done: false };
    const prefix = "/MyChart/";
    const stub = stubPortal((call) => {
      const path = new URL(call.url).pathname;
      if (path === "/MyChart/Visits/VisitsList" && call.method === "GET") {
        return html(visitsListPage());
      }
      if (path === "/MyChart/MixedItemFeed" && call.method === "POST") {
        fed.done = true;
        return json({
          SingleItemFeedViewModels: [],
          LinkedAccountsViewModel: {
            ExternalAlertsList: [{ IsLoadingFailed: true, IsWaitingForResponse: false }],
          },
        });
      }
      if (call.method === "POST" && path.startsWith(`${prefix}api/conversations/`)) {
        const body = JSON.parse(call.body ?? "{}") as Record<string, unknown>;
        const answer = answerMessageCenter(state, path.slice(prefix.length), body);
        // Until the feed is loaded, the list comes back without the linked summary.
        const short = !fed.done && path.endsWith("GetConversationList");
        return json(
          short ? { ...(answer as Record<string, unknown>), externalSummaries: {} } : answer,
        );
      }
      return new Response("not found", { status: 404 });
    });
    const portal = createMyChartClient({
      endpoint: ENDPOINT,
      jar: new CookieJar({ now: () => T0 }),
      fetchImpl: stub.fetchImpl,
      logger,
      now: () => T0,
      random: () => 0.5,
    });

    const result = await portal.loadMessages();

    expect(result.complete).toBe(true);
    const feed = find(stub, "POST", "/MixedItemFeed");
    expect(feed?.headers["x-requested-with"]).toBe("XMLHttpRequest");
    expect(feed?.headers.__requestverificationtoken).toBe(TOKEN_2);
    expect(new URLSearchParams(feed?.body ?? "").get("timeZone")).toBe("UTC");
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.find((event) => event.event === "portal.messages.linked_status")).toMatchObject({
      organisations: 1,
      loadingFailed: 1,
    });
    expect(events.find((event) => event.event === "portal.messages.linked_retry")).toMatchObject({
      outcome: "external_org_recovered",
      retried: 1,
      recovered: 1,
    });
    expect(lines.join(" ")).not.toContain("Other Example Clinic");
  });
});

describe("loadMessageAttachment", () => {
  const HANDLE = { dcsId: "WP-invented-dcs", fileExtension: "PNG", organizationId: "" };
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const DETAILS = {
    dcsId: "WP-invented-dcs",
    mimeType: "image/png",
    downloadUrl: "/Documents/ViewDocument/Download?dcsid=x&displayName=y&dcsExt=PNG",
  };
  const png = () => new Response(PNG, { headers: { "content-type": "image/png" } });

  it("asks for the document details with the token, then downloads under the mount", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetailsLegacy": () => json(DETAILS),
      "GET /MyChart/Documents/ViewDocument/Download": png,
    });

    const file = await client(stub).loadMessageAttachment(HANDLE);

    expect(file.contentType).toBe("image/png");
    expect([...file.bytes]).toStrictEqual([...PNG]);
    const details = find(stub, "POST", "/GetDocumentDetailsLegacy");
    expect(details?.headers.__requestverificationtoken).toBe(TOKEN_2);
    expect(JSON.parse(details?.body ?? "{}")).toStrictEqual({ ...HANDLE, useOldMobileLink: false });
    const download = find(stub, "GET", "/Documents/ViewDocument/Download");
    expect(new URL(download?.url ?? "").searchParams.get("dcsExt")).toBe("PNG");
  });

  it("takes the details' type when the download names none", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetailsLegacy": () => json(DETAILS),
      "GET /MyChart/Documents/ViewDocument/Download": () =>
        new Response(PNG, { headers: { "content-type": "application/octet-stream" } }),
    });

    const file = await client(stub).loadMessageAttachment(HANDLE);

    expect(file.contentType).toBe("image/png");
  });

  it("reads a page where the file should be as a failure, and a login page as an expired session", async () => {
    const notFound = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetailsLegacy": () => json(DETAILS),
      "GET /MyChart/Documents/ViewDocument/Download": () =>
        html("<html><body>Not found</body></html>", { status: 404 }),
    });
    const bounced = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetailsLegacy": () => json(DETAILS),
      "GET /MyChart/Documents/ViewDocument/Download": () =>
        redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    });

    await expect(codeOf(client(notFound).loadMessageAttachment(HANDLE))).resolves.toBe(
      "portal_parse_failed",
    );
    await expect(codeOf(client(bounced).loadMessageAttachment(HANDLE))).resolves.toBe(
      "portal_session_expired",
    );
  });

  it("refuses details that name no download", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetailsLegacy": () => json({ dcsId: "x" }),
    });

    await expect(codeOf(client(stub).loadMessageAttachment(HANDLE))).resolves.toBe(
      "portal_parse_failed",
    );
  });
});

/** The reason a document fetch failed with, or its code when it has none. */
async function reasonOf(promise: Promise<unknown> | undefined): Promise<string> {
  try {
    await promise;
    return "resolved";
  } catch (error) {
    const failure = error as AppError;
    const reason = failure.details?.reason;
    return typeof reason === "string" ? reason : failure.code;
  }
}

describe("loadPortalDocumentContent", () => {
  const TIFF = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 1, 2, 3, 4]);
  const DETAILS = {
    dcsId: "WP-invented-dcs",
    mimeType: "image/tiff",
    downloadUrl: "/Documents/ViewDocument/DownloadOrStream?dcsid=x&displayName=y&dcsExt=TIF",
  };
  const SCAN = {
    kind: "result_scan" as const,
    handle: { dcsId: "WP-invented-dcs", fileExtension: "TIF", organizationId: "" },
  };
  const tiff = () => new Response(TIFF, { headers: { "content-type": "image/tiff" } });
  const routes = (download: () => Response) =>
    routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetails": () => json(DETAILS),
      "GET /MyChart/Documents/ViewDocument/DownloadOrStream": download,
    });

  it("asks for the details with a fresh token, as the page does, then downloads under the mount", async () => {
    const stub = routes(tiff);

    const content = await client(stub).loadPortalDocumentContent?.(SCAN);

    expect(content).toStrictEqual({ form: "bytes", bytes: TIFF, contentType: "image/tiff" });
    expect(stub.calls.map((call) => call.method)).toStrictEqual(["GET", "POST", "GET"]);
    const details = find(stub, "POST", "/GetDocumentDetails");
    expect(details?.headers.__requestverificationtoken).toBe(TOKEN_2);
    // A scan's link sends `useOldMobileLink: false`; My Documents' page sends true.
    expect(JSON.parse(details?.body ?? "{}")).toStrictEqual({
      ...SCAN.handle,
      useOldMobileLink: false,
    });
    const mine = routes(tiff);
    await client(mine).loadPortalDocumentContent?.({ ...SCAN, kind: "document" });
    expect(JSON.parse(find(mine, "POST", "/GetDocumentDetails")?.body ?? "{}")).toMatchObject({
      useOldMobileLink: true,
    });
    const download = find(stub, "GET", "/DownloadOrStream");
    expect(new URL(download?.url ?? "").pathname).toBe(
      "/MyChart/Documents/ViewDocument/DownloadOrStream",
    );
  });

  it("reads a letter's body in two requests", async () => {
    const stub = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/letters/GetLetterDetails": () => json({ bodyHTML: "<p>Invented</p>" }),
    });

    const content = await client(stub).loadPortalDocumentContent?.({
      kind: "letter",
      handle: { letterId: "WP-invented-let", csn: "WP-invented-csn" },
    });

    expect(content).toStrictEqual({
      form: "text",
      text: "<p>Invented</p>",
      contentType: "text/html",
    });
    expect(stub.calls).toHaveLength(2);
    expect(JSON.parse(find(stub, "POST", "/GetLetterDetails")?.body ?? "{}")).toMatchObject({
      hnoId: "WP-invented-let",
      csn: "WP-invented-csn",
    });
  });

  it("reads a refused handle as stale, and a missing file, a page or nothing as unavailable", async () => {
    const stale = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetails": () => json({ dcsId: "x" }),
    });
    const refused = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetails": () =>
        html("<html><body>Error</body></html>", { status: 400 }),
    });

    await expect(reasonOf(client(stale).loadPortalDocumentContent?.(SCAN))).resolves.toBe(
      "handle_stale",
    );
    await expect(reasonOf(client(refused).loadPortalDocumentContent?.(SCAN))).resolves.toBe(
      "handle_stale",
    );
    for (const answer of [
      () => html("<html><body>Not found</body></html>", { status: 404 }),
      () => html("<html><body>Something went wrong</body></html>"),
      () => new Response(new Uint8Array(0), { headers: { "content-type": "image/tiff" } }),
    ]) {
      const fetched = client(routes(answer)).loadPortalDocumentContent?.(SCAN);
      await expect(reasonOf(fetched)).resolves.toBe("document_unavailable");
    }
    const bounced = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetails": () => json(DETAILS),
      "GET /MyChart/Documents/ViewDocument/DownloadOrStream": () =>
        redirect(`${HOST}/MyChart/Authentication/Login`),
      "GET /MyChart/Authentication/Login": () => html(loginPageNew()),
    });
    await expect(reasonOf(client(bounced).loadPortalDocumentContent?.(SCAN))).resolves.toBe(
      "portal_session_expired",
    );
  });

  it("takes a web page as the document only for an HTML file served at its own URL", async () => {
    const htmlDocument = {
      kind: "document" as const,
      handle: { dcsId: "WP-invented-dcs", fileExtension: "HTML", organizationId: "" },
    };
    const served = routes(() => html("<html><body><p>Invented notice</p></body></html>"));
    const moved = routed({
      "GET /MyChart/Visits/VisitsList": () => html(visitsListPage()),
      "POST /MyChart/api/documents/viewer/GetDocumentDetails": () => json(DETAILS),
      "GET /MyChart/Documents/ViewDocument/DownloadOrStream": () =>
        redirect(`${HOST}/MyChart/Home/Elsewhere`),
      "GET /MyChart/Home/Elsewhere": () => html("<html><body>Somewhere else</body></html>"),
    });

    await expect(client(served).loadPortalDocumentContent?.(htmlDocument)).resolves.toMatchObject({
      form: "text",
      contentType: "text/html",
    });
    await expect(reasonOf(client(moved).loadPortalDocumentContent?.(htmlDocument))).resolves.toBe(
      "document_unavailable",
    );
  });
});

describe("downloadTarget", () => {
  const ROOT = `${HOST}/MyChart/`;

  it("resolves a mount-relative download under the mount", () => {
    expect(downloadTarget({ downloadUrl: "/Documents/X?a=1" }, ROOT)).toBe(
      `${HOST}/MyChart/Documents/X?a=1`,
    );
  });

  it("refuses anything that would leave the mount or the site", () => {
    for (const downloadUrl of [
      "https://elsewhere.example/x",
      "//elsewhere.example/x",
      "Documents/X",
      "/../Other/X",
      "",
    ]) {
      expect(() => downloadTarget({ downloadUrl }, ROOT)).toThrow();
    }
  });
});
