// Cron dispatch, the token keepalive, and `refreshConnectionToken`.
//
// `handleScheduled` builds its own `Ctx` from the `Env` it is handed, so these
// tests seed against the real clock -- the same one the handler will read -- and
// place their appointments relative to it.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { AppError } from "../../../src/lib/errors.ts";
import { refreshConnectionToken, runTokenKeepalive } from "../../../src/sync/keepalive.ts";
import {
  CRON_FULL_REFRESH,
  CRON_HOURLY,
  handleScheduled,
  noteGoogleHealth,
} from "../../../src/sync/scheduled.ts";

import {
  clock,
  encounter,
  fhirServer,
  referencePool,
  resetSyncDb,
  searchBundle,
  seedConnectedHealthSystem,
  seedGoogle,
  seedSettings,
  stubUpstreams,
  syncCtx,
  syncEnv,
  syncRepos,
} from "./helpers.ts";

import type { Ctx } from "../../../src/db/client.ts";
import type { FhirServer, Upstreams } from "./helpers.ts";

beforeEach(resetSyncDb);

const HOST = "fhir.a.example.test";

/**
A stand-in ExecutionContext that records what was deferred.

The scheduled handler only uses `waitUntil`, and only for the daily retention
pruning, so collecting the promises is both the whole implementation and the
assertion that the pruning was scheduled at all.
*/
function executionContext(): { ectx: ExecutionContext; deferred: Promise<unknown>[] } {
  const deferred: Promise<unknown>[] = [];
  const ectx = {
    waitUntil: (promise: Promise<unknown>) => {
      deferred.push(promise);
    },
    passThroughOnException: (): void => {
      throw new Error("the scheduled handler does not use passThroughOnException");
    },
    props: {},
  } as unknown as ExecutionContext;
  return { ectx, deferred };
}

interface Harness {
  ctx: Ctx;
  server: FhirServer;
  upstreams: Upstreams;
  healthSystemId: string;
  connectionId: string;
  nowSeconds: number;
}

/** Seeded against the real clock, because `handleScheduled` reads that one. */
async function setup(options: { accessTtlSeconds?: number } = {}): Promise<Harness> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const ctx = syncCtx({ now: () => nowSeconds });
  const seeded = await seedConnectedHealthSystem(ctx, {
    host: HOST,
    ...(options.accessTtlSeconds !== undefined && { accessTtlSeconds: options.accessTtlSeconds }),
  });
  await seedGoogle(ctx);
  await seedSettings(ctx);

  const server = fhirServer({ resources: referencePool() });
  server.encounters = searchBundle([
    encounter({ id: "enc-1", start: new Date((nowSeconds + 7 * 86_400) * 1000).toISOString() }),
  ]);
  const upstreams = stubUpstreams({ [HOST]: server });
  return { ctx, server, upstreams, nowSeconds, ...seeded };
}

describe("handleScheduled", () => {
  it("runs the keepalive and then the calendar sync on the hourly cron", async () => {
    const h = await setup();

    await handleScheduled(syncEnv(), CRON_HOURLY, executionContext().ectx, h.upstreams.deps);

    const runs = await syncRepos(h.ctx).runLog.listRecent();
    // Newest first: the calendar sync follows the keepalive.
    expect(runs.map((run) => run.kind)).toStrictEqual(["calendar", "refresh"]);
    expect(runs.every((run) => run.ok === true)).toBe(true);
    expect(h.upstreams.calendar.events()).toHaveLength(1);
  });

  it("runs the full refresh and then a calendar sync on the daily cron", async () => {
    const h = await setup();
    const context = executionContext();

    await handleScheduled(syncEnv(), CRON_FULL_REFRESH, context.ectx, h.upstreams.deps);

    const runs = await syncRepos(h.ctx).runLog.listRecent();
    expect(runs.map((run) => run.kind)).toStrictEqual(["calendar", "full"]);
    expect(h.upstreams.calendar.events()).toHaveLength(1);
    // Retention pruning is deferred, and only on the daily cron.
    expect(context.deferred).toHaveLength(1);
    await expect(Promise.all(context.deferred)).resolves.toHaveLength(1);
  });

  it("defers nothing on the hourly cron", async () => {
    const h = await setup();
    const context = executionContext();

    await handleScheduled(syncEnv(), CRON_HOURLY, context.ectx, h.upstreams.deps);

    expect(context.deferred).toStrictEqual([]);
  });

  it("logs and ignores a cron nobody wired up", async () => {
    // A schedule added to wrangler.jsonc with no branch here must be a visible
    // no-op, never a guess at which job was meant.
    const h = await setup();

    await handleScheduled(syncEnv(), "*/5 * * * *", executionContext().ectx, h.upstreams.deps);

    await expect(syncRepos(h.ctx).runLog.listRecent()).resolves.toStrictEqual([]);
    expect(h.server.searchCalls).toBe(0);
  });

  it("never throws, whatever the upstreams do", async () => {
    const h = await setup();
    h.server.encounterStatus = 500;

    await expect(
      handleScheduled(syncEnv(), CRON_HOURLY, executionContext().ectx, h.upstreams.deps),
    ).resolves.toBeUndefined();

    const runs = await syncRepos(h.ctx).runLog.listRecent({ kind: "calendar" });
    expect(runs[0]?.ok).toBe(false);
  });
});

