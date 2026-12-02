/**
The Durable Object that actually finishes a manual full refresh.

### Why this exists

`POST /api/health-systems/:id/full-refresh` answers 202 and used to hand the whole
refresh to `ctx.waitUntil`. Work in `waitUntil` is cancelled about thirty seconds
after the response is written -- mid-`await`, with the invocation still reported
as `ok` -- so a health system whose record takes longer than that got half a cache, no
`last_full_refresh_at`, and a `run_log` row left open forever. Nothing inside a
cancelled invocation can clean up after itself: there is no `catch`, no `finally`
and no alarm, because there is no isolate.

An alarm is the way out. The route stores a job here and returns; the alarm runs
in its *own* invocation, does one budgeted chunk of the refresh, and re-arms
itself while there is more to do. Each chunk gets a fresh thirty seconds and we
only ever ask it for twenty, so no single invocation is ever near the edge.

Two properties this leans on, and both are why it is a Durable Object rather than
a self-`fetch`: the job is durable, so a chunk that dies is retried rather than
lost, and reaching it needs no HTTP and therefore no second front door past
Cloudflare Access.

### One object per health system

The object is addressed by health system id, so two health systems refresh independently
and pressing the button twice for the *same* health system is a no-op rather than two
interleaved refreshes of one record. `start` says which happened.

Nothing personal is stored: a job is health system ids, a run id, counts and Epic
codes. Same rule as the run log, for the same reason.

### The second kind of job: a calendar sync asked for over MCP

The MCP tool `sync_health_systems` can ask for the ordinary sync (the hourly
run, narrowed to some health systems) or for the patient-portal pass alone.
Neither can run where the tool runs: a tool call is answered from a Durable
Object session or from an admin request, and the sync must outlive both. So
it is queued here as a `calendar` job on one object of its own, addressed by
`CALENDAR_SYNC_OBJECT` rather than by a health system id: **one** job for the
whole selection, because the calendar run decides which copy of a visit two
organisations both list gets the event, and it can only decide that inside
one run (see `runPortalPass`). One alarm runs `runCalendarSync` once.

It is always run with `signInWaitSeconds: 0`, so the portal pass uses a
session that is already live and **never signs in**: a dead session is
recorded as `portal_session_expired` and costs no attempt and no emailed
code. It never passes `force`, so a rate-limit backoff still holds.

`busy()` is what lets the tool report a job in flight without starting one.

### A job that stops making progress

A stored job is what makes `start` answer `started: false`, so a job that
nothing will ever finish would make the Refresh button and the MCP tool say
"already running" for ever. Two rules keep that from happening.

  - **Every chunk is counted before it runs** (`failures`, written with the
    job), so an invocation that throws or is killed outright still leaves a
    count behind. A chunk that throws is caught here and re-armed with a
    growing delay; after `MAX_FAILED_CHUNKS` the job is dropped and its run
    is closed as failed (`refresh_gave_up`). There is no unbounded retry and
    no reliance on the platform's own alarm retries, which give up silently
    after six.
  - **A job not touched for `JOB_STALE_SECONDS` is abandoned.** Every alarm
    stamps `touchedAt`; a job whose stamp is that old has no alarm driving it
    (the alarm retries above all fall well inside the window), so `start`
    clears it and records a failed run (`refresh_abandoned`) before queueing
    the new one. `busy()` only reads: it reports such a job as not running
    and leaves the clean-up to the next `start`.
*/

import { DurableObject } from "cloudflare:workers";

import { makeCtx } from "../db/client.ts";
import { errorFields, makeLogger } from "../lib/log.ts";
import { nowSeconds } from "../lib/time.ts";

import { noteRunOutcome } from "./alerts.ts";
import { runCalendarSync } from "./calendar-sync.ts";
import { CHUNK_BUDGET_MS, runFullRefreshChunk } from "./full-refresh.ts";
import { abandon, recordFailedRun } from "./run.ts";

import type { Ctx } from "../db/client.ts";
import type { Env } from "../env.ts";
import type { RefreshJob } from "./full-refresh.ts";
import type { RunStateSnapshot } from "./run.ts";

/** The single storage key. One object holds at most one job; see the header. */
const JOB_KEY = "job";

