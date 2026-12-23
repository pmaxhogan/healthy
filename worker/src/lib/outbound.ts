/**
The Worker's live outbound transport: the global `fetch`, except that the hosts
in `us-only-hosts.ts` are reached through `UsEgress`.

Every production default that talks to a health system uses this one function
(`sync/deps.ts`, `sync/portal-signin.ts`, `api/ports.ts`), so the crons, the
portal keepalive, a manual refresh, a sign-in and an MCP read all leave the same
way. A new default transport for a health system must use it too.

### Why a Durable Object

Worker Placement does not apply to a `scheduled` handler, and a Durable Object's
location hint is best effort and fixed when the object is first created. The `us`
jurisdiction is the one setting that guarantees where the code runs. So one
object in it does nothing but forward: moving the runs themselves would have
meant moving every object that already exists, some of them outside the US.
*/

import { DurableObject, env } from "cloudflare:workers";

import { isUsOnlyUrl } from "./us-only-hosts.ts";

import type { Env } from "../env.ts";

/** The one object. It keeps no state, so there is nothing to divide by name. */
const EGRESS_OBJECT = "egress";

export class UsEgress extends DurableObject<Env> {
  /**
  Forward one request and stream its answer back. An incoming request's
  redirect mode is `manual`, so a 3xx goes back to the caller, whose own
  `redirect` setting decides what happens to it.

  Nothing is stored or logged: the request carries a bearer token or, during a
  sign-in, a password.
  */
  override async fetch(request: Request): Promise<Response> {
    return isUsOnlyUrl(request.url) ? fetch(request) : new Response(null, { status: 421 });
  }
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/**
`fetch`, leaving from the United States when the host needs it.

Under `wrangler dev` it is always the plain `fetch`: the request leaves from the
developer's machine, and local workerd does not implement jurisdictions (it
throws).
*/
export const outboundFetch: typeof fetch = (input, init) => {
  const { DEV_MODE, US_EGRESS } = env as unknown as Env;
  return DEV_MODE === "true" || !isUsOnlyUrl(urlOf(input))
    ? fetch(input, init)
    : US_EGRESS.jurisdiction("us").getByName(EGRESS_OBJECT).fetch(input, init);
};
