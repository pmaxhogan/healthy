// ModMed answers 403 to some Cloudflare locations outside the US, and a cron
// runs in any location. What can be held here is that every default transport
// sends its hosts through the object in the `us` jurisdiction, that the object
// forwards faithfully, and that nothing else goes that way. Where the object
// really runs only production can show.

import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getPorts } from "../../../src/api/ports.ts";
import { UsEgress, outboundFetch } from "../../../src/lib/outbound.ts";
import { resolveDeps } from "../../../src/sync/deps.ts";
import { portalDeps } from "../../../src/sync/portal-signin.ts";

import type { Env } from "../../../src/env.ts";

const US_ONLY = "https://practice.modmedapp.com/api/thing?page=2";
const ELSEWHERE = "https://fhir.example.test/r4/Patient";

const namespace = (env as unknown as Env).US_EGRESS;

/** What reached the stubbed upstream, and what it answers. */
const world: { upstream: Request[]; bodies: string[]; answer: () => Response } = {
  upstream: [],
  bodies: [],
  answer: () => new Response("ok"),
};

beforeEach(() => {
  world.upstream = [];
  world.bodies = [];
  world.answer = () => new Response("ok");
  // Local workerd throws "Jurisdiction restrictions are not implemented", so the
  // restricted namespace is stood in for by the plain one.
  vi.spyOn(namespace, "jurisdiction").mockReturnValue(namespace);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    world.upstream.push(request);
    // Read here: a body belongs to the object it arrived in.
    world.bodies.push(await request.text());
    return world.answer();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Send and drain: an unread body from another object holds the test open. */
async function drain(sent: Promise<Response>): Promise<void> {
  const response = await sent;
  await response.text();
}

describe("outboundFetch", () => {
  it.each([
    ["the sync", () => resolveDeps().fetchImpl],
    ["the portal", () => portalDeps().fetchImpl],
    ["the API and OAuth routes", () => getPorts().fetch],
  ])("is the default transport of %s, and goes through the US object", async (_name, transport) => {
    const forwarded = vi.spyOn(UsEgress.prototype, "fetch");
    const live = transport();

    await drain(live(US_ONLY));
    expect(forwarded).toHaveBeenCalledTimes(1);

    await drain(live(ELSEWHERE));
    expect(forwarded).toHaveBeenCalledTimes(1);
    expect(world.upstream.map((request) => request.url)).toEqual([US_ONLY, ELSEWHERE]);
  });

  it("uses an object restricted to the us jurisdiction", async () => {
    const jurisdiction = vi.spyOn(namespace, "jurisdiction").mockReturnValue(namespace);
    await drain(outboundFetch(US_ONLY));
    expect(jurisdiction).toHaveBeenCalledWith("us");
  });

  it("forwards the method, headers and body", async () => {
    await drain(
      outboundFetch(US_ONLY, {
        method: "POST",
        headers: { authorization: "Bearer synthetic", "user-agent": "Synthetic/1" },
        body: new URLSearchParams({ grant_type: "refresh_token" }).toString(),
        redirect: "manual",
      }),
    );

    const [request] = world.upstream;
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("authorization")).toBe("Bearer synthetic");
    expect(request?.headers.get("user-agent")).toBe("Synthetic/1");
    expect(world.bodies).toEqual(["grant_type=refresh_token"]);
  });

  it("hands back a redirect unfollowed, with every cookie", async () => {
    world.answer = () => {
      const headers = new Headers({ location: "https://sso.ema.md/auth/next" });
      headers.append("set-cookie", "a=1; Path=/");
      headers.append("set-cookie", "b=2; Path=/");
      return new Response(null, { status: 302, headers });
    };
    const response = await outboundFetch(US_ONLY, { redirect: "manual" });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://sso.ema.md/auth/next");
    expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(world.upstream).toHaveLength(1);
  });

  it("refuses to forward to any other host", async () => {
    const response = await namespace.getByName("egress").fetch(ELSEWHERE);

    expect(response.status).toBe(421);
    expect(world.upstream).toHaveLength(0);
  });
});