/**
A backstop against a *stuck* alarm, not a ceiling on how much a refresh may
fetch.

`runFullRefreshChunk` guarantees forward progress every chunk it is handed --
`fhirSyncState.record` stamps every (health system, resource type) pair it attempts
as done for the cycle, on failure exactly as on success, so a chunk that does
not finish the whole job still shrinks what is left of it. A record with an
unusually large history (or, now that FHIR search paging has no page cap
either, an unusually large single resource type) legitimately needs more
chunks, and that is not a reason to stop: it is exactly what re-arming the
alarm is for. This number exists only so that a *bug* which somehow broke that
guarantee -- a chunk that spins without ever calling `record` -- eventually
stops re-arming a Durable Object forever rather than running up Cloudflare
billing unnoticed. At twenty seconds a chunk, reaching it is many hours away.
*/
const MAX_CHUNKS = 2000;

/**
The name of the one object that runs calendar syncs asked for over MCP.

Not a health system id and never mistakable for one: an id this app mints
has no hyphen in it.
*/
const CALENDAR_SYNC_OBJECT = "mcp-calendar-sync";

/**
How long a stored job may go untouched before it is treated as abandoned.

Thirty minutes. Every alarm that runs the job stamps it, and the longest an
alarm can hold a job without stamping it again is one invocation, which the
platform cuts off at fifteen minutes. The retries below this file's own catch
are at most eight minutes apart, and the platform's own alarm retries (six, from
two seconds, doubling) are spent within about two. So a job this old has
nothing left that will ever run it. It is also `STALE_RUN_SECONDS`, the age at
which the run row the job holds is swept as aborted, so the two give up on the
same clock.
*/
export const JOB_STALE_SECONDS = 30 * 60;

/**
Consecutive chunks that may fail (throw, or die without returning) before the
job is dropped and its run closed as failed. Five tries over about a quarter
of an hour (30 s, then doubling to 8 min) rides out a blip in D1 or the
network; a fault that outlasts that is
one the run row and the failing-sync alert should report, not one to retry.
*/
export const MAX_FAILED_CHUNKS = 5;

/** The delay before retrying a failed chunk, doubled after each failure. */
const RETRY_BASE_MS = 30_000;

/** A job plus how many chunks it has already had. */
interface StoredJob extends RefreshJob {
  chunks: number;
  /**
  Present on a calendar sync job; absent on a full refresh, which is every job
  stored before this field existed.
  */
  calendar?: { portalOnly: boolean };
  /**
  Unix second the job was queued or an alarm last ran it. Absent on a job stored
  before this field existed, for which `cycleStartedAt` stands in.
  */
  touchedAt?: number;
  /**
  Chunks counted as started and not (yet) seen to return, in a row. Written
  before each chunk runs and reset after one that returns. Absent means none.
  */
  failures?: number;
}

/** Whether a stored job has gone untouched long enough to be abandoned. */
function isAbandoned(job: StoredJob, now: number): boolean {
  return now - (job.touchedAt ?? job.cycleStartedAt) >= JOB_STALE_SECONDS;
}

/** What `start` tells the caller. False means one was already in flight. */
export interface RefreshStarted {
  started: boolean;
}

export class FullRefreshRunner extends DurableObject<Env> {
  /**
  The calendar job: one run, at most once.

  `runCalendarSync` never throws and writes its own run row. The job is kept
  while it runs, which is what makes `busy()` true for its length, and marked
  before the run starts: an alarm the platform delivers again, because the
  invocation that held the run died, finds the mark and drops the job instead
  of running the sync a second time. The run row that invocation left open is
  closed by the sweep at the head of the next run.
  */
  private async runCalendarJob(job: StoredJob, portalOnly: boolean): Promise<void> {
    const log = makeLogger({ src: "sync.requested" });
    if (job.chunks > 0) {
      await this.ctx.storage.delete(JOB_KEY);
      log.warn("sync.requested.abandoned", { healthSystems: job.pending.length });
      return;
    }
    await this.ctx.storage.put<StoredJob>(JOB_KEY, { ...job, chunks: 1, touchedAt: nowSeconds() });
    const ctx: Ctx = makeCtx(this.env.DB, this.env, { log });
    try {
      const summary = await runCalendarSync(ctx, {
        healthSystemIds: [...job.pending],
        trigger: "manual",
        portalOnly,
        // Zero: use a live portal session or none. See the header.
        signInWaitSeconds: 0,
      });
      log.info("sync.requested.done", {
        healthSystems: job.pending.length,
        portalOnly,
        errors: summary.errors.length,
        portalErrors: summary.portalErrors.length,
        backedOff: summary.backedOff,
      });
    } finally {
      await this.ctx.storage.delete(JOB_KEY);
    }
  }

