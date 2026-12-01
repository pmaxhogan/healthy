/**
`cron_heartbeats`: when each cron schedule last started and last finished.

One row per schedule, written by that schedule's own invocations and read by
every invocation of every schedule (see `worker/src/sync/cron-heartbeat.ts`).
Timestamps only.
*/

import { all, batch, run } from "../client.ts";

import type { CronSchedule } from "../../sync/cron-schedules.ts";
import type { Ctx } from "../client.ts";

export interface CronHeartbeatRow {
  schedule: string;
  started_at: number;
  finished_at: number | null;
  /** Starts since the last finish, the one in progress included. */
  unfinished_starts: number;
}

/** What the check needs: every heartbeat, and the subjects of the open `cron_stale` alerts. */
export interface CronHeartbeatState {
  rows: CronHeartbeatRow[];
  openSubjects: Set<string>;
}

const SELECT_ROWS =
  "SELECT schedule, started_at, finished_at, unfinished_starts FROM cron_heartbeats";
const SELECT_OPEN = "SELECT subject FROM alerts WHERE kind = 'cron_stale' AND resolved_at IS NULL";

export function makeCronHeartbeatsRepo(ctx: Ctx) {
  return {
    /**
    Stamp a schedule as started, and read back everything the check needs, in
    one round trip.
    */
    async start(schedule: CronSchedule): Promise<CronHeartbeatState> {
      const now = ctx.now();
      const [, rows, open] = await batch<Record<string, unknown>>(ctx.db, [
        ctx.db
          .prepare(
            `INSERT INTO cron_heartbeats (schedule, started_at, unfinished_starts)
             VALUES (?, ?, 1)
             ON CONFLICT (schedule) DO UPDATE
               SET started_at = excluded.started_at,
                   unfinished_starts = cron_heartbeats.unfinished_starts + 1`,
          )
          .bind(schedule, now),
        ctx.db.prepare(SELECT_ROWS),
        ctx.db.prepare(SELECT_OPEN),
      ]);
      return {
        rows: (rows ?? []) as unknown as CronHeartbeatRow[],
        openSubjects: new Set((open ?? []).map((row) => String(row.subject))),
      };
    },

    /** The same read, with nothing stamped: for a request that checks on the crons. */
    async read(): Promise<CronHeartbeatState> {
      const [rows, open] = await batch<Record<string, unknown>>(ctx.db, [
        ctx.db.prepare(SELECT_ROWS),
        ctx.db.prepare(SELECT_OPEN),
      ]);
      return {
        rows: (rows ?? []) as unknown as CronHeartbeatRow[],
        openSubjects: new Set((open ?? []).map((row) => String(row.subject))),
      };
    },

    /** Stamp a schedule as finished. */
    async finish(schedule: CronSchedule): Promise<void> {
      await run(
        ctx.db
          .prepare(
            "UPDATE cron_heartbeats SET finished_at = ?, unfinished_starts = 0 WHERE schedule = ?",
          )
          .bind(ctx.now(), schedule),
      );
    },

    async list(): Promise<CronHeartbeatRow[]> {
      return all<CronHeartbeatRow>(ctx.db.prepare(SELECT_ROWS));
    },
  };
}
