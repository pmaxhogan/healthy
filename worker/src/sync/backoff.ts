/**
Rate-limit detection and the whole-sync backoff.

The rule from the spec: any 429 anywhere backs *every* health system off until
`now + max(Retry-After, 2h)`. Two hours rather than the header's own value
because a patient-facing Epic endpoint that starts rate-limiting is throttling
the app, not one request -- retrying in the 60 seconds it asked for just burns
the next quota window too. The longer of the two is taken so an organisation
asking for a day gets a day.

Detection has to cope with three shapes, because three different layers report
the same upstream condition:

  - `retriedFetch` exhausted its own retries on a 429 and the FHIR client
    rewrapped it as `upstream_unavailable` carrying `retryAfterMs`
  - the Google client turned a quota-exhausted **403** into
    `upstream_unavailable` (Google uses 403, not 429, for most quota)
  - something reported `details.status === 429` directly

And the longest: a day (`MAX_BACKOFF_MS`). The header is the server's to
send and this app's to obey only within reason; a broken or hostile one
(`Retry-After: 99999999`, a date years out) would otherwise park every sync for
as long as it said, with nothing but a log line to show for it. A day covers
any daily quota window -- Epic's document cap is daily -- and twelve times the
floor. A capped header is logged as `retry_after_capped` (`noteCappedRetryAfter`).

The seconds/milliseconds boundary lives here too: `Ctx.now()` and
`settings.sync_backoff_until` are unix seconds, while `retryAfterMs` and every
`RetryOpts` value are milliseconds.
*/

import { isAppError } from "../lib/errors.ts";

import type { Logger } from "../lib/log.ts";

/** The floor on a rate-limit backoff. Two hours, in milliseconds. */
export const MIN_BACKOFF_MS = 2 * 60 * 60 * 1000;

/** The ceiling on a rate-limit backoff, whatever the server asks for. A day, in milliseconds. */
export const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

/** What a detected rate limit tells us. */
export interface RateLimit {
  /** The server's Retry-After, when it sent one. */
  retryAfterMs: number | undefined;
  /** Where it came from, for the log line. Never a URL. */
  status: number | null;
}

/**
Whether this error means "you are going too fast".

Returns null for everything else, including `upstream_auth` and
`needs_reauth`: those are per-connection problems and must not stop the other
health systems' runs.
*/
export function rateLimitOf(error: unknown): RateLimit | null {
  if (!isAppError(error)) return null;
  const rawStatus = error.details?.status;
  const status = typeof rawStatus === "number" ? rawStatus : null;
  const isRateLimited =
    error.code === "rate_limited" ||
    status === 429 ||
    (error.code === "upstream_unavailable" && error.retryAfterMs !== undefined);
  return isRateLimited ? { retryAfterMs: error.retryAfterMs, status } : null;
}

/**
The unix second every sync should stay away until: the server's Retry-After,
no shorter than `MIN_BACKOFF_MS` and no longer than `MAX_BACKOFF_MS`.

`Math.ceil` rather than floor: rounding a backoff down would let the next
hourly run start inside the window the organisation asked for. A value that is
not a number at all counts as no header.
*/
export function backoffUntilSeconds(nowSeconds: number, retryAfterMs = 0): number {
  const asked = Number.isNaN(retryAfterMs) ? 0 : retryAfterMs;
  const windowMs = Math.min(Math.max(asked, MIN_BACKOFF_MS), MAX_BACKOFF_MS);
  return nowSeconds + Math.ceil(windowMs / 1000);
}

/** Whether `backoffUntilSeconds` cut this Retry-After down to the ceiling. */
export function isRetryAfterCapped(retryAfterMs: number | undefined): boolean {
  return retryAfterMs !== undefined && retryAfterMs > MAX_BACKOFF_MS;
}

/** Log, as a code, a Retry-After the ceiling cut down. Nothing when it was within reason. */
export function noteCappedRetryAfter(log: Logger, retryAfterMs: number | undefined): void {
  if (!isRetryAfterCapped(retryAfterMs)) return;
  log.warn("sync.backoff.capped", {
    errorCode: "retry_after_capped",
    retryAfterMs: retryAfterMs ?? null,
    capMs: MAX_BACKOFF_MS,
  });
}