async function streaks(): Promise<{ subject: string; check_name: string; failures: number }[]> {
  const { results } = await env.DB.prepare(
    "SELECT subject, check_name, failures FROM sync_failures ORDER BY subject, check_name",
  ).all<{ subject: string; check_name: string; failures: number }>();
  return results;
}

describe("handleScheduled, one step at a time", () => {
  it("runs the steps after one that throws, and counts the ones that threw", async () => {
    const h = await setup();
    // The sweep's own evidence that it ran: the Google grant needs reauth.
    await env.DB.prepare("UPDATE google_account SET status = 'needs_reauth'").run();
    // Neither the keepalive nor the calendar sync can open its run row.
    await env.DB.prepare("ALTER TABLE run_log RENAME TO run_log_hidden").run();
    try {
      await expect(
        handleScheduled(syncEnv(), CRON_HOURLY, executionContext().ectx, h.upstreams.deps),
      ).resolves.toBeUndefined();
    } finally {
      await env.DB.prepare("ALTER TABLE run_log_hidden RENAME TO run_log").run();
    }

    expect(await streaks()).toStrictEqual([
      { subject: "sync", check_name: "calendar", failures: 1 },
      { subject: "sync", check_name: "keepalive", failures: 1 },
    ]);
    // The sweep still ran after both.
    await expect(syncRepos(h.ctx).alerts.listOpen()).resolves.toMatchObject([
      { kind: "reconnect", subject: "google" },
    ]);
  });

  it("ends a step's streak on the next run in which it works", async () => {
    const h = await setup();
    await syncRepos(h.ctx).syncFailures.fail("sync", "keepalive", "internal");
    await syncRepos(h.ctx).syncFailures.fail("sync", "alert_sweep", "internal");

    await handleScheduled(syncEnv(), CRON_HOURLY, executionContext().ectx, h.upstreams.deps);

    expect(await streaks()).toStrictEqual([]);
  });

  it("prunes every table it can, and counts a prune that failed", async () => {
    const h = await setup();
    await env.DB.prepare(
      `INSERT INTO oauth_states (state, kind, code_verifier_enc, created_at, expires_at)
       VALUES ('expired-state', 'google', 'not-a-verifier', 0, 1)`,
    ).run();
    await env.DB.prepare("ALTER TABLE mcp_audit RENAME TO mcp_audit_hidden").run();
    const context = executionContext();
    try {
      await handleScheduled(syncEnv(), CRON_FULL_REFRESH, context.ectx, h.upstreams.deps);
      expect(context.deferred).toHaveLength(1);
      await Promise.all(context.deferred);
    } finally {
      await env.DB.prepare("ALTER TABLE mcp_audit_hidden RENAME TO mcp_audit").run();
    }

    // The audit table could not be pruned; the states after it still were.
    const states = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_states").first<{
      n: number;
    }>();
    expect(states?.n).toBe(0);
    expect(await streaks()).toStrictEqual([{ subject: "sync", check_name: "prune", failures: 1 }]);
  });
});

