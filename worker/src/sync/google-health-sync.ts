/**
The Google Health sync: the owner's wearable metrics into the sealed store.

Runs from the hourly cron, after the calendar sync, and from the admin UI's
"Sync now". It rides on the calendar's Google grant: the same account row and
the same refresh token (a reconnect card when the grant dies), but an access
token of its own, narrowed to the Google Health scopes, because the Google
Health API refuses one that also carries the calendar's. It reads only the
metrics whose scope the owner has granted (`grantedTypes`). A grant without
any Google Health scope is not an error: the sync is skipped and says so.

Each metric is read on its own and fails on its own. The first read of a
metric (or every read, when the owner asks for a full sync) takes its whole
history: a daily summary type in one paged `list` with no lower bound, an
interval type in 90-day `dailyRollUp` windows from the oldest day any daily
type has back to today. Every later read takes the last `RECENT_DAYS` days,
so a value Google revises a few days on is picked up. Dates are UTC calendar
dates plus two days of headroom on the end, so no zone is needed and none is
disclosed.

Memory stays bounded whatever the history holds: a read is stored a page at a
time, a daily metric never read whole walks back through windows (a few per
run, resuming from `backfill_before`), and an interval metric is rolled up a
window at a time. Each metric logs `sync.google_health.type_start` and
`type_done` (or `type_failed`) with counts and milliseconds, and each list page
`google.health.page`.

Never throws: what failed is recorded per metric (`google_health_sync`) as a
stable code, and the summary says what happened. Each metric's attempt is
stamped before its read is made (`recordStarted`), so a read that never
returns -- the invocation killed around it -- still shows as an attempt newer
than its last outcome.
*/

import { makeRepos } from "../db/index.ts";
import {
  GH_DAILY_TYPES,
  GH_ROLLUP_TYPES,
  addDays,
  createGoogleHealthClient,
  googleHealthErrorCode,
  grantedHealthScopes,
  grantedTypes,
} from "../google/health.ts";
import { toIso } from "../lib/time.ts";

import { resolveDeps } from "./deps.ts";
import { withGoogleHealthAccessToken } from "./google-tokens.ts";

import type { Ctx } from "../db/client.ts";
import type { Repos } from "../db/index.ts";
import type { GhDailyType, GhRollupType, GhType, GoogleHealthClient } from "../google/health.ts";
import type { SyncDeps } from "./deps.ts";

/** How many days back an ordinary read starts. */
export const RECENT_DAYS = 14;
/** Days past today (UTC) a read runs to, so a zone ahead of UTC still has its today. */
const END_HEADROOM_DAYS = 2;

export interface GoogleHealthSyncSummary {
  /** Why nothing was read, when nothing was. */
  skipped: "not_connected" | "needs_reauth" | "scope_not_granted" | null;
  /** The metrics read without error. */
  synced: string[];
  /** Days written and days removed, across every metric. */
  written: number;
  removed: number;
  errors: { type: string; code: string }[];
}

interface Plan {
  client: GoogleHealthClient;
  endExclusive: string;
  recentStart: string;
}

/** Days of a daily metric's history one window of a backfill walk reads. */
export const BACKFILL_WINDOW_DAYS = 90;

/**
Windows a backfill walk reads in one run before it stops and resumes from its
cursor on the next. A slice of work, not a ceiling: the walk carries on, run
after run, until Google has nothing older. Eight windows is two years a run,
which keeps a long history from holding the hourly cron for minutes.
*/
export const BACKFILL_WINDOWS_PER_RUN = 8;

/** What one metric's read wrote and removed, and whether its history is now whole. */
interface Stored {
  written: number;
  removed: number;
  backfilled: boolean;
}

