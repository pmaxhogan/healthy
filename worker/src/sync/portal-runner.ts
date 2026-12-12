/**
The Durable Object that signs in to a patient portal while the owner watches.

### Why an alarm loop and not `waitUntil`

A portal sign-in usually needs a code the portal emails, so it is not a request
that can be awaited: the code arrives seconds to minutes later, in
`mail_inbox`, via the inbound email handler. Work handed to a request's
`ctx.waitUntil` is cancelled about thirty seconds after the response is
written -- mid-`await`, with the invocation still reported as `ok` -- so a
sign-in started that way would silently stop in the middle, having already
spent an attempt and asked the portal for a code nobody will ever submit.

So `POST /api/health-systems/:id/portal/sign-in` stores a job here and answers 202.
Each alarm invocation does **one** step -- log in, or look once for the code --
and re-arms ten seconds later while there is more to do. No invocation ever
sleeps, every one gets a fresh deadline, and the job is durable, so a step that
dies is a failed job rather than a lost one.

### One object per health system, and three storage keys

The object is addressed by health system id, so two health systems sign in
independently and pressing the button twice for one of them is a no-op rather
than two interleaved sign-ins that would burn the daily attempt budget between
them.

  - `job` is the work in flight, and is deleted the moment it ends.
  - `phase` is what the admin UI polls, and **outlives** the job: after a
    sign-in the owner is still looking at the card, and "it failed, with this
    code" has to survive long enough to be read.
  - `signin_lock` is the gate **every** sign-in takes, including the hourly
    cron's inline one, which used to be outside all of this. See
    `portal-gate.ts` for why that mattered and why the lock lives here.

Only a real sign-in moves `phase`. A manual portal sync whose session is
already alive does not touch it -- its progress is a `run_log` row, which is
what the Runs page is for. A manual sync that *does* have to sign in first moves
the phase exactly as the button would, because that is what is happening.

### Nothing here ever rethrows

`runner.ts` deliberately lets a storage throw propagate so the platform retries
the chunk; that is safe because a refresh chunk is idempotent. A login is not:
a retried alarm would spend a second attempt against the portal's lockout
counter for the same button press. So every step is wrapped, and any throw
becomes `phase: "failed"` with a stable code and a job that is over.

Stored state is a health system id, a step name, counts and stable codes. Never the
emailed code, never a credential, never anything from the portal's HTML.
*/

import { DurableObject } from "cloudflare:workers";

import { makeCtx } from "../db/client.ts";
import { isAppError } from "../lib/errors.ts";
import { errorFields, makeLogger } from "../lib/log.ts";
import { nowSeconds } from "../lib/time.ts";

import { noteCodeMissed } from "./alerts.ts";
import { runCalendarSync } from "./calendar-sync.ts";
import {
  OTP_POLL_SECONDS,
  OTP_WAIT_SECONDS,
  attemptsLeft,
  claimCode,
  completeSignIn,
  failSignIn,
  markSessionActive,
  openPortalSession,
  persistQuietly,
  portalDeps,
  recentSessionAge,
  startSignIn,
  upstreamFields,
} from "./portal-signin.ts";

import type { Ctx } from "../db/client.ts";
import type { Env } from "../env.ts";
import type { CalendarSyncOptions } from "./calendar-sync.ts";
import type { PortalDeps } from "./portal-signin.ts";
import type { PortalSignInPhase, PortalSignInState } from "@shared/types.ts";

/** The job in flight. Absent means nothing is running for this health system. */
const JOB_KEY = "job";
/** The last sign-in's progress, which outlives the job. See the header. */
const PHASE_KEY = "phase";
/** The gate every sign-in takes, this object's job and the cron's alike. */
const LOCK_KEY = "signin_lock";

/**
When a held gate is treated as abandoned.

The same figure as `JOB_STALE_SECONDS` on purpose: a gate is held either by a
job in this object (which expires on the same clock) or by a cron pass whose
longest possible sign-in is the same four-minute code wait plus a sync. It
exists only so a driver that died cannot wedge a health system for ever.
*/
const LOCK_STALE_SECONDS = 15 * 60;