/** A Google Health read summary with this many metrics read and these failures. */
const read = (synced: number, errors: { type: string; code: string }[]) => ({
  skipped: null,
  synced: Array.from({ length: synced }, (_, index) => `Type${String(index)}`),
  written: 0,
  removed: 0,
  errors,
});

describe("the Google Health read, as the failing-sync alert counts it", () => {
  it("does not count one metric that fails while the rest are read", async () => {
    const ctx = syncCtx({ now: clock().now });
    await noteGoogleHealth(
      ctx,
      read(6, [{ type: "DailyVo2Max", code: "upstream_unavailable" }]),
      {},
    );
    expect(await streaks()).toStrictEqual([]);
  });

  it("counts a read in which most metrics failed, or that could not start", async () => {
    const ctx = syncCtx({ now: clock().now });
    const failing = [
      { type: "A", code: "upstream_unavailable" },
      { type: "B", code: "upstream_unavailable" },
    ];
    await noteGoogleHealth(ctx, read(1, failing), {});
    await noteGoogleHealth(ctx, read(0, [{ type: "*", code: "upstream_error" }]), {});
    expect(await streaks()).toStrictEqual([
      { subject: "google", check_name: "google_health", failures: 2 },
    ]);

    await noteGoogleHealth(ctx, read(7, []), {});
    expect(await streaks()).toStrictEqual([]);
  });
});

describe("the run row of a run that failed", () => {
  it("says which health system failed, by id and code, and which failed for Google", async () => {
    // A token inside the refresh skew, so the keepalive has to reach the endpoint.
    const h = await setup({ accessTtlSeconds: 60 });
    h.server.tokenStatus = 500;
    await env.DB.prepare("UPDATE google_account SET status = 'disconnected'").run();

    await runTokenKeepalive(h.ctx, h.upstreams.deps);

    const row = await env.DB.prepare(
      "SELECT summary_json FROM run_log WHERE kind = 'refresh' ORDER BY started_at DESC LIMIT 1",
    ).first<{ summary_json: string }>();
    const summary = JSON.parse(row?.summary_json ?? "{}") as {
      errors: string[];
      errorSubjects: { subject: string; code: string }[];
    };
    expect(summary.errorSubjects).toHaveLength(2);
    expect(summary.errorSubjects[0]?.subject).toBe(`health_system:${h.healthSystemId}`);
    expect(summary.errorSubjects[1]?.subject).toBe("google");
    expect(summary.errorSubjects.map((entry) => entry.code)).toStrictEqual(summary.errors);
  });
});

