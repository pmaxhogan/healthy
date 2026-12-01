// What `resolveReferences` does with a reference the organisation will not give:
// remembers it for a day instead of asking every run, never lets it use the run's
// read budget again, and never swallows a rate limit as an ordinary miss.
// Every id is synthetic; the client is a stub that answers from a table.

import { beforeEach, describe, expect, it } from "vitest";

import { AppError } from "../../../src/lib/errors.ts";
import { resolveReferences } from "../../../src/sync/references.ts";

import {
  clock,
  recordingLog,
  resetSyncDb,
  seedConnectedHealthSystem,
  syncCtx,
  syncRepos,
} from "./helpers.ts";

import type { FhirClient } from "../../../src/ehr/epic/fhir-client.ts";
import type { ParsedReference } from "../../../src/sync/references.ts";

beforeEach(resetSyncDb);

const ref = (id: string): ParsedReference => ({
  resourceType: "Practitioner",
  id,
  key: `Practitioner/${id}`,
});

/** What the stub does for one id: gives a Practitioner, or throws / answers null. */
type Answer = "found" | "not_found" | AppError;

function stubClient(answers: Record<string, Answer>): { client: FhirClient; reads: string[] } {
  const reads: string[] = [];
  const client = {
    read: (_type: string, id: string) => {
      reads.push(id);
      const answer = Object.hasOwn(answers, id) ? answers[id] : "not_found";
      if (answer instanceof AppError) return Promise.reject(answer);
      return Promise.resolve(
        answer === "found"
          ? { resourceType: "Practitioner", id, name: [{ family: "Synthetic", given: ["Test"] }] }
          : null,
      );
    },
  } as unknown as FhirClient;
  return { client, reads };
}

async function setup() {
  const time = clock();
  const { log, lines } = recordingLog();
  const ctx = syncCtx({ now: time.now, log });
  const { healthSystemId } = await seedConnectedHealthSystem(ctx);
  return { ctx, repos: syncRepos(ctx), healthSystemId, time, lines };
}

describe("a reference the organisation refuses", () => {
  it("is remembered for a day, so the next run does not ask again", async () => {
    const h = await setup();
    const { client, reads } = stubClient({ gone: "not_found", ok: "found" });

    const first = await resolveReferences(
      h.ctx,
      h.repos,
      h.healthSystemId,
      [ref("gone"), ref("ok")],
      client,
    );
    h.time.advance(4 * 3600);
    const second = await resolveReferences(
      h.ctx,
      h.repos,
      h.healthSystemId,
      [ref("gone"), ref("ok")],
      client,
    );

    expect(reads).toStrictEqual(["gone", "ok"]);
    expect(first).toMatchObject({ read: 2, remembered: 0, fromCache: 0 });
    expect(second).toMatchObject({ read: 0, remembered: 1, fromCache: 1 });
    // The marker is not a Practitioner and is stored under its own type.
    expect(await h.repos.fhirCache.get(h.healthSystemId, "Practitioner", "gone")).toBeNull();
  });

  it("is asked for again once the day is up", async () => {
    const h = await setup();
    const { client, reads } = stubClient({});

    await resolveReferences(h.ctx, h.repos, h.healthSystemId, [ref("gone")], client);
    h.time.advance(24 * 3600 + 60);
    await resolveReferences(h.ctx, h.repos, h.healthSystemId, [ref("gone")], client);

    expect(reads).toStrictEqual(["gone", "gone"]);
  });

  it("remembers an answer of 'not allowed' (an organisation's own refusal) too", async () => {
    const h = await setup();
    const { client, reads } = stubClient({
      blocked: new AppError("upstream_auth", "not authorized for that"),
    });

    await resolveReferences(h.ctx, h.repos, h.healthSystemId, [ref("blocked")], client);
    await resolveReferences(h.ctx, h.repos, h.healthSystemId, [ref("blocked")], client);

    expect(reads).toStrictEqual(["blocked"]);
  });

  it("cannot starve the references behind it: each run moves past what it has learned", async () => {
    const h = await setup();
    const refused = ["a", "b", "c", "d"];
    const { client, reads } = stubClient({ new: "found" });
    const all = [...refused, "new"].map((id) => ref(id));

    // A budget of two: the first run spends it on two refusals, the second skips
    // those and spends it on the next two, the third reaches the one that resolves.
    const runs = [];
    for (let run = 0; run < 3; run += 1) {
      runs.push(
        await resolveReferences(h.ctx, h.repos, h.healthSystemId, all, client, { maxReads: 2 }),
      );
      h.time.advance(4 * 3600);
    }

    expect(runs.map((run) => run.read)).toStrictEqual([2, 2, 1]);
    expect(reads).toStrictEqual(["a", "b", "c", "d", "new"]);
    expect(await h.repos.fhirCache.get(h.healthSystemId, "Practitioner", "new")).not.toBeNull();
  });
});

describe("a failure that is not a refusal", () => {
  it("is not remembered: a transient failure is asked again next run", async () => {
    const h = await setup();
    const { client, reads } = stubClient({
      flaky: new AppError("upstream_unavailable", "the server had a bad minute"),
    });

    await resolveReferences(h.ctx, h.repos, h.healthSystemId, [ref("flaky")], client);
    await resolveReferences(h.ctx, h.repos, h.healthSystemId, [ref("flaky")], client);

    expect(reads).toStrictEqual(["flaky", "flaky"]);
  });

  it("lets a rate limit through for the caller's backoff, and remembers nothing", async () => {
    const h = await setup();
    const { client, reads } = stubClient({
      slow: new AppError("rate_limited", "too many requests"),
    });

    await expect(
      resolveReferences(h.ctx, h.repos, h.healthSystemId, [ref("slow")], client),
    ).rejects.toMatchObject({ code: "rate_limited" });
    await expect(
      resolveReferences(h.ctx, h.repos, h.healthSystemId, [ref("slow")], client),
    ).rejects.toMatchObject({ code: "rate_limited" });

    expect(reads).toStrictEqual(["slow", "slow"]);
  });
});