/** Who holds the gate, and since when. */
interface SignInLock {
  heldAt: number;
  /** "job" for this object's own alarm loop, "cron" for the hourly pass. */
  holder: string;
}

/**
The code a job ends with when its login was begun by an invocation that died.
Transient for the account (`TRANSIENT_SIGN_IN_CODES`): nothing is wrong with
the password, and pressing the button again is the whole fix.
*/
const SIGN_IN_INTERRUPTED = "portal_signin_interrupted";

/** How many times the alarm looks for the emailed code before giving up. */
const MAX_POLLS = Math.ceil(OTP_WAIT_SECONDS / OTP_POLL_SECONDS);

/**
When a stored job is treated as abandoned rather than as one in flight.

Generously longer than the longest real job (a four-minute code wait plus a
sync), and it exists only so that a job whose alarm somehow never fired cannot
make the button answer `started: false` for ever.
*/
const JOB_STALE_SECONDS = 15 * 60;

/** What the phase reads before anything has ever run. */
const IDLE: PortalSignInState = { phase: "idle", code: null, startedAt: null, updatedAt: null };

/** Which button queued this job. */
type PortalJobKind = "sign_in" | "sync";

/** Where in the flow the next alarm picks up. */
type PortalJobStep = "begin" | "poll" | "sync";

export interface PortalJob {
  healthSystemId: string;
  kind: PortalJobKind;
  step: PortalJobStep;
  /** Unix second `SendCode` was called: the floor for claiming a code. */
  sendCodeAt: number | null;
  polls: number;
  startedAt: number;
  /** Run the portal sync once a session exists. True for a queued sync. */
  thenSync: boolean;
  /**
  Unix second a login was begun, written to storage BEFORE the login request
  (and before the attempt is counted in D1). A `begin` step that finds it set
  is an alarm delivered again after the invocation that logged in died: it
  ends the job as `portal_signin_interrupted` instead of logging in a second
  time. Absent on a job that has not reached the login.
  */
  loginStartedAt?: number;
  /**
  True once this job's own sign-in has completed: the sync step that follows
  reads on the session it made, which `portal_visits` counts as a fresh read
  (a linked organisation's visits are listed on it). Absent on a job that found
  the session already alive, or skipped the sign-in.
  */
  signedIn?: true;
}

/**
The job once its own sign-in has completed: on to the sync step, carrying the
fact that the session it will read on is the one this job just made, or done
when nothing was queued after the sign-in.
*/
export function afterSignIn(job: PortalJob): PortalJob | null {
  return job.thenSync ? { ...job, step: "sync", signedIn: true } : null;
}

/**
The portal-only calendar run the sync step makes, with the code wait disabled:
the session is live by the time this step is reached, and this invocation must
not be the one that starts waiting for an email if it turns out not to be.
`freshlySignedIn` only when this job's own sign-in made the session, so the
visits read counts as fresh (`portal_visits`' absence rule) -- never for a job
that found the session alive, or skipped the sign-in.
*/
export function syncOptionsFor(job: PortalJob): CalendarSyncOptions {
  return {
    healthSystemIds: [job.healthSystemId],
    trigger: "manual",
    portalOnly: true,
    signInWaitSeconds: 0,
    ...(job.signedIn === true && { freshlySignedIn: [job.healthSystemId] }),
  };
}

/** What one step decided: the job to keep, and how long to wait for it. */
interface StepResult {
  job: PortalJob | null;
  delayMs: number;
}

/** What `start` tells the caller. False means one was already in flight. */
export interface PortalJobStarted {
  started: boolean;
}

