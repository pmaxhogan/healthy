// The only place in the SPA that calls fetch.
//
// Three jobs, all of them contract obligations documented in worker/shared/types.ts and
// the README's auth section:
//
//  1. Every state-changing request carries `x-healthy-csrf: 1`. The Worker
//     rejects one that does not, so this cannot be left to call sites.
//  2. A 401/403 carrying `x-healthy-auth: required` means the session (or the
//     Cloudflare Access cookie behind it) is gone and the *server* must render
//     the login page. That needs a full page navigation, not a fetch -- the
//     response body is HTML, not JSON.
//  3. Everything else that is not 2xx is an `ApiError` payload, surfaced as a
//     typed exception the views turn into a toast.

import { AUTH_REQUIRED_HEADER, CSRF_HEADER } from "@shared/types.ts";

import type { ApiError } from "@shared/types.ts";

/** Thrown for any non-2xx response that is not an auth-required redirect. */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, payload: ApiError) {
    super(payload.message ?? payload.error);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = payload.error;
    this.details = payload.details;
  }
}

/**
Thrown after a re-auth navigation has been started.

Callers must let it pass without showing a toast: the page is already on its
way to the server-rendered login wall, and a red banner flashing over the
navigation is noise. `isAuthRequired` is the check.
*/
export class AuthRequiredError extends Error {
  constructor() {
    super("authentication required");
    this.name = "AuthRequiredError";
  }
}

export function isAuthRequired(error: unknown): boolean {
  return error instanceof AuthRequiredError;
}

/** How the client leaves the SPA. Swapped for a spy in tests. */
type Navigate = (url: string) => void;

interface ClientConfig {
  fetch: typeof globalThis.fetch;
  navigate: Navigate;
}

const config: ClientConfig = {
  fetch: (input, init) => fetch(input, init),
  // `location.href` and not a hard-coded path on purpose: the Worker renders the
  // login page for whatever URL it is asked for and redirects back afterwards,
  // so navigating to the current URL preserves where the owner was.
  navigate: (url) => {
    location.assign(url);
  },
};

/** Test seam. Production code never calls this. */
export function configureClient(overrides: Partial<ClientConfig>): void {
  Object.assign(config, overrides);
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface RequestOptions {
  method?: string;
  /** Serialised as JSON; sets content-type. Omit for a bodyless mutation. */
  body?: unknown;
  signal?: AbortSignal;
}

async function readError(response: Response): Promise<ApiError> {
  try {
    const payload: unknown = await response.json();
    if (payload !== null && typeof payload === "object" && "error" in payload) {
      return payload as ApiError;
    }
  } catch {
    // A non-JSON error body (a proxy's HTML 502, say) is not a contract
    // violation worth reporting as one -- fall through to the status code.
  }
  return { error: `http_${String(response.status)}` };
}

/**
Issues one request against the Worker.

`path` is absolute and same-origin (`/api/overview`, `/auth/logout`) -- the
Worker's CSRF guard checks the Origin header, so a cross-origin call would be
rejected anyway and there is no reason to allow one to be written.
*/
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = (options.method ?? "GET").toUpperCase();
  const headers = new Headers({ accept: "application/json" });

  if (!SAFE_METHODS.has(method)) headers.set(CSRF_HEADER, "1");
  if (options.body !== undefined) headers.set("content-type", "application/json");

  const response = await config.fetch(path, {
    method,
    headers,
    // Explicit rather than relying on the default: the session cookie is
    // SameSite=Lax and the whole API depends on it being sent.
    credentials: "same-origin",
    cache: "no-store",
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    ...(options.signal && { signal: options.signal }),
  });

  if (
    (response.status === 401 || response.status === 403) &&
    response.headers.get(AUTH_REQUIRED_HEADER) === "required"
  ) {
    config.navigate(location.href);
    throw new AuthRequiredError();
  }

  if (!response.ok) throw new ApiRequestError(response.status, await readError(response));

  // A mutation is allowed to answer with no content, and several do. Checking
  // the content type rather than only the status keeps a 200-with-empty-body
  // from failing here on a JSON parse the caller never asked for.
  if (response.status === 204) return undefined as T;
  return response.headers.get("content-type")?.includes("json")
    ? ((await response.json()) as T)
    : (undefined as T);
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal): Promise<T> =>
    request<T>(path, signal ? { signal } : {}),
  post: <T>(path: string, body?: unknown): Promise<T> =>
    request<T>(path, body === undefined ? { method: "POST" } : { method: "POST", body }),
  put: <T>(path: string, body: unknown): Promise<T> => request<T>(path, { method: "PUT", body }),
  patch: <T>(path: string, body: unknown): Promise<T> =>
    request<T>(path, { method: "PATCH", body }),
  delete: <T>(path: string): Promise<T> => request<T>(path, { method: "DELETE" }),
};