/**
Read one window of a daily metric a page at a time, storing each page as it
arrives, then drop the window's days the read did not touch.
*/
async function readDailyWindow(
  repos: Repos,
  plan: Plan,
  spec: GhDailyType,
  window: { start: string | null; endExclusive: string },
): Promise<{ written: number; removed: number; points: number }> {
  const stamp = repos.ctx.now();
  let written = 0;
  const read = await plan.client.readDaily(spec, window, async (days) => {
    written += await repos.googleHealth.upsertDays(spec.type, days, stamp);
  });
  // Only after the window was read whole, and only days that read did not return.
  const removed = await repos.googleHealth.dropUntouched(spec.type, window, stamp);
  return { written, removed, points: read.points };
}

/**
A daily metric that has never been read whole: walk back from the cursor (or
from today) one `BACKFILL_WINDOW_DAYS` window at a time, contiguous, storing
each, and asking after each whether anything older exists at all
(`probeOlder`). The cursor is stored after every window, so a run that stops --
its `BACKFILL_WINDOWS_PER_RUN` slice spent, or killed -- resumes where it was.

The walk ends only on two agreeing answers: a window that returned no raw
point at all AND a probe that found nothing older (`none`). A probe that cannot
tell (`unknown`: a point that would not parse, a page token, a server ignoring
the filter) keeps walking, and ends only after two empty windows in a row. A
history is never declared whole on the probe alone, and nothing is ever deleted
on its answer: only a window read whole drops the days it did not return.

Never the whole history in one read: that held every page of it in memory at
once, and a long history ran the hourly cron out of memory (`exceededMemory`)
before any later step could run.
*/
async function backfillDaily(
  repos: Repos,
  plan: Plan,
  spec: GhDailyType,
  cursor: string | null,
): Promise<Stored> {
  const out: Stored = { written: 0, removed: 0, backfilled: false };
  let before = cursor ?? plan.endExclusive;
  if (cursor !== null) {
    // A walk in progress: today's end of the history still has to be fresh.
    const recent = await readDailyWindow(repos, plan, spec, {
      start: plan.recentStart,
      endExclusive: plan.endExclusive,
    });
    out.written += recent.written;
    out.removed += recent.removed;
  }
  let emptyWindows = 0;
  for (let windows = 0; windows < BACKFILL_WINDOWS_PER_RUN; windows += 1) {
    const from = addDays(before, -BACKFILL_WINDOW_DAYS);
    const read = await readDailyWindow(repos, plan, spec, { start: from, endExclusive: before });
    out.written += read.written;
    out.removed += read.removed;
    emptyWindows = read.points === 0 ? emptyWindows + 1 : 0;
    const probe = await plan.client.probeOlder(spec, from);
    before = from;
    await repos.googleHealth.setBackfillCursor(spec.type, before);
    const whole =
      (probe === "none" && read.points === 0) || (probe === "unknown" && emptyWindows >= 2);
    if (whole) {
      repos.ctx.log.info("sync.google_health.backfill_done", { type: spec.type, probe });
      out.backfilled = true;
      return out;
    }
  }
  repos.ctx.log.info("sync.google_health.backfill_paused", {
    type: spec.type,
    windows: BACKFILL_WINDOWS_PER_RUN,
  });
  return out;
}

/** One `dailyRollUp` window of an interval metric, read and stored whole. */
async function rollUpWindow(
  repos: Repos,
  plan: Plan,
  spec: GhRollupType,
  window: { start: string; endExclusive: string },
): Promise<{ written: number; removed: number }> {
  return repos.googleHealth.replaceWindow(
    spec.type,
    await plan.client.rollUpWindow(spec, window.start, window.endExclusive),
    window,
  );
}