  /**
  True when a job is stored and still alive. An abandoned one is cleared here,
  its alarm with it, and its run recorded as failed; see the header.
  */
  private async hasLiveJob(): Promise<boolean> {
    const job = await this.ctx.storage.get<StoredJob>(JOB_KEY);
    if (job === undefined) return false;
    if (!isAbandoned(job, nowSeconds())) return true;
    await this.ctx.storage.delete(JOB_KEY);
    await this.ctx.storage.deleteAlarm();
    const log = makeLogger({ src: job.calendar === undefined ? "refresh" : "sync.requested" });
    log.warn("refresh.job_abandoned", {
      calendar: job.calendar !== undefined,
      chunks: job.chunks,
      failures: job.failures ?? 0,
    });
    await closeAsFailed(makeCtx(this.env.DB, this.env, { log }), job, "refresh_abandoned");
    return false;
  }

  /**
  Queue a refresh for this object's health system and return.

  Fast by construction -- a storage write and an alarm -- so the route can await
  it and still answer 202 well inside any deadline.
  */
  async start(healthSystemIds: readonly string[]): Promise<RefreshStarted> {
    if (await this.hasLiveJob()) return { started: false };
    await this.ctx.storage.put<StoredJob>(JOB_KEY, {
      pending: [...healthSystemIds],
      cycleStartedAt: nowSeconds(),
      runId: null,
      state: null,
      chunks: 0,
      touchedAt: nowSeconds(),
    });
    await this.ctx.storage.setAlarm(Date.now());
    return { started: true };
  }

  /**
  Queue one calendar sync over `healthSystemIds` and return.

  `started: false` means a job is already stored on this object. See the
  header for why this is one job and not one per health system.
  */
  async startCalendar(
    healthSystemIds: readonly string[],
    options: { portalOnly: boolean },
  ): Promise<RefreshStarted> {
    if (await this.hasLiveJob()) return { started: false };
    await this.ctx.storage.put<StoredJob>(JOB_KEY, {
      pending: [...healthSystemIds],
      cycleStartedAt: nowSeconds(),
      runId: null,
      state: null,
      chunks: 0,
      calendar: { portalOnly: options.portalOnly },
      touchedAt: nowSeconds(),
    });
    await this.ctx.storage.setAlarm(Date.now());
    return { started: true };
  }

  /**
  Whether a job is stored on this object: queued, running or waiting to re-arm.

  A job abandoned past `JOB_STALE_SECONDS` is not running, and says so. Read
  only: the clean-up (and the failed run it records) is the next `start`'s.
  */
  async busy(): Promise<boolean> {
    const job = await this.ctx.storage.get<StoredJob>(JOB_KEY);
    return job !== undefined && !isAbandoned(job, nowSeconds());
  }

  /**
  One chunk, then either re-arm or finish.

  The chunk is counted before it runs and caught when it throws: see "A job
  that stops making progress" in the header. Only a throw from this object's
  own storage escapes, and the platform's retry of that alarm finds the count
  already written.
  */
  override async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<StoredJob>(JOB_KEY);
    if (job === undefined) return;
    if (job.calendar !== undefined) {
      await this.runCalendarJob(job, job.calendar.portalOnly);
      return;
    }
    const log = makeLogger({ src: "refresh" });
    const ctx: Ctx = makeCtx(this.env.DB, this.env, { log });
    const chunks = job.chunks + 1;
    const failures = job.failures ?? 0;

    if (failures >= MAX_FAILED_CHUNKS) {
      await this.ctx.storage.delete(JOB_KEY);
      log.error("refresh.gave_up", { chunks, failures });
      await closeAsFailed(ctx, job, "refresh_gave_up");
      return;
    }
    // Written down BEFORE the chunk: an invocation that is killed outright never
    // reaches the catch below, and the only trace it can leave is one made first.
    const started: StoredJob = { ...job, failures: failures + 1, touchedAt: nowSeconds() };
    await this.ctx.storage.put<StoredJob>(JOB_KEY, started);