export class PortalSignInRunner extends DurableObject<Env> {
  /**
  Take the gate, or report that someone else has it.

  A Durable Object is single-threaded per id, so the read-then-write below is
  atomic with respect to every other caller for this health system -- which is the
  whole reason the lock lives here rather than in D1.
  */
  private async takeLock(holder: string): Promise<boolean> {
    const existing = await this.ctx.storage.get<SignInLock>(LOCK_KEY);
    if (existing !== undefined && nowSeconds() - existing.heldAt < LOCK_STALE_SECONDS) {
      return false;
    }
    await this.ctx.storage.put<SignInLock>(LOCK_KEY, { heldAt: nowSeconds(), holder });
    return true;
  }

  /** Re-stamp the gate this object already holds, so a long job does not look stale. */
  private async holdLock(): Promise<void> {
    await this.ctx.storage.put<SignInLock>(LOCK_KEY, { heldAt: nowSeconds(), holder: "job" });
  }

  private async dropLock(): Promise<void> {
    await this.ctx.storage.delete(LOCK_KEY);
  }

  private async step(dbCtx: Ctx, job: PortalJob, deps: PortalDeps): Promise<StepResult> {
    if (job.step === "begin" && job.loginStartedAt !== undefined) {
      // A login this job began never came back: its invocation died. The attempt
      // was counted and the portal may have sent a code; a second login would
      // spend another of the day's few attempts on the same button press.
      dbCtx.log.warn("portal.signin.interrupted", { healthSystemId: job.healthSystemId });
      return await this.finish(dbCtx, job, SIGN_IN_INTERRUPTED, deps);
    }
    switch (job.step) {
      case "begin": {
        return await this.begin(dbCtx, job, deps);
      }
      case "poll": {
        return await this.poll(dbCtx, job, deps);
      }
      default: {
        // The portal-only calendar run, with the code wait disabled: the session is
        // live by the time this step is reached, and this invocation must not be the
        // one that starts waiting for an email.
        await runCalendarSync(dbCtx, syncOptionsFor(job));
        return { job: null, delayMs: 0 };
      }
    }
  }

  /** Log in, and ask for a code if the portal wants one. */
  private async begin(dbCtx: Ctx, job: PortalJob, deps: PortalDeps): Promise<StepResult> {
    if (job.kind === "sync") {
      const opened = await openPortalSession(dbCtx, job.healthSystemId, deps);
      const alive = await opened.session.client.isSessionAlive();
      // Whatever the probe was answered with: a refreshed cookie on it must reach
      // the sync step, which is a different invocation with a different client.
      await persistQuietly(dbCtx, job.healthSystemId, opened.session);
      if (alive) {
        // Nothing to sign in to, so the phase is left exactly as it was.
        return { job: { ...job, step: "sync" }, delayMs: 0 };
      }
      const age = await recentSessionAge(dbCtx, job.healthSystemId);
      if (age !== null) {
        // A session proven good minutes ago that is already "dead" is not one a
        // fresh sign-in would fix -- see `RECENT_SESSION_SECONDS`. The sync step
        // still runs, with no code wait, so the run records
        // `portal_session_expired` for the owner and no attempt is spent.
        dbCtx.log.warn("portal.signin.skipped_recent", {
          healthSystemId: job.healthSystemId,
          ageSeconds: age,
        });
        return { job: { ...job, step: "sync" }, delayMs: 0 };
      }
    }

    const left = await attemptsLeft(dbCtx, job.healthSystemId);
    if (left <= 0) {
      return await this.finish(dbCtx, job, "portal_attempts_exhausted", deps);
    }

    // Durable first: the mark is in storage before the attempt is counted and
    // before anything reaches the portal. See `loginStartedAt`.
    await this.ctx.storage.put<PortalJob>(JOB_KEY, { ...job, loginStartedAt: nowSeconds() });
    await this.setPhase(job, "logging_in", null);
    const opened = await openPortalSession(dbCtx, job.healthSystemId, deps);
    const { sendCodeAt } = await startSignIn(
      dbCtx,
      job.healthSystemId,
      opened.session,
      opened.credentials,
    );
    // Whatever the login left in the jar, including the challenge page's cookies:
    // the next step is a different invocation with a different client, and it can
    // only see what was sealed here.
    await persistQuietly(dbCtx, job.healthSystemId, opened.session);

    if (sendCodeAt === null) {
      await markSessionActive(dbCtx, job.healthSystemId, opened.session);
      await this.setPhase(job, "signed_in", null);
      return { job: afterSignIn(job), delayMs: 0 };
    }
    await this.setPhase(job, "awaiting_code", null);
    return {
      job: { ...job, step: "poll", sendCodeAt },
      delayMs: OTP_POLL_SECONDS * 1000,
    };
  }