describe("runTokenKeepalive", () => {
  it("costs nothing when the tokens are comfortably valid", async () => {
    const h = await setup();

    const summary = await runTokenKeepalive(h.ctx, h.upstreams.deps);

    expect(summary.healthSystems).toBe(1);
    expect(summary.errors).toStrictEqual([]);
    expect(h.server.tokenCalls).toBe(0);
    expect(h.upstreams.googleRefreshes).toBe(0);
  });

  it("refreshes a token that is inside the skew", async () => {
    // Five minutes is the skew, so a token with a minute left is already dead as
    // far as a sync run that is about to page through a search is concerned.
    const h = await setup({ accessTtlSeconds: 60 });

    await runTokenKeepalive(h.ctx, h.upstreams.deps);

    expect(h.server.tokenCalls).toBe(1);
    const secrets = await syncRepos(h.ctx).connections.getSecrets(h.connectionId);
    expect(secrets?.accessToken).toBe("refreshed-access-token");
  });

  it("keeps the Google grant alive too", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const ctx = syncCtx({ now: () => nowSeconds });
    await seedConnectedHealthSystem(ctx, { host: HOST });
    await seedGoogle(ctx, 60);
    await seedSettings(ctx);
    const upstreams = stubUpstreams({ [HOST]: fhirServer() });

    const summary = await runTokenKeepalive(ctx, upstreams.deps);

    expect(upstreams.googleRefreshes).toBe(1);
    expect(summary.errors).toStrictEqual([]);
  });

  it("reports a broken connection without failing the others", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const ctx = syncCtx({ now: () => nowSeconds });
    const a = await seedConnectedHealthSystem(ctx, {
      host: HOST,
      displayName: "A Example Health",
      accessTtlSeconds: 60,
    });
    const b = await seedConnectedHealthSystem(ctx, {
      host: "fhir.b.example.test",
      displayName: "B Example Health",
    });
    await seedGoogle(ctx);
    await seedSettings(ctx);
    const serverA = fhirServer({ tokenInvalidGrant: true });
    const upstreams = stubUpstreams({
      [HOST]: serverA,
      "fhir.b.example.test": fhirServer(),
    });

    const summary = await runTokenKeepalive(ctx, upstreams.deps);

    expect(summary.errors).toStrictEqual([
      { healthSystemId: a.healthSystemId, code: "needs_reauth" },
    ]);
    await expect(syncRepos(ctx).connections.get(b.connectionId)).resolves.toMatchObject({
      status: "connected",
    });
    await expect(syncRepos(ctx).alerts.listOpen()).resolves.toMatchObject([
      { subject: `health_system:${a.healthSystemId}` },
    ]);
  });

  it("reports a disconnected Google account as an error, not a throw", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const ctx = syncCtx({ now: () => nowSeconds });
    await seedConnectedHealthSystem(ctx, { host: HOST });
    await seedSettings(ctx);
    const upstreams = stubUpstreams({ [HOST]: fhirServer() });

    const summary = await runTokenKeepalive(ctx, upstreams.deps);

    expect(summary.errors).toStrictEqual([{ healthSystemId: "google", code: "not_connected" }]);
  });
});

describe("refreshConnectionToken", () => {
  it("reports the status and expiry without refreshing a valid token", async () => {
    const h = await setup();
    const time = clock(h.nowSeconds);

    const result = await refreshConnectionToken(h.ctx, h.healthSystemId, {
      deps: h.upstreams.deps,
    });

    expect(result.status).toBe("connected");
    expect(result.accessExpiresAt).toBe(new Date((time.now() + 3600) * 1000).toISOString());
    expect(h.server.tokenCalls).toBe(0);
  });

  it("refreshes when asked to, whatever the stored expiry says", async () => {
    // The admin button has to be able to prove a refresh works, not just that a
    // cached token has not expired yet.
    const h = await setup();

    await refreshConnectionToken(h.ctx, h.healthSystemId, { force: true, deps: h.upstreams.deps });

    expect(h.server.tokenCalls).toBe(1);
    const secrets = await syncRepos(h.ctx).connections.getSecrets(h.connectionId);
    expect(secrets?.refreshToken).toBe("refreshed-refresh-token");
  });

  it("writes a run_log row of kind refresh either way", async () => {
    const h = await setup();

    await refreshConnectionToken(h.ctx, h.healthSystemId, { deps: h.upstreams.deps });

    await expect(syncRepos(h.ctx).runLog.listRecent()).resolves.toMatchObject([
      { kind: "refresh", ok: true },
    ]);
  });

  it("throws on failure, and still records the run", async () => {
    // Unlike the two sync entry points: this one is driven by a button that has
    // to show the owner what went wrong.
    const h = await setup({ accessTtlSeconds: 60 });
    h.server.tokenInvalidGrant = true;

    await expect(
      refreshConnectionToken(h.ctx, h.healthSystemId, { deps: h.upstreams.deps }),
    ).rejects.toBeInstanceOf(AppError);

    const runs = await syncRepos(h.ctx).runLog.listRecent();
    expect(runs[0]).toMatchObject({ kind: "refresh", ok: false });
    expect(runs[0]?.summary.errors).toStrictEqual(["needs_reauth"]);
    await expect(syncRepos(h.ctx).connections.get(h.connectionId)).resolves.toMatchObject({
      status: "needs_reauth",
    });
  });

  it("refuses a health system that does not exist", async () => {
    const h = await setup();

    await expect(
      refreshConnectionToken(h.ctx, "no-such-health_system", { deps: h.upstreams.deps }),
    ).rejects.toThrow();
  });
});
