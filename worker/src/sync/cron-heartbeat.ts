/**
The cron dead-man switch: each schedule says when it started and finished, and
every schedule checks all of them.

### What it catches, and what it cannot

A Worker cannot watch itself. If no cron fires at all, nothing in this Worker
runs on a timer to notice, so the check has a third caller: the admin UI's
dashboard request (`GET /api/overview`), at most once per isolate every ten
minutes. What that adds up to:

  - **One schedule stops firing** (a trigger removed from `wrangler.jsonc`, a
    platform fault on one expression): noticed by the others within ten
    minutes of crossing its threshold, by the ten-minute schedule at worst.
  - **A schedule that fires but is cut off every time** (a step that hangs
    past the fifteen-minute wall limit): its starts since the last finish
    climb while `started_at` stays fresh, and the same check reports it as
    `cron_not_finishing` on the third start in a row with no finish --
    including, for the hourly run, by that third invocation itself. Counted in
    starts rather than time, so a schedule coming back after an outage is not
    mistaken for one that never finishes.
  - **Every schedule stops** (the Worker undeployed, its crons all removed,
    the account suspended): noticed only when the owner next opens the admin
    UI's dashboard. Nothing notices it before that; an outside monitor would
    have to.
  - Not a schedule that has never run since this table existed: a missing row
    is unknown, not stale, so the first deploy does not alert.

A stale schedule opens one `cron_stale` alert (subject `cron:<schedule>`, code
`cron_not_firing` or `cron_not_finishing`) with a Trello card, and the first
check that finds it fresh again resolves it. Thresholds: `cron-schedules.ts`.

Cost: the stamp at the start and the read for the check are one round trip
(`cronHeartbeats.start`), the finish stamp a second; an alert write only when
something changes. Nothing here throws into the cron.
*/

import { makeRepos } from "../db/index.ts";
import { cronSubject } from "../db/repos/alerts.ts";
import { errorFields } from "../lib/log.ts";

import { openSilenceAlert, resolveSilenceAlert } from "./alerts.ts";
import { CRON_SCHEDULES, CRON_STALE_SECONDS, CRON_UNFINISHED_STARTS } from "./cron-schedules.ts";

import type { Ctx } from "../db/client.ts";
import type { CronHeartbeatState } from "../db/repos/cron-heartbeats.ts";
import type { CronSchedule } from "./cron-schedules.ts";
import type { SyncDeps } from "./deps.ts";

/** Why a schedule is stale, or null when it is not (or is not known). */
function staleReason(
  state: CronHeartbeatState,
  schedule: CronSchedule,
  now: number,
): "cron_not_firing" | "cron_not_finishing" | null {
  const row = state.rows.find((entry) => entry.schedule === schedule);
  if (row === undefined) return null;
  if (now - row.started_at > CRON_STALE_SECONDS[schedule]) return "cron_not_firing";
  const cutOff = row.unfinished_starts >= CRON_UNFINISHED_STARTS;
  return cutOff ? "cron_not_finishing" : null;
}

/** Open or resolve each schedule's alert to match what the heartbeats say. */
async function reconcile(ctx: Ctx, state: CronHeartbeatState, deps: SyncDeps): Promise<void> {
  const now = ctx.now();
  for (const schedule of CRON_SCHEDULES) {
    const subject = cronSubject(schedule);
    const reason = staleReason(state, schedule, now);
    const open = state.openSubjects.has(subject);
    if (reason !== null && !open) {
      ctx.log.warn("cron.stale", { schedule, reasonCode: reason });
      await openSilenceAlert(ctx, subject, "cron_stale", reason, deps);
    } else if (reason === null && open) {
      await resolveSilenceAlert(ctx, subject, "cron_stale", deps);
    }
  }
}

/** Stamp a schedule as started and check every schedule. Never throws. */
export async function beginCron(ctx: Ctx, schedule: CronSchedule, deps: SyncDeps): Promise<void> {
  try {
    const state = await makeRepos(ctx).cronHeartbeats.start(schedule);
    await reconcile(ctx, state, deps);
  } catch (error) {
    ctx.log.warn("cron.heartbeat_failed", { schedule, ...errorFields(error) });
  }
}

/** Stamp a schedule as finished. Never throws. */
export async function finishCron(ctx: Ctx, schedule: CronSchedule): Promise<void> {
  try {
    await makeRepos(ctx).cronHeartbeats.finish(schedule);
  } catch (error) {
    ctx.log.warn("cron.heartbeat_failed", { schedule, ...errorFields(error) });
  }
}

/** How often one isolate's requests check on the crons. */
const REQUEST_CHECK_INTERVAL_MS = 10 * 60 * 1000;

/** When this isolate's requests last checked. Per isolate by design: a throttle, not state. */
const requestCheck = { lastMs: 0 };

/**
Check every schedule from a request, when no cron may be firing at all. At most
once per isolate per `REQUEST_CHECK_INTERVAL_MS`; otherwise nothing, and no
query. Never throws.
*/
export async function checkCronsFromRequest(
  ctx: Ctx,
  deps: SyncDeps = {},
  nowMs: number = Date.now(),
): Promise<void> {
  if (nowMs - requestCheck.lastMs < REQUEST_CHECK_INTERVAL_MS) return;
  requestCheck.lastMs = nowMs;
  try {
    await reconcile(ctx, await makeRepos(ctx).cronHeartbeats.read(), deps);
  } catch (error) {
    ctx.log.warn("cron.heartbeat_failed", { schedule: "", ...errorFields(error) });
  }
}

/** Forget the request throttle. Tests only. */
export function resetCronRequestCheck(): void {
  requestCheck.lastMs = 0;
}