  /** Look once for the emailed code, and submit it if it has arrived. */
  private async poll(dbCtx: Ctx, job: PortalJob, deps: PortalDeps): Promise<StepResult> {
    const sendCodeAt = job.sendCodeAt ?? job.startedAt;
    const claimed = await claimCode(dbCtx, job.healthSystemId, sendCodeAt);
    if (claimed === null) {
      const polls = job.polls + 1;
      if (polls >= MAX_POLLS) {
        dbCtx.log.warn("portal.signin.code_timeout", {
          healthSystemId: job.healthSystemId,
          waitSeconds: OTP_WAIT_SECONDS,
        });
        // Was mail refused while we waited? Then the code most likely was it.
        await noteCodeMissed(dbCtx, sendCodeAt, deps.deps);
        return await this.finish(dbCtx, job, "portal_2fa_required", deps);
      }
      return { job: { ...job, polls }, delayMs: OTP_POLL_SECONDS * 1000 };
    }

    await this.setPhase(job, "validating", null);
    // A fresh session, deliberately: this is a new invocation, and the jar the
    // login sealed is the only thing that carries the challenge page's cookies.
    const opened = await openPortalSession(dbCtx, job.healthSystemId, deps);
    await completeSignIn(dbCtx, job.healthSystemId, opened.session, claimed);
    await this.setPhase(job, "signed_in", null);
    return { job: afterSignIn(job), delayMs: 0 };
  }

  /** Record a failed job: the phase, the account's state, and maybe a Trello card. */
  private async finish(
    dbCtx: Ctx,
    job: PortalJob,
    code: string,
    deps: PortalDeps,
  ): Promise<StepResult> {
    await failSignIn(dbCtx, job.healthSystemId, code, deps);
    await this.setPhase(job, "failed", code);
    return { job: null, delayMs: 0 };
  }

  private async setPhase(
    job: PortalJob,
    phase: PortalSignInPhase,
    code: string | null,
  ): Promise<void> {
    await this.ctx.storage.put<PortalSignInState>(PHASE_KEY, {
      phase,
      code,
      startedAt: job.startedAt,
      updatedAt: nowSeconds(),
    });
  }

  /** RPC: the hourly cron takes the same gate the button does. See `portal-gate.ts`. */
  async acquireSignIn(holder: string): Promise<boolean> {
    return this.takeLock(holder);
  }

  /** RPC: the cron's `finally`. */
  async releaseSignIn(): Promise<void> {
    await this.dropLock();
  }

  /**
  Queue a job for this object's health system and return.

  A storage write and an alarm, so the route can await it and still answer 202
  well inside any deadline. The daily attempt budget is checked by the route --
  which has somewhere to report a 429 -- and again by the first step, because a
  job can sit in storage while another run spends the last attempt.
  */
  async start(healthSystemId: string, kind: PortalJobKind): Promise<PortalJobStarted> {
    const existing = await this.ctx.storage.get<PortalJob>(JOB_KEY);
    if (existing !== undefined && nowSeconds() - existing.startedAt < JOB_STALE_SECONDS) {
      return { started: false };
    }
    // The gate, not just the job key: an hourly pass may be signing in right now,
    // and two sign-ins can each pass the attempt check before either increments
    // it. `started: false` is the same answer the owner already gets for a double
    // press, and the card is already written to poll rather than assume.
    if (!(await this.takeLock("job"))) return { started: false };
    await this.ctx.storage.put<PortalJob>(JOB_KEY, {
      healthSystemId,
      kind,
      step: "begin",
      sendCodeAt: null,
      polls: 0,
      startedAt: nowSeconds(),
      // A queued sync signs in only if it has to, and then carries on to the sync.
      thenSync: kind === "sync",
    });
    await this.ctx.storage.setAlarm(Date.now());
    return { started: true };
  }