/**
An interval metric. Ordinarily the recent window. When its history is not yet
whole, a walk back from the cursor (or from today) to the oldest day a daily
metric has, which is when the tracker started, in the same bounded slices as a
daily walk (`BACKFILL_WINDOWS_PER_RUN` windows a run, the cursor stored after
each), reading the recent window first when it resumes. It counts as whole once
it reaches that oldest day AND every daily metric's own walk is done (the
caller decides the second): until then the oldest day may still move back, and
the walk carries on from where it is, never from today again.
*/
async function syncRollup(
  repos: Repos,
  plan: Plan,
  spec: GhRollupType,
  sync: { backfill: boolean; cursor: string | null },
): Promise<Stored> {
  const out: Stored = { written: 0, removed: 0, backfilled: false };
  const recent = { start: plan.recentStart, endExclusive: plan.endExclusive };
  if (!sync.backfill || sync.cursor !== null) {
    const read = await rollUpWindow(repos, plan, spec, recent);
    out.written += read.written;
    out.removed += read.removed;
    if (!sync.backfill) return out;
  }
  const oldest = await repos.googleHealth.oldestDay();
  const floor = oldest !== null && oldest < plan.recentStart ? oldest : plan.recentStart;
  let before = sync.cursor ?? plan.endExclusive;
  for (let windows = 0; windows < BACKFILL_WINDOWS_PER_RUN && floor < before; windows += 1) {
    let from = addDays(before, -BACKFILL_WINDOW_DAYS);
    if (from < floor) from = floor;
    const read = await rollUpWindow(repos, plan, spec, { start: from, endExclusive: before });
    out.written += read.written;
    out.removed += read.removed;
    before = from;
    await repos.googleHealth.setBackfillCursor(spec.type, before);
  }
  out.backfilled = before <= floor;
  return out;
}

/** True when every daily metric being read has its whole history stored. */
async function dailyHistoriesWhole(repos: Repos, specs: readonly GhType[]): Promise<boolean> {
  const syncRows = await repos.googleHealth.syncRows();
  const rows = new Map(syncRows.map((row) => [row.data_type, row] as const));
  return specs
    .filter((spec) => spec.kind === "daily")
    .every((spec) => {
      const row = rows.get(spec.type);
      return row !== undefined && row.backfilled_at !== null && row.backfill_before === null;
    });
}

/** Read one metric, store it, record the outcome. */
async function syncOne(
  ctx: Ctx,
  plan: Plan,
  spec: GhType,
  sync: { backfill: boolean; cursor: string | null; dailyWhole: boolean },
  summary: GoogleHealthSyncSummary,
): Promise<void> {
  const repos = makeRepos(ctx);
  const startedMs = Date.now();
  try {
    // Before the read, not only after it: a read the invocation is killed in the
    // middle of would otherwise leave no trace at all, and every metric after it
    // would look merely unattempted.
    await repos.googleHealth.recordStarted(spec.type);
    ctx.log.info("sync.google_health.type_start", {
      type: spec.type,
      backfill: sync.backfill,
      resuming: sync.cursor !== null,
    });
    let stored: Stored;
    if (spec.kind === "rollup") {
      stored = await syncRollup(repos, plan, spec, sync);
      // Read from the oldest day the daily metrics have so far: whole only once
      // their own walks are, or the next run must read it again from further back.
      stored.backfilled &&= sync.dailyWhole;
    } else if (sync.backfill) {
      stored = await backfillDaily(repos, plan, spec, sync.cursor);
    } else {
      const window = { start: plan.recentStart, endExclusive: plan.endExclusive };
      stored = { ...(await readDailyWindow(repos, plan, spec, window)), backfilled: false };
    }
    await repos.googleHealth.recordAttempt(spec.type, { ok: true, backfilled: stored.backfilled });
    summary.synced.push(spec.type);
    summary.written += stored.written;
    summary.removed += stored.removed;
    ctx.log.info("sync.google_health.type_done", {
      type: spec.type,
      written: stored.written,
      removed: stored.removed,
      backfilled: stored.backfilled,
      ms: Date.now() - startedMs,
    });
  } catch (error) {
    const code = googleHealthErrorCode(error);
    summary.errors.push({ type: spec.type, code });
    ctx.log.warn("sync.google_health.type_failed", {
      type: spec.type,
      errorCode: code,
      ms: Date.now() - startedMs,
    });
    try {
      await repos.googleHealth.recordAttempt(spec.type, { ok: false, code });
    } catch {
      ctx.log.warn("sync.google_health.record_failed", { type: spec.type });
    }
  }
}