/**
Short, human copy for the `ErrorCode`s a 5xx response answers with -- see
`worker/src/api/http.ts`: a 5xx `AppError`'s own message is never sent (it can
quote an upstream body), so the client only ever has the bare code to show,
and "upstream auth" read as a toast tells the owner nothing they can act on.

Deliberately not Trello-specific for `upstream_auth`/`upstream_unavailable`/
`upstream_error`: those three codes are shared by Trello, Google and every
Epic connection (see `worker/src/lib/errors.ts`), so a message naming one of them
would be wrong the other times it fires.

This is a plain object rather than an import from `worker/src/lib/errors.ts`:
`worker/ui/**` may not import `worker/src/**` (see CLAUDE.md), so the code list is
mirrored here. `worker/src/lib/errors.ts` is the source of truth for what the
codes are; keep this in sync with it by hand.
*/
const CODE_MESSAGES: Record<string, string> = {
  bad_request: "That request was not valid. Check the values and try again.",
  unauthorized: "You are not signed in. Reload the page and sign in again.",
  forbidden: "That is not allowed for this account.",
  not_found: "That could not be found -- it may already have been removed.",
  conflict: "That could not be completed because something else changed first. Try again.",
  rate_limited: "Too many requests right now. Wait a moment and try again.",
  upstream_auth:
    "A connected service rejected our credentials. It may need to be reconnected, or its secret may have rotated.",
  upstream_unavailable:
    "A connected service is temporarily unavailable. This usually clears up on its own -- try again shortly.",
  upstream_error: "A connected service returned an error we could not complete the request with.",
  needs_reauth: "That connection needs to be reconnected -- its authorization was revoked.",
  not_connected: "That is not connected yet.",
  policy_denied: "That is blocked by the current MCP policy rules.",
  crypto: "A security operation failed. If this keeps happening, check the DATA_KEY secret.",
  internal: "Something went wrong on our side. Try again in a moment.",
  // Patient-portal scrape (worker/src/ehr/mychart/**, wave B2). Fine-grained
  // for the same reason worker/src/lib/errors.ts's ErrorCode is: the admin UI's
  // portal card wants a different sentence for "try again", "wait for the
  // code" and "stop trying", not one generic upstream-failure message.
  portal_login_failed: "The portal rejected that username or password.",
  portal_handoff_failed:
    "Signed in, but the portal did not hand off to your chart session. Try again in a bit, or sign in on the portal's own site.",
  portal_2fa_required: "The portal is waiting for the emailed verification code.",
  portal_2fa_rejected: "That verification code was wrong, expired, or already used.",
  portal_locked:
    "The portal has locked or disabled this account. Sign in on the portal's own site to clear it, then try again here.",
  portal_captcha_required:
    "The portal is asking for a captcha. Sign in once yourself in a browser, then try again.",
  portal_code_challenge:
    "The portal asked for a one-time code, which it normally does not. Sign in once yourself on the portal's own site to see why, then try again here.",
  portal_bot_blocked: "The portal blocked this as automated traffic. Try again later.",
  portal_session_expired: "The portal signed this session out. Sign in again.",
  portal_signin_busy:
    "The portal is busy with a sign-in or another refresh. Try again in a moment.",
  portal_not_signed_in: "The portal is not signed in yet. Press Sign in now first.",
  portal_needs_reauth: "The portal needs signing in again. Press Sign in now.",
  portal_parse_failed:
    "The portal's response was not in a shape this could read -- it may have changed its pages.",
  portal_unreachable:
    "The portal could not be reached. This usually clears up on its own -- try again shortly.",
  portal_attempts_exhausted:
    "Too many sign-in attempts today. Try again tomorrow, or sign in on the portal's own site.",
  portal_signin_needs_owner:
    "The portal signed the session out, and the hourly sync will not email you any more codes on its own today. Press Sign in now when you are ready for the code.",
  portal_signin_interrupted:
    "The sign-in was cut off before it finished. Nothing is wrong with the password: press Sign in now to try again.",
  portal_signin_deferred:
    "The portal signed the session out. The hourly sync is holding off signing in again, to space out emailed codes or to keep the day's last attempts for you; Sign in now does it immediately.",
  portal_signin_retry_wait:
    "The portal refused the stored password once. The hourly sync tries once more a few hours later; Sign in now does it immediately.",
  portal_discovery_failed:
    "Could not find a patient portal at that address. Check the URL and try again.",
  portal_redirected_offsite:
    "That address sent us to a different site. Check where it went, and paste that address instead if you recognise it.",
  portal_insecure_redirect:
    "That address (or something it redirected to) is not https. A portal password is never sent over an unencrypted connection.",
  portal_origin_unconfirmed:
    "The portal (or the server it signs in on) is no longer at the address you confirmed. Save the portal login again to review where it is now; your password is not sent anywhere new until you confirm.",
};

