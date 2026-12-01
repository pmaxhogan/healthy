/**
Cron dispatch.

Three expressions, all UTC (a comment translating any into local time would
disclose where the owner lives, which this repository must not do):

  - `7 * * * *` - hourly. Token keepalive for every connection including
    Google, then the Encounter-only calendar sync. The keepalive runs first on
    purpose: if a grant has died, the sync's own token calls would each discover
    it separately, and the alert is more useful before the sync than during it.
    Then the alert sweep (`sweepAlerts`): anything left waiting for
    the owner that has no alert yet gets one, and an alert whose card could not
    be created is given one. Last, the Google Health metrics
    (`google-health-sync.ts`), when the owner's Google grant includes them:
    after the sweep, because it is the slowest step to fail (a metric's retries
    can take minutes) and the sweep must not wait behind it.
  - `23 2,6,10,14,18,22 * * *` - every four hours. The full-scope refresh of
    the MCP's read cache, then a calendar sync, because the refresh has just
    filled the cache the sync's reference resolution reads from and will
    therefore make almost no upstream requests. Expired cache rows and stale OAuth states are pruned at the end.
  - `CRON_PORTAL_KEEPALIVE` -- every ten minutes. The portal session keepalive: one
    signed-in page load per live portal session, so the portal's idle timeout
    (shorter than an hour) never sees an hour of silence. It never signs in;
    see `portal-keepalive.ts`. Its minutes never coincide with the hourly
    run's. The same tick wakes the Health Connect ingest runner of every
    paired device (`worker/src/hc/store/poke.ts`): a safety net under the
    wake the ingest route does itself, and what notices a changed zone.

### Dead-man switches

Every schedule stamps `cron_heartbeats` when it starts and when it finishes,
and checks every schedule's stamps as it starts (`cron-heartbeat.ts`): one
that has stopped starting, or stopped finishing, opens a `cron_stale` alert.
The ten-minute tick also checks that each paired phone has uploaded within the
`hc_upload_stale_hours` setting (`upload-stale.ts`). What each does and does
not catch is in those modules.

An unrecognised cron string is logged and ignored rather than guessed at: a
schedule added to `wrangler.jsonc` without a branch here is then a visible
no-op instead of a silent one, or worse, an accidental full refresh every
minute.

### Every step on its own

Each step runs in its own `try` (`runStep`), so one that throws -- a D1 error
while the keepalive opens its run row, say -- costs that step and nothing
after it. A step that throws is counted as a failure of the `sync` subject's
pass of the same name (`keepalive`, `calendar`, `refresh`, `alert_sweep`,
`prune`) through the failing-sync machinery in `alerts.ts`, so three of them
over an hour and a half open a card instead of leaving only a log line. The
calendar sync and the full refresh count their own outcomes (`noteRunOutcome`)
when they return, so for them only a throw is counted here, and never twice.
The Google Health step never throws; a read that could not start, or in which
most metrics failed, is counted against the `google` subject's
`google_health` pass.

`handleScheduled` never throws. A cron handler that rejects gets retried by the
platform, and re-running a whole sync because the *log write* at the end failed
would be worse than losing the log line.
*/

import { makeCtx } from "../db/client.ts";
import { makeRepos } from "../db/index.ts";
import { RUN_SUBJECT } from "../db/repos/alerts.ts";
import { pokeIngestRunners } from "../hc/store/poke.ts";
import { errorFields, makeLogger } from "../lib/log.ts";

import { expireMailAlert, noteSyncFailure, noteSyncOk, sweepAlerts } from "./alerts.ts";
import { runCalendarSync } from "./calendar-sync.ts";
import { beginCron, finishCron } from "./cron-heartbeat.ts";
import { runFullRefresh } from "./full-refresh.ts";
import { runGoogleHealthSync } from "./google-health-sync.ts";
import { runTokenKeepalive } from "./keepalive.ts";
import { runPortalKeepalive } from "./portal-keepalive.ts";
import { checkUploadStale } from "./upload-stale.ts";

import type { Ctx } from "../db/client.ts";
import type { Env } from "../env.ts";
import type { SyncCheck } from "./alerts.ts";
import type { CronSchedule } from "./cron-schedules.ts";
import type { SyncDeps } from "./deps.ts";