/**
Read every granted metric. `full: true` reads each one's whole history again
(the admin UI's full sync); otherwise only a metric that has never had its
history read does.
*/
export async function runGoogleHealthSync(
  ctx: Ctx,
  deps: SyncDeps = {},
  options: { full?: boolean } = {},
): Promise<GoogleHealthSyncSummary> {
  const summary: GoogleHealthSyncSummary = {
    skipped: null,
    synced: [],
    written: 0,
    removed: 0,
    errors: [],
  };
  try {
    const repos = makeRepos(ctx);
    const account = await repos.google.get();
    if (account.status !== "connected") {
      summary.skipped = account.status === "needs_reauth" ? "needs_reauth" : "not_connected";
      return summary;
    }
    const types = grantedTypes(account.scope);
    if (types.length === 0) {
      summary.skipped = "scope_not_granted";
      return summary;
    }
    const resolved = resolveDeps(deps);
    // Its own token, narrowed to the Google Health scopes: the API refuses one
    // that also carries the calendar's (`withGoogleHealthAccessToken`).
    const getAccessToken = await withGoogleHealthAccessToken(
      ctx,
      grantedHealthScopes(account.scope),
      deps,
    );
    const today = toIso(ctx.now()).slice(0, 10);
    const plan: Plan = {
      client: createGoogleHealthClient({
        getAccessToken,
        fetchImpl: resolved.fetchImpl,
        logger: ctx.log,
        sleep: resolved.sleep,
      }),
      endExclusive: addDays(today, END_HEADROOM_DAYS),
      recentStart: addDays(today, -RECENT_DAYS),
    };
    const rows = await repos.googleHealth.syncRows();
    const state = new Map(rows.map((row) => [row.data_type, row]));
    // A walk in progress (a cursor) is a backfill too, even of a metric read whole
    // before: a full sync's walk resumes on the next ordinary run.
    const backfillOf = (type: string): boolean =>
      options.full === true ||
      (state.get(type)?.backfilled_at ?? null) === null ||
      (state.get(type)?.backfill_before ?? null) !== null;

    // Daily summaries first: an interval type's history starts where theirs does.
    const ordered = [...GH_DAILY_TYPES, ...GH_ROLLUP_TYPES].filter((spec) => types.includes(spec));
    // Whether every daily metric's history is whole, read once the daily metrics
    // have run: an interval metric's backfill starts at their oldest day, so it is
    // only whole once theirs are.
    let dailyWhole: boolean | null = null;
    for (const spec of ordered) {
      const backfill = backfillOf(spec.type);
      // A full sync starts the walk over from today; otherwise it resumes.
      const cursor = options.full === true ? null : (state.get(spec.type)?.backfill_before ?? null);
      if (dailyWhole === null && spec.kind === "rollup") {
        dailyWhole = await dailyHistoriesWhole(repos, ordered);
      }
      await syncOne(ctx, plan, spec, { backfill, cursor, dailyWhole: dailyWhole ?? true }, summary);
      // A dead grant fails every metric the same way: stop asking.
      if (summary.errors.some((entry) => entry.code === "needs_reauth")) break;
    }
  } catch (error) {
    const code = googleHealthErrorCode(error);
    summary.errors.push({ type: "*", code });
    ctx.log.warn("sync.google_health.failed", { errorCode: code });
  }
  ctx.log.info("sync.google_health.done", {
    skipped: summary.skipped ?? "",
    synced: summary.synced.length,
    written: summary.written,
    removed: summary.removed,
    errors: summary.errors.length,
  });
  return summary;
}