  /** What the admin UI polls. The default is "nothing has ever run". */
  async state(): Promise<PortalSignInState> {
    return (await this.ctx.storage.get<PortalSignInState>(PHASE_KEY)) ?? IDLE;
  }

  /** One step, then either re-arm or stop. Never throws -- see the header. */
  override async alarm(): Promise<void> {
    const job = await this.ctx.storage.get<PortalJob>(JOB_KEY);
    if (job === undefined) return;
    const log = makeLogger({ src: "portal" });
    const dbCtx: Ctx = makeCtx(this.env.DB, this.env, { log });
    const deps = portalDeps();

    try {
      const result = await this.step(dbCtx, job, deps);
      if (result.job === null) {
        await this.ctx.storage.delete(JOB_KEY);
        // The gate is the job's for exactly as long as the job: released here, so
        // the next hourly pass is free to sign in rather than waiting out a
        // staleness timeout.
        await this.dropLock();
        return;
      }
      await this.ctx.storage.put<PortalJob>(JOB_KEY, result.job);
      // Re-stamped on every step: a four-minute code wait must not read as an
      // abandoned gate to the cron pass that starts in the middle of it.
      await this.holdLock();
      await this.ctx.storage.setAlarm(Date.now() + result.delayMs);
    } catch (error) {
      log.warn("portal.job_failed", {
        healthSystemId: job.healthSystemId,
        ...errorFields(error),
        ...upstreamFields(error),
      });
      // The job is over either way, and ended BEFORE the failure is recorded: if
      // recording it throws too (D1 down), the platform's retry of this alarm
      // must find no job, not one at `begin` that would log in again.
      await this.ctx.storage.delete(JOB_KEY);
      await this.dropLock();
      try {
        await this.finish(dbCtx, job, isAppError(error) ? error.code : "internal", deps);
      } catch (finishError) {
        log.warn("portal.job_finish_failed", {
          healthSystemId: job.healthSystemId,
          ...errorFields(finishError),
        });
      }
    }
  }
}

/** The object for one health system. One per health system; see the header. */
function runnerFor(ctx: Ctx, healthSystemId: string): DurableObjectStub<PortalSignInRunner> {
  return ctx.env.PORTAL_SIGNIN.getByName(healthSystemId);
}

/** Queue a sign-in for one health system. Returns as soon as the job is durable. */
export async function startPortalSignIn(
  ctx: Ctx,
  options: { healthSystemId: string },
): Promise<PortalJobStarted> {
  return runnerFor(ctx, options.healthSystemId).start(options.healthSystemId, "sign_in");
}

/**
Queue a portal sync for one health system.

Not `afterResponse`: a portal sync may have to re-establish the session, which
is minutes of waiting for an emailed code, and a request's `waitUntil` is
cancelled long before that. The job signs in through the same alarm loop the
button uses and then runs a portal-only calendar run.
*/
export async function startPortalSync(
  ctx: Ctx,
  options: { healthSystemId: string },
): Promise<PortalJobStarted> {
  return runnerFor(ctx, options.healthSystemId).start(options.healthSystemId, "sync");
}

/** The sign-in progress the admin UI polls for. */
export async function portalSignInState(
  ctx: Ctx,
  options: { healthSystemId: string },
): Promise<PortalSignInState> {
  return runnerFor(ctx, options.healthSystemId).state();
}