/** The hourly appointment sync and token keepalive. */
export const CRON_HOURLY = "7 * * * *";
/** The four-hourly full-scope refresh of the MCP read cache. */
export const CRON_FULL_REFRESH = "23 2,6,10,14,18,22 * * *";
/** The portal session keepalive. See `portal-keepalive.ts`. */
export const CRON_PORTAL_KEEPALIVE = "*/10 * * * *";

/** Which heartbeat row each cron expression stamps (`cron-heartbeat.ts`). */
const SCHEDULES: ReadonlyMap<string, CronSchedule> = new Map<string, CronSchedule>([
  [CRON_HOURLY, "hourly"],
  [CRON_FULL_REFRESH, "full_refresh"],
  [CRON_PORTAL_KEEPALIVE, "portal_keepalive"],
]);

/** How long `mcp_audit` rows are kept. The repo's own default; stated for clarity. */
const AUDIT_RETENTION_DAYS = 365;

/** What one invocation's steps share. */
interface CronRun {
  ctx: Ctx;
  cron: string;
  deps: SyncDeps;
  /**
  The `sync` subject's passes failing as this invocation began, read once, so a
  step that works costs a write only when it ends a streak.
  */
  failing: ReadonlySet<string>;
}

/**
Dispatch one scheduled invocation.

`deps` is the test seam; production passes three arguments and nothing else.
*/
export async function handleScheduled(
  env: Env,
  cron: string,
  ectx: ExecutionContext,
  deps: SyncDeps = {},
): Promise<void> {
  const log = makeLogger({ src: "cron" });
  const ctx = makeCtx(env.DB, env, { log });
  log.info("cron.received", { cron });
  const schedule = SCHEDULES.get(cron);
  if (schedule !== undefined) await beginCron(ctx, schedule, deps);
  try {
    switch (cron) {
      case CRON_HOURLY: {
        const run: CronRun = { ctx, cron, deps, failing: await failingSteps(ctx) };
        await runStep(run, "keepalive", () => runTokenKeepalive(ctx, deps));
        await runStep(run, "calendar", () => runCalendarSync(ctx, { trigger: "calendar", deps }), {
          countsItself: true,
        });
        // After the work, so that whatever this hour parked is carded this hour.
        await runStep(run, "alert_sweep", () => sweepAlerts(ctx, deps));
        // Last: see the module comment. It never throws; its outcome is counted
        // against Google by `noteGoogleHealth`.
        await noteGoogleHealth(ctx, await runGoogleHealthSync(ctx, deps), deps);
        return;
      }
      case CRON_FULL_REFRESH: {
        const run: CronRun = { ctx, cron, deps, failing: await failingSteps(ctx) };
        await runStep(run, "refresh", () => runFullRefresh(ctx, { trigger: "full", deps }), {
          countsItself: true,
        });
        await runStep(run, "calendar", () => runCalendarSync(ctx, { trigger: "calendar", deps }), {
          countsItself: true,
        });
        await runStep(run, "alert_sweep", () => sweepAlerts(ctx, deps));
        // Last, and after the work: pruning is housekeeping, and a failure here
        // must not look like a failed sync. It is still a step: a prune that
        // fails every time is retention that has stopped.
        ectx.waitUntil(runStep(run, "prune", () => prune(ctx)));
        return;
      }
      case CRON_PORTAL_KEEPALIVE: {
        // First, and it never throws: a portal that is slow to answer must not
        // delay a phone's queued batches.
        await pokeIngestRunners(ctx);
        // Cheap and never throws: a phone that has stopped uploading, and a mail
        // intake alert that has been quiet for a day.
        await checkUploadStale(ctx, deps);
        await expireMailAlert(ctx, deps);
        await runPortalKeepalive(ctx, deps);
        return;
      }
      default: {
        // See the module comment: never guessed at.
        log.warn("cron.unknown", { cron });
        return;
      }
    }
  } catch (error) {
    log.error("cron.failed", { cron, ...errorFields(error) });
  } finally {
    // Whatever happened above, the invocation got here: it was not cut off.
    // A step that threw is counted by its own streak, not as a silent cron.
    // (The full refresh's prune runs after this, under `waitUntil`.)
    if (schedule !== undefined) await finishCron(ctx, schedule);
  }
}

