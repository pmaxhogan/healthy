// The cron dead-man switch: heartbeats stamped per schedule, and a `cron_stale`
// alert for one that stops starting or finishing. Real workerd, real D1, the
// Trello stub from `helpers.ts`.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import {
  beginCron,
  checkCronsFromRequest,
  finishCron,
  resetCronRequestCheck,
} from "../../../src/sync/cron-heartbeat.ts";
import { CRON_STALE_SECONDS } from "../../../src/sync/cron-schedules.ts";
import {
  CRON_HOURLY,
  CRON_PORTAL_KEEPALIVE,
  handleScheduled,
} from "../../../src/sync/scheduled.ts";

import { clock, resetSyncDb, stubUpstreams, syncCtx, syncEnv, syncRepos } from "./helpers.ts";

beforeEach(async () => {
  await resetSyncDb();
  await env.DB.prepare("DELETE FROM cron_heartbeats").run();
  resetCronRequestCheck();
});

const HOUR = 3600;

function harness() {
  const time = clock();
  const ctx = syncCtx({ now: time.now, trello: true });
  const upstreams = stubUpstreams({});
  return { time, ctx, upstreams, deps: upstreams.deps };
}

/** A full run of one schedule: started and finished at the current instant. */
async function ran(
  h: ReturnType<typeof harness>,
  schedule: "hourly" | "full_refresh" | "portal_keepalive",
) {
  await beginCron(h.ctx, schedule, h.deps);
  await finishCron(h.ctx, schedule);
}

describe("cron heartbeats", () => {
  it("opens nothing for a schedule it has never seen, nor for one back after an outage", async () => {
    const h = harness();
    await ran(h, "portal_keepalive");
    h.time.advance(10 * HOUR);
    await ran(h, "portal_keepalive");

    await expect(syncRepos(h.ctx).alerts.listOpen()).resolves.toStrictEqual([]);
  });

  it("is noticed by another schedule once it has stopped starting, and opens once", async () => {
    const h = harness();
    await ran(h, "hourly");
    h.time.advance(CRON_STALE_SECONDS.hourly + 60);

    await ran(h, "portal_keepalive");
    await ran(h, "portal_keepalive");

    await expect(syncRepos(h.ctx).alerts.listOpen()).resolves.toMatchObject([
      { kind: "cron_stale", subject: "cron:hourly", reason_code: "cron_not_firing" },
    ]);
    expect(h.upstreams.trelloCards).toHaveLength(1);
    const card = h.upstreams.trelloCards[0];
    expect(card?.name).toBe("Healthy's hourly sync has stopped running");
    expect(card?.desc).toContain("has not started for more than 3 hours");
  });

  it("reports a schedule that starts but never finishes, and closes when it does", async () => {
    const h = harness();
    await ran(h, "hourly");
    // Every later run is cut off before it finishes.
    for (let hour = 1; hour <= 4; hour++) {
      h.time.advance(HOUR);
      await beginCron(h.ctx, "hourly", h.deps);
    }

    const repos = syncRepos(h.ctx);
    await expect(repos.alerts.listOpen()).resolves.toMatchObject([
      { kind: "cron_stale", subject: "cron:hourly", reason_code: "cron_not_finishing" },
    ]);
    expect(h.upstreams.trelloCards[0]?.name).toBe("Healthy's hourly sync keeps being cut off");

    await finishCron(h.ctx, "hourly");
    h.time.advance(600);
    await ran(h, "portal_keepalive");

    await expect(repos.alerts.listOpen()).resolves.toStrictEqual([]);
    expect(h.upstreams.trelloCalls.some((call) => call.method === "PUT")).toBe(true);
  });

  it("checks from a request at most once per isolate every ten minutes", async () => {
    const h = harness();
    await ran(h, "full_refresh");
    h.time.advance(CRON_STALE_SECONDS.full_refresh + 60);

    await checkCronsFromRequest(h.ctx, h.deps, 1_000_000);
    await expect(syncRepos(h.ctx).alerts.listOpen()).resolves.toMatchObject([
      { kind: "cron_stale", subject: "cron:full_refresh" },
    ]);

    // Fresh again, but the next request inside the window does not look.
    await ran(h, "full_refresh");
    await syncRepos(h.ctx).alerts.resolve("cron:full_refresh");
    h.time.advance(CRON_STALE_SECONDS.full_refresh + 60);
    await checkCronsFromRequest(h.ctx, h.deps, 1_000_000 + 60_000);
    await expect(syncRepos(h.ctx).alerts.listOpen()).resolves.toStrictEqual([]);

    await checkCronsFromRequest(h.ctx, h.deps, 1_000_000 + 11 * 60_000);
    await expect(syncRepos(h.ctx).alerts.listOpen()).resolves.toHaveLength(1);
  });

  it("is stamped by handleScheduled at the start and at the end of a run", async () => {
    const upstreams = stubUpstreams({});
    const ectx = {
      waitUntil: (promise: Promise<unknown>) => {
        void promise;
      },
      props: {},
    } as unknown as ExecutionContext;

    await handleScheduled(syncEnv(), CRON_PORTAL_KEEPALIVE, ectx, upstreams.deps);
    await handleScheduled(syncEnv(), CRON_HOURLY, ectx, upstreams.deps);

    const rows = await syncRepos(syncCtx()).cronHeartbeats.list();
    expect(new Set(rows.map((row) => row.schedule))).toStrictEqual(
      new Set(["hourly", "portal_keepalive"]),
    );
    for (const row of rows) {
      expect(row.finished_at).not.toBeNull();
      expect(row.finished_at ?? 0).toBeGreaterThanOrEqual(row.started_at);
    }
  });

  it("counts a run whose steps threw as finished: it was not cut off", async () => {
    const upstreams = stubUpstreams({});
    const ectx = {
      waitUntil: (promise: Promise<unknown>) => {
        void promise;
      },
      props: {},
    } as unknown as ExecutionContext;
    await env.DB.prepare("ALTER TABLE run_log RENAME TO run_log_hidden").run();
    try {
      for (let run = 0; run < 3; run++) {
        await handleScheduled(syncEnv(), CRON_HOURLY, ectx, upstreams.deps);
      }
    } finally {
      await env.DB.prepare("ALTER TABLE run_log_hidden RENAME TO run_log").run();
    }

    const [row] = await syncRepos(syncCtx()).cronHeartbeats.list();
    expect(row).toMatchObject({ schedule: "hourly", unfinished_starts: 0 });
    await expect(syncRepos(syncCtx()).alerts.listOpen()).resolves.toStrictEqual([]);
  });

  it("never throws, even with no table to write to", async () => {
    const h = harness();
    await env.DB.prepare("ALTER TABLE cron_heartbeats RENAME TO cron_heartbeats_hidden").run();
    try {
      await expect(beginCron(h.ctx, "hourly", h.deps)).resolves.toBeUndefined();
      await expect(finishCron(h.ctx, "hourly")).resolves.toBeUndefined();
      await expect(checkCronsFromRequest(h.ctx, h.deps, 5_000_000)).resolves.toBeUndefined();
    } finally {
      await env.DB.prepare("ALTER TABLE cron_heartbeats_hidden RENAME TO cron_heartbeats").run();
    }
  });
});