/**
Human copy for a bare stable code that did not arrive wrapped in an
`ApiRequestError` -- `PortalSignInState.code`, say, which the portal account
card shows next to a failed sign-in. Same table and same fallback
`errorMessage` itself uses for a 5xx with no server-supplied message.
*/
export function codeMessage(code: string): string {
  return CODE_MESSAGES[code] ?? code.replaceAll("_", " ");
}

/**
Turns anything thrown by the client into one line for a toast.

Never includes a response body verbatim: an API error may name a field, and
"the UI printed whatever the server said" is how clinical detail ends up in a
screenshot.
*/
export function errorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    // A distinct message from the server is shown as-is (a 4xx `AppError`, or a
    // Zod validation error, both carry one already). Only when there is nothing
    // but the bare code -- every 5xx, by `worker/src/api/http.ts`'s design -- does
    // this reach for a mapped sentence, falling back to the code itself,
    // space-separated, for one this list does not know about.
    const base = error.message === error.code ? codeMessage(error.code) : error.message;
    const issues = validationIssues(error.details);
    return issues.length === 0 ? base : `${base.replace(/\.$/, "")}: ${issues.join("; ")}`;
  }
  // Not `error instanceof Error`: an aborted fetch rejects with a DOMException,
  // which does not inherit from Error in a browser, so the instanceof check would
  // quietly report every cancellation as a failure.
  return isNamed(error, "AbortError") ? "cancelled" : "request failed";
}

/** More than this many issues is one mistake repeated; the toast lists the first few. */
const MAX_SHOWN_ISSUES = 3;

/**
The `details.issues` a 400 carries (`worker/src/api/http.ts`'s `issuesOf`), made
readable. Each is `path: rule`, built by the Worker from the schema -- a field
path and either a zod code or a message written in this repository, never the
value that was sent -- so showing them does not break the "no response body
verbatim" rule above. A zod array index is 0-based; the owner counts from one,
so `allowlist.1` reads as "allowlist entry 2".

Anything that is not an array of strings is ignored rather than trusted.
*/
function validationIssues(details: Record<string, unknown> | undefined): string[] {
  const issues = details?.issues;
  if (!Array.isArray(issues)) return [];
  const strings = issues.filter((issue): issue is string => typeof issue === "string");
  const shown = strings.slice(0, MAX_SHOWN_ISSUES).map((issue) => readableIssue(issue));
  if (strings.length > MAX_SHOWN_ISSUES) {
    shown.push(`and ${String(strings.length - MAX_SHOWN_ISSUES)} more`);
  }
  return shown;
}

const ISSUE_PATTERN = /^(?<path>[^:]*): (?<rule>.+)$/;

function readableIssue(issue: string): string {
  const match = ISSUE_PATTERN.exec(issue);
  if (!match?.groups) return issue;
  const path = match.groups.path ?? "";
  const rule = (match.groups.rule ?? "").replaceAll("_", " ");
  const where = path
    .split(".")
    .map((segment) => (/^\d+$/.test(segment) ? `entry ${String(Number(segment) + 1)}` : segment))
    .join(" ")
    .trim();
  return where === "" ? rule : `${where} ${rule}`;
}

function isNamed(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === name;
}