/** The `sync` subject's failing passes, or none when they cannot be read. */
async function failingSteps(ctx: Ctx): Promise<ReadonlySet<string>> {
  try {
    const rows = await makeRepos(ctx).syncFailures.listForSubject(RUN_SUBJECT);
    return new Set(rows.map((row) => row.check_name));
  } catch (error) {
    ctx.log.warn("cron.failing_unread", errorFields(error));
    return new Set();
  }
}

/**
Run one step; a throw is logged and counted, and never stops the next step.

`countsItself` is for the two runs that record their own outcome (calendar sync,
full refresh): only a throw out of them is counted here. Never throws.
*/
async function runStep(
  run: CronRun,
  check: SyncCheck,
  work: () => Promise<unknown>,
  options: { countsItself?: boolean } = {},
): Promise<void> {
  try {
    await work();
  } catch (error) {
    const code = codeOf(error);
    run.ctx.log.error("cron.step_failed", {
      cron: run.cron,
      step: check,
      errorCode: code,
      ...errorFields(error),
    });
    await noteSyncFailure(run.ctx, "run", check, code, run.deps);
    return;
  }
  if (options.countsItself !== true && run.failing.has(check)) {
    await noteSyncOk(run.ctx, "run", check, run.deps);
  }
}

/**
Count the Google Health read for the failing-sync alert, against Google.

The same line as a full refresh (`alerts.ts`, "Where the line is"): one or two
metrics that fail every time, with the rest fine, are recorded per metric
(`google_health_sync`, and the MCP's `google_health_daily` coverage) and are
not a card; a read that could not start at all (the `*` entry: no token), or
in which more metrics failed than were read, is a failure, with the first
failure's code. A read that was skipped (no grant, no scope) is neither.
Never throws.
*/
export async function noteGoogleHealth(
  ctx: Ctx,
  summary: Awaited<ReturnType<typeof runGoogleHealthSync>>,
  deps: SyncDeps,
): Promise<void> {
  if (summary.skipped !== null) return;
  const failed = summary.errors[0];
  const stopped = summary.errors.some((entry) => entry.type === "*");
  const mostlyFailed = summary.errors.length > summary.synced.length;
  if (failed !== undefined && (stopped || mostlyFailed)) {
    await noteSyncFailure(ctx, "google", "google_health", failed.code, deps);
  } else {
    await noteSyncOk(ctx, "google", "google_health", deps);
  }
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "internal";
}

/**
Retention: expired cache rows, expired OAuth states, year-old audit rows,
expired inbound mail, and portal visits a year past their date.

`mail_inbox` is pruned here as well as from the email handler, because the
handler only runs when mail arrives: a mailbox that goes quiet would otherwise
keep whatever the last message left in it indefinitely.

Each purge is tried on its own, so one table that cannot be pruned does not
stop the others; the first failure is rethrown at the end for `runStep` to
count.
*/
async function prune(ctx: Ctx): Promise<void> {
  const repos = makeRepos(ctx);
  const purges: [string, () => Promise<number>][] = [
    ["cache", () => repos.fhirCache.purgeExpired()],
    ["states", () => repos.oauthStates.purgeExpired()],
    ["audit", () => repos.mcpAudit.prune(AUDIT_RETENTION_DAYS)],
    ["mail", () => repos.mailInbox.purgeExpired(ctx.now())],
    ["visits", () => repos.portalVisits.purgeExpired()],
  ];
  const pruned: Record<string, number> = {};
  let firstFailure: Error | null = null;
  for (const [table, purge] of purges) {
    try {
      pruned[table] = await purge();
    } catch (error) {
      ctx.log.warn("cron.prune_failed", { table, ...errorFields(error) });
      firstFailure ??= error instanceof Error ? error : new Error("prune failed");
    }
  }
  ctx.log.info("cron.pruned", pruned);
  if (firstFailure !== null) throw firstFailure;
}