    let result: Awaited<ReturnType<typeof runFullRefreshChunk>>;
    try {
      result = await runFullRefreshChunk(ctx, {
        trigger: "full",
        budgetMs: CHUNK_BUDGET_MS,
        job: {
          pending: job.pending,
          cycleStartedAt: job.cycleStartedAt,
          runId: job.runId,
          state: job.state,
        },
      });
    } catch (error) {
      // A run that cannot even open or close its row (D1 down, say). Retried on
      // a growing delay, at most `MAX_FAILED_CHUNKS` times; the count is
      // already stored.
      const delayMs = RETRY_BASE_MS * 2 ** failures;
      log.warn("refresh.chunk_failed", {
        chunks,
        failures: started.failures,
        delayMs,
        ...errorFields(error),
      });
      // A `start` that found this job abandoned may have cleared it meanwhile.
      if ((await this.ctx.storage.get<StoredJob>(JOB_KEY)) === undefined) return;
      await this.ctx.storage.setAlarm(Date.now() + delayMs);
      return;
    }
    if ((await this.ctx.storage.get<StoredJob>(JOB_KEY)) === undefined) return;

    if (result.job === null) {
      await this.ctx.storage.delete(JOB_KEY);
      log.info("refresh.chunks_done", { chunks, resources: result.summary.resourcesCached });
      return;
    }

    if (chunks >= MAX_CHUNKS) {
      await this.ctx.storage.delete(JOB_KEY);
      log.warn("refresh.chunk_limit", { chunks, pending: result.job.pending.length });
      if (result.job.runId !== null && result.job.state !== null) {
        await closeGivenUp(ctx, result.job.runId, result.job.state);
      }
      return;
    }

    await this.ctx.storage.put<StoredJob>(JOB_KEY, {
      ...result.job,
      chunks,
      failures: 0,
      touchedAt: nowSeconds(),
    });
    await this.ctx.storage.setAlarm(Date.now());
    log.info("refresh.chunk", { chunks, pending: result.job.pending.length });
  }
}

/** Closing the row must not turn a bounded refresh into a retried alarm. */
async function closeGivenUp(ctx: Ctx, runId: string, state: RunStateSnapshot): Promise<void> {
  try {
    await abandon(ctx, runId, state, "chunk_limit");
  } catch (error) {
    ctx.log.warn("refresh.chunk_limit_close_failed", errorFields(error));
  }
}

/**
Record a job that will not be finished: its open run row closed with `code`,
or a new failed row when it never opened one, and the run counted as failed
for the failing-sync alert. Never throws -- D1 may well be what is down, and
the job is already gone either way.
*/
async function closeAsFailed(ctx: Ctx, job: StoredJob, code: string): Promise<void> {
  const errors = [{ healthSystemId: "", code }];
  try {
    if (job.runId === null || job.state === null) {
      await recordFailedRun(ctx, job.calendar === undefined ? "full" : "manual", code);
    } else {
      await abandon(ctx, job.runId, job.state, code);
    }
  } catch (error) {
    ctx.log.warn("refresh.close_failed", { errorCode: code, ...errorFields(error) });
  }
  await noteRunOutcome(ctx, job.calendar === undefined ? "refresh" : "calendar", errors);
}

/**
Hand one health system's full refresh to its runner.

This is what the admin API calls. It is not `runFullRefresh`: it returns as soon
as the job is durable, and the refresh itself happens in alarm invocations that
outlive the request by minutes if it needs them.
*/
export async function startFullRefresh(
  ctx: Ctx,
  options: { healthSystemId: string },
): Promise<RefreshStarted> {
  const stub = ctx.env.FULL_REFRESH.getByName(options.healthSystemId);
  return stub.start([options.healthSystemId]);
}

/** Whether a full refresh is queued or running for one health system. */
export async function fullRefreshBusy(
  ctx: Ctx,
  options: { healthSystemId: string },
): Promise<boolean> {
  return ctx.env.FULL_REFRESH.getByName(options.healthSystemId).busy();
}

/**
Queue one calendar sync over some health systems, on the object that runs
them one at a time. See the header: it never signs in to a portal.

`portalOnly` skips every FHIR search and runs the patient-portal pass alone.
*/
export async function startCalendarSync(
  ctx: Ctx,
  options: { healthSystemIds: readonly string[]; portalOnly: boolean },
): Promise<RefreshStarted> {
  const stub = ctx.env.FULL_REFRESH.getByName(CALENDAR_SYNC_OBJECT);
  return stub.startCalendar([...options.healthSystemIds], { portalOnly: options.portalOnly });
}

/** Whether a calendar sync asked for over MCP is queued or running. */
export async function calendarSyncBusy(ctx: Ctx): Promise<boolean> {
  return ctx.env.FULL_REFRESH.getByName(CALENDAR_SYNC_OBJECT).busy();
}
