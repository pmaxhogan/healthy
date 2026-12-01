/**
The cron schedules by name, and how long each may go quiet before the owner is
told. Its own module, importing nothing, because both the heartbeat check
(`cron-heartbeat.ts`) and the card it opens (`alerts.ts`) need the numbers.

A schedule is stale after **two missed runs plus a margin**. One missed run is
a blip -- a cron trigger is not guaranteed to fire on every tick, and a deploy
landing on the minute can skip one -- and two in a row is a fault. The margin
covers the run's own length, at most the fifteen minutes a scheduled invocation
may live. "Missed" means either never started or started and never finished:
an invocation the platform cuts off every time is as silent as one that never
fires.
*/

/** The three schedules in `wrangler.jsonc`, by the name their heartbeat row uses. */
export type CronSchedule = "hourly" | "full_refresh" | "portal_keepalive";

const HOUR = 3600;

/** Seconds a schedule may go without starting, or without finishing, before it is stale. */
export const CRON_STALE_SECONDS: Readonly<Record<CronSchedule, number>> = {
  // Every hour: two missed runs and the third not yet started.
  hourly: 3 * HOUR,
  // Every four hours: two missed runs, plus an hour.
  full_refresh: 9 * HOUR,
  // Every ten minutes: six missed runs. Cheap to be patient with, and its work
  // (a portal session's keepalive, a phone's wake-up) degrades gracefully.
  portal_keepalive: HOUR,
};

/**
Starts in a row with no finish, the one in progress included, before a
schedule counts as being cut off every time: two runs lost and a third under
way. In starts, not time, so a schedule that comes back after an outage (one
start, a finish long ago) is not taken for one that never finishes.
*/
export const CRON_UNFINISHED_STARTS = 3;

export const CRON_SCHEDULES = Object.keys(CRON_STALE_SECONDS) as CronSchedule[];

export function isCronSchedule(value: string): value is CronSchedule {
  return Object.hasOwn(CRON_STALE_SECONDS, value);
}
