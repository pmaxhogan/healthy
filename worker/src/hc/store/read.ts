/**
Reading the Health Connect store back: what the MCP tools and the rebuild
phase call. Nothing here writes.

Every reader takes a half-open window `[startMs, endMs)` in epoch
milliseconds and returns everything in it. There is no limit anywhere: a
caller that wants fewer rows asks for a narrower window or a coarser table
(hour and day rollups exist so that a year is a few hundred rows). Large
raw reads are fetched from D1 a page at a time, but all of it is returned.

Origins are package names to a caller and blinds in the database. A reader
that takes `origins` blinds them on the way in; one that returns rows of a
table without a payload naming the app (the rollups) resolves the blind
back through `listOrigins`, which opens one chunk per origin.
*/

import { blindHcOrigin, blinderFor } from "../../db/blind.ts";
import { all, one } from "../../db/client.ts";
import { getTimezone } from "../../db/settings.ts";
import { hrHourToPoints } from "../rollup/hr.ts";
import { recordStartMs } from "../wire.ts";

import { CHUNK_COLUMNS, assembleChunks, hrMinuteAad, readChunks } from "./chunks.ts";
import { PARKED_PREFIX } from "./dirty.ts";
import { HOUR_MS, TYPE_HEART_RATE, compareText, hourOf, overlapsWindow, sortedBy } from "./keys.ts";
import { openJson, payloadAad } from "./sealed.ts";

import type { Ctx } from "../../db/client.ts";
import type { HrMinutePoint, HrSample } from "../rollup/hr.ts";
import type {
  BucketRollup,
  ExerciseSummary,
  HrHour,
  HrMinute,
  SleepNight,
} from "../rollup/types.ts";
import type { HcRecord } from "../wire.ts";
import type { ChunkRow } from "./chunks.ts";

export interface RecordWindow {
  deviceId: string;
  type: string;
  /** Inclusive, epoch ms. */
  startMs: number;
  /** Exclusive, epoch ms. */
  endMs: number;
  /** Package names. Omitted: every origin. */
  origins?: readonly string[] | undefined;
}

export interface OriginRef {
  /** The origin app's package name. */
  origin: string;
  originHash: string;
}

export interface HourRollupRow {
  hourUtc: number;
  origin: string;
  rollup: BucketRollup;
}

export interface DayRollupRow {
  /** `YYYY-MM-DD` in the configured zone. */
  day: string;
  origin: string;
  rollup: BucketRollup;
}

export interface HrMinuteRow {
  hourUtc: number;
  origin: string;
  minutes: HrMinute[];
}

export interface StoredSleepNight {
  /** The session's blinded record id: stable, and names nothing. */
  id: string;
  night: SleepNight;
}

export interface StoredExerciseSession {
  id: string;
  session: ExerciseSummary;
}

/** Chunk rows fetched per query: each carries a payload. */
const CHUNK_PAGE = 200;

/**
Which making of the rollups this code writes. Raised whenever what a rollup
holds changes in a way the rows already stored have to follow:

  2  a rollup says which UTC hours its records start in (`hours`), and a
     running count's lists the records that run past their hour
     (`crossing`): worker/src/hc/rollup/types.ts.

It is folded into `tz_digest`, so raising it does to every stored day rollup
exactly what a change of the `timezone` setting does, by the same code:
rows of an earlier revision are no longer returned by `readDayRollups`,
`storeBacklog` reports `rezonePending`, and the runner marks every day of
every type, deletes the old rows and rebuilds them, newest first, a budgeted
slice at a time (worker/src/hc/store/rebuild.ts, which also writes afresh
the hour rollups a day is built from when they are of an earlier making).
Nothing has to be run by hand, and the answers are right throughout: while
it lasts they are read from hour rollups and say `hc_store_pending`.
*/
const ROLLUP_REVISION = 2;

/**
The keyed digest that `hc_rollup_day.tz_digest` holds: of the zone a row was
built for, and of the revision of the rollups it was built as.
*/
export function tzDigest(ctx: Pick<Ctx, "env">, timeZone: string): Promise<string> {
  return blinderFor(ctx.env).digest(
    "hc_rollup_day.tz_digest",
    `${timeZone}\u{0}r${String(ROLLUP_REVISION)}`,
  );
}

/** The first hour that does not start before `endMs`. */
const endHourOf = (endMs: number): number => Math.ceil(endMs / HOUR_MS);

async function originHashes(
  ctx: Ctx,
  deviceId: string,
  origins: readonly string[] | undefined,
): Promise<string[] | null> {
  if (origins === undefined) return null;
  const blinder = blinderFor(ctx.env);
  return Promise.all(origins.map((origin) => blindHcOrigin(blinder, deviceId, origin)));
}

/** ` AND origin_hash IN (...)`, or nothing, with its bound value. */
function originClause(hashes: readonly string[] | null): { sql: string; values: string[] } {
  return hashes === null
    ? { sql: "", values: [] }
    : {
        sql: " AND origin_hash IN (SELECT value FROM json_each(?))",
        values: [JSON.stringify(hashes)],
      };
}

/**
Every chunk row one of the two scans matches, in key order, a page at a time.
*/
/** The two reads `readRecords` makes: which rows, and through which index. */
export const WINDOW_SCAN = {
  from: "hc_chunks",
  where: " AND hour_utc >= ? AND hour_utc < ?",
} as const;
/**
The earlier chunks that reach into a window starting at `startMs`.

A record is the half-open interval `[start, end)` and so is a window, so a
record of an earlier hour is in the window only if it ends AFTER the window
starts: `max_end_ms > startMs`, strictly. One that ends exactly on the
window's first instant has nothing in it. (A record with no length is the one
instant it sits on, and that instant is in its own hour's chunk, which the
window scan reads.) Such a chunk runs past the end of its own hour, and those
are exactly what the partial index `hc_chunks_spill` holds; the last
comparison repeats the index's predicate so that `INDEXED BY` can name it.
Left to choose, the planner walks `hc_chunks_range` through every earlier
chunk of the type.

`keysFirst`: the rows are found in the index alone and only then looked up
in the table (see `chunkScanSql`).
*/
export const SPILL_SCAN = {
  from: "hc_chunks INDEXED BY hc_chunks_spill",
  where: ` AND hour_utc < ? AND max_end_ms > ? AND max_end_ms > (hour_utc + 1) * ${String(HOUR_MS)}`,
  keysFirst: true,
} as const;

interface ChunkScan {
  from: string;
  where: string;
  keysFirst?: boolean;
}

/**
The statement one page of a chunk scan runs. Exported so its plan can be
asserted.

A `keysFirst` scan selects the page's primary keys in a subquery, which the
index answers by itself (the table is WITHOUT ROWID, so an index entry
carries the whole key), and joins the table to them for the payloads. Asked
for in one flat SELECT, SQLite fetches the table row of every index entry in
range before it tests `hour_utc` -- and the range is every later chunk of the
type that runs past its hour, so a read of an old window would open the
payload of each of them. Same order, same page, same bound values either way.
*/
export function chunkScanSql(scan: ChunkScan, extra = ""): string {
  const filter = `WHERE device_id = ? AND record_type = ?${scan.where}${extra}
            ORDER BY hour_utc, origin_hash, part LIMIT ?`;
  if (scan.keysFirst !== true) return `SELECT ${CHUNK_COLUMNS} FROM ${scan.from} ${filter}`;
  return `SELECT c.record_type, c.origin_hash, c.hour_utc, c.part, c.payload_enc, c.content_hash
            FROM (SELECT device_id, record_type, origin_hash, hour_utc, part FROM ${scan.from}
            ${filter}) AS k
           CROSS JOIN hc_chunks AS c
              ON c.device_id = k.device_id AND c.record_type = k.record_type
             AND c.origin_hash = k.origin_hash AND c.hour_utc = k.hour_utc AND c.part = k.part
           ORDER BY c.hour_utc, c.origin_hash, c.part`;
}

async function scanChunks(
  ctx: Ctx,
  deviceId: string,
  type: string,
  scan: ChunkScan,
  origin: { sql: string; values: string[] },
  values: readonly (string | number)[],
): Promise<ChunkRow[]> {
  const rows: ChunkRow[] = [];
  let after: { hour: number; origin: string; part: number } | null = null;
  for (;;) {
    const keyset: string = after === null ? "" : " AND (hour_utc, origin_hash, part) > (?, ?, ?)";
    const page: ChunkRow[] = await all<ChunkRow>(
      ctx.db
        .prepare(chunkScanSql(scan, `${origin.sql}${keyset}`))
        .bind(
          deviceId,
          type,
          ...values,
          ...origin.values,
          ...(after === null ? [] : [after.hour, after.origin, after.part]),
          CHUNK_PAGE,
        ),
    );
    rows.push(...page);
    const last = page.at(-1);
    if (last === undefined || page.length < CHUNK_PAGE) return rows;
    after = { hour: last.hour_utc, origin: last.origin_hash, part: last.part };
  }
}

/**
Every record of one type with anything in the window, by start time.

A record lives in the chunk of its start hour however long it runs, so the
window is read in two parts: the chunks whose hour is in it, and the earlier
chunks whose `max_end_ms` reaches into it (a night of sleep that began the
evening before; see `SPILL_SCAN` for exactly where the line is). Only
overlapping chunks are opened.
*/
export async function readRecords(ctx: Ctx, window: RecordWindow): Promise<HcRecord[]> {
  const { deviceId, type, startMs, endMs } = window;
  if (endMs <= startMs) return [];
  const origin = originClause(await originHashes(ctx, deviceId, window.origins));
  const startHour = hourOf(startMs);

  const inWindow = await scanChunks(ctx, deviceId, type, WINDOW_SCAN, origin, [
    startHour,
    endHourOf(endMs),
  ]);
  const spilling = await scanChunks(ctx, deviceId, type, SPILL_SCAN, origin, [startHour, startMs]);

  // Both scans return every row of each chunk they match, so a chunk that
  // outgrew one row is whole here (worker/src/hc/store/chunks.ts).
  const chunks = await assembleChunks(ctx, deviceId, [...spilling, ...inWindow]);
  const records = chunks.flatMap((stored) =>
    stored.records.filter((record) => overlapsWindow(record, startMs, endMs)),
  );
  return sortedBy(records, (left, right) => recordStartMs(left) - recordStartMs(right));
}

/**
The origins of one record type, each with the hour of its first chunk.

`hc_chunks` is clustered on its key, so its rows ARE the table: asking for
`min(hour_utc) ... GROUP BY origin_hash` walks every row of the type, payload
and all -- twenty thousand of them for a year of heart rate, a couple of
seconds on a cold database -- to name two apps. This seeks instead: the next
origin after the last one found, then that origin's first hour, a few rows an
origin however much it has written. A chunk's first row is always part 0
(worker/src/hc/store/chunks.ts), so an origin's first row is that hour's.
Bound: device, type.
*/
export const LIST_ORIGINS_SQL = `WITH RECURSIVE o (origin_hash) AS (
         SELECT min(origin_hash) FROM hc_chunks
          WHERE device_id = ?1 AND record_type = ?2
          UNION ALL
         SELECT (SELECT min(c.origin_hash) FROM hc_chunks AS c
                  WHERE c.device_id = ?1 AND c.record_type = ?2
                    AND c.origin_hash > o.origin_hash)
           FROM o WHERE o.origin_hash IS NOT NULL
       )
       SELECT o.origin_hash,
              (SELECT min(c.hour_utc) FROM hc_chunks AS c
                WHERE c.device_id = ?1 AND c.record_type = ?2
                  AND c.origin_hash = o.origin_hash AND c.part = 0) AS hour_utc
         FROM o WHERE o.origin_hash IS NOT NULL`;

/**
The origin apps that have written records of one type, with their package
names -- which exist only inside sealed payloads, so one chunk per origin is
opened to read them.
*/
export async function listOrigins(ctx: Ctx, deviceId: string, type: string): Promise<OriginRef[]> {
  const firsts = await all<{ origin_hash: string; hour_utc: number }>(
    ctx.db.prepare(LIST_ORIGINS_SQL).bind(deviceId, type),
  );
  const keys = firsts.map((row) => ({ type, originHash: row.origin_hash, hourUtc: row.hour_utc }));
  const chunks = await readChunks(ctx, deviceId, keys);
  const origins: OriginRef[] = Array.from(chunks.values(), (stored) => ({
    origin: stored.origin,
    originHash: stored.key.originHash,
  }));
  return sortedBy(origins, (left, right) => compareText(left.origin, right.origin));
}

/** Every record type a device has records of. */
export async function listTypes(ctx: Ctx, deviceId: string): Promise<string[]> {
  const rows = await all<{ record_type: string }>(
    ctx.db
      .prepare(
        "SELECT DISTINCT record_type FROM hc_chunks WHERE device_id = ? ORDER BY record_type",
      )
      .bind(deviceId),
  );
  return rows.map((row) => row.record_type);
}

async function originNames(ctx: Ctx, deviceId: string, type: string): Promise<Map<string, string>> {
  const refs = await listOrigins(ctx, deviceId, type);
  return new Map(refs.map((ref) => [ref.originHash, ref.origin]));
}

interface RollupRow {
  origin_hash: string;
  bucket: number | string;
  payload_enc: string;
}

/** The hour rollups of one type whose UTC hour starts in the window. */
export async function readHourRollups(ctx: Ctx, window: RecordWindow): Promise<HourRollupRow[]> {
  const { deviceId, type } = window;
  const origin = originClause(await originHashes(ctx, deviceId, window.origins));
  const rows = await all<RollupRow>(
    ctx.db
      .prepare(
        `SELECT origin_hash, hour_utc AS bucket, payload_enc FROM hc_rollup_hour
          WHERE device_id = ? AND record_type = ? AND hour_utc >= ? AND hour_utc < ?${origin.sql}
          ORDER BY hour_utc, origin_hash`,
      )
      .bind(
        deviceId,
        type,
        Math.ceil(window.startMs / HOUR_MS),
        endHourOf(window.endMs),
        ...origin.values,
      ),
  );
  if (rows.length === 0) return [];
  const names = await originNames(ctx, deviceId, type);
  return Promise.all(
    rows.map(async (row) => ({
      hourUtc: Number(row.bucket),
      origin: names.get(row.origin_hash) ?? "",
      rollup: (await openJson(
        ctx,
        row.payload_enc,
        payloadAad("hc_rollup_hour", deviceId, type, row.origin_hash, row.bucket),
      )) as BucketRollup,
    })),
  );
}

export interface DayWindow {
  deviceId: string;
  type: string;
  /** Inclusive, `YYYY-MM-DD`. */
  startDay: string;
  /** Inclusive, `YYYY-MM-DD`. */
  endDay: string;
  origins?: readonly string[] | undefined;
}

/**
The day rollups of one type for the days asked for, in the configured zone.

Only rows built for the zone now configured are returned. After the
`timezone` setting changes, every day is rebuilt; until the runner has got
to a day it is absent here rather than answered for the old zone, and
`storeBacklog` says there is still work outstanding.
*/
export async function readDayRollups(ctx: Ctx, window: DayWindow): Promise<DayRollupRow[]> {
  const { deviceId, type } = window;
  const origin = originClause(await originHashes(ctx, deviceId, window.origins));
  const digest = await tzDigest(ctx, await getTimezone(ctx));
  const rows = await all<RollupRow>(
    ctx.db
      .prepare(
        `SELECT origin_hash, day AS bucket, payload_enc FROM hc_rollup_day
          WHERE device_id = ? AND record_type = ? AND day >= ? AND day <= ? AND tz_digest = ?${origin.sql}
          ORDER BY day, origin_hash`,
      )
      .bind(deviceId, type, window.startDay, window.endDay, digest, ...origin.values),
  );
  if (rows.length === 0) return [];
  const names = await originNames(ctx, deviceId, type);
  return Promise.all(
    rows.map(async (row) => ({
      day: String(row.bucket),
      origin: names.get(row.origin_hash) ?? "",
      rollup: (await openJson(
        ctx,
        row.payload_enc,
        payloadAad("hc_rollup_day", deviceId, type, row.origin_hash, row.bucket),
      )) as BucketRollup,
    })),
  );
}

interface HrRow {
  origin_hash: string;
  hour_utc: number;
  payload_enc: string;
}

/** The per-minute heart-rate rows of the hours `[startHour, endHour)`, by blinded origin. */
async function hrHours(
  ctx: Ctx,
  deviceId: string,
  startHour: number,
  endHour: number,
  origin: { sql: string; values: string[] },
): Promise<{ hourUtc: number; originHash: string; hour: HrHour }[]> {
  const rows = await all<HrRow>(
    ctx.db
      .prepare(
        `SELECT origin_hash, hour_utc, payload_enc FROM hc_hr_minute
          WHERE device_id = ? AND hour_utc >= ? AND hour_utc < ?${origin.sql}
          ORDER BY hour_utc, origin_hash`,
      )
      .bind(deviceId, startHour, endHour, ...origin.values),
  );
  return Promise.all(
    rows.map(async (row) => ({
      hourUtc: row.hour_utc,
      originHash: row.origin_hash,
      hour: (await openJson(
        ctx,
        row.payload_enc,
        hrMinuteAad(deviceId, row.origin_hash, row.hour_utc),
      )) as HrHour,
    })),
  );
}

/**
Heart rate at one-minute resolution: the rows of every UTC hour the window
touches, whole. A caller that wants only the window's own minutes filters
on `hourUtc * 3_600_000 + m * 60_000`.
*/
export async function readHrMinutes(
  ctx: Ctx,
  window: Omit<RecordWindow, "type">,
): Promise<HrMinuteRow[]> {
  const { deviceId } = window;
  if (window.endMs <= window.startMs) return [];
  const origin = originClause(await originHashes(ctx, deviceId, window.origins));
  const rows = await hrHours(
    ctx,
    deviceId,
    hourOf(window.startMs),
    endHourOf(window.endMs),
    origin,
  );
  if (rows.length === 0) return [];
  const names = await originNames(ctx, deviceId, TYPE_HEART_RATE);
  return rows.map((row) => ({
    hourUtc: row.hourUtc,
    origin: names.get(row.originHash) ?? "",
    minutes: row.hour.minutes,
  }));
}

/**
One heart-rate point per minute in `[startMs, endMs]`, for joining to a
night or a session: the minute means of the session's own origin when it
measured heart rate there, and of every origin otherwise. Mixing a watch's
minutes with a second device's would count the overlap twice.

Each point carries its minute's lowest and highest sample and how many
samples there were, so that what a summary calls the session's `min`, `max`
and `n` are the samples' and not the minute means'.
*/
export async function readHrPoints(
  ctx: Ctx,
  deviceId: string,
  startMs: number,
  endMs: number,
  preferOriginHash: string,
): Promise<HrSample[]> {
  const rows = await hrHours(ctx, deviceId, hourOf(startMs), hourOf(endMs) + 1, {
    sql: "",
    values: [],
  });
  const own = rows.filter((row) => row.originHash === preferOriginHash);
  const points: HrMinutePoint[] = (own.length > 0 ? own : rows).flatMap((row) =>
    hrHourToPoints(row.hourUtc, row.hour),
  );
  const inWindow = points
    .filter((point) => point.t >= startMs && point.t <= endMs)
    .map(({ t, mean, min, max, n }) => ({ t, bpm: mean, min, max, n }));
  return sortedBy(inWindow, (left, right) => left.t - right.t);
}

interface SessionRow {
  record_id_blind: string;
  payload_enc: string;
}

/**
The sessions of one summary table with anything in a window, by start.

A session overlaps a window when it starts before the window ends and ends at
or after it starts. Read along the start index, that walked every session
before the window's end -- every night there has ever been, for last week's --
and fetched each row to look at its end. Sessions end in nearly the order they
start, so this reads by `end_ms` instead (`<table>_end`, migration 0031): it
begins at the first session that could reach the window and stops being
selective only for a window far in the past, and the index holds `start_ms`
too, so a session that does not overlap never costs its row. A session of any
length is found: nothing here assumes how long one may run.
Bound: device, the window's end, the window's start.
*/
export function sessionRowsSql(table: "hc_sleep_night" | "hc_exercise_session"): string {
  return `SELECT record_id_blind, payload_enc FROM ${table} INDEXED BY ${table}_end
          WHERE device_id = ? AND start_ms < ? AND end_ms >= ?
          ORDER BY start_ms, record_id_blind`;
}

async function sessionRows(
  ctx: Ctx,
  table: "hc_sleep_night" | "hc_exercise_session",
  window: Omit<RecordWindow, "type" | "origins">,
): Promise<{ id: string; payload: unknown }[]> {
  const rows = await all<SessionRow>(
    ctx.db.prepare(sessionRowsSql(table)).bind(window.deviceId, window.endMs, window.startMs),
  );
  return Promise.all(
    rows.map(async (row) => ({
      id: row.record_id_blind,
      payload: await openJson(
        ctx,
        row.payload_enc,
        payloadAad(table, window.deviceId, row.record_id_blind),
      ),
    })),
  );
}

/** Every sleep night with anything in the window, by start. */
export async function readSleepNights(
  ctx: Ctx,
  window: Omit<RecordWindow, "type" | "origins">,
): Promise<StoredSleepNight[]> {
  const rows = await sessionRows(ctx, "hc_sleep_night", window);
  return rows.map((row) => ({ id: row.id, night: row.payload as SleepNight }));
}

/** Every exercise session with anything in the window, by start. */
export async function readExerciseSessions(
  ctx: Ctx,
  window: Omit<RecordWindow, "type" | "origins">,
): Promise<StoredExerciseSession[]> {
  const rows = await sessionRows(ctx, "hc_exercise_session", window);
  return rows.map((row) => ({ id: row.id, session: row.payload as ExerciseSummary }));
}

export interface StoreBacklog {
  /** Batches accepted and waiting to be applied. */
  queuedBatches: number;
  /**
  Batches that could not be applied and are set aside, body kept. Their
  records are not in the store, so a non-zero count means data is missing
  until they are queued again.
  */
  parkedBatches: number;
  /** Rollups and summaries marked for rebuilding and not yet rebuilt. */
  dirty: number;
  /**
  Marks set aside because what they have to be rebuilt from will not open.
  Their rollup or summary is missing or out of date until that is fixed.
  */
  parkedMarks: number;
  /**
  True when day rollups built for another zone are still there: the
  `timezone` setting changed and the runner has not been round yet, so
  `readDayRollups` is answering with fewer days than there are.
  */
  rezonePending: boolean;
}

/**
What a device still has outstanding, in one statement.

Every Health Connect tool call runs this, so nothing in it may read in
proportion to what is stored. The last line is the one that did: "is there a
day rollup built for another zone" has no row to stop at when the answer is
no, which is nearly always, and so read every day rollup there is. A digest
that is not this one is below it or above it, and each of those is a seek on
`hc_rollup_day_zone` (migration 0030). Bound: device, the zone's digest, and
the two ends of the parked marks' kinds.
*/
export const STORE_BACKLOG_SQL = `SELECT (SELECT count(DISTINCT batch_id) FROM hc_ingest_queue
                  WHERE device_id = ?1 AND parked_at IS NULL) AS batches,
                (SELECT count(DISTINCT batch_id) FROM hc_ingest_queue
                  WHERE device_id = ?1 AND parked_at IS NOT NULL) AS parked,
                (SELECT count(*) FROM hc_dirty
                  WHERE device_id = ?1 AND (kind < ?3 OR kind >= ?4)) AS dirty,
                (SELECT count(*) FROM hc_dirty
                  WHERE device_id = ?1 AND kind >= ?3 AND kind < ?4) AS parkedMarks,
                (EXISTS (SELECT 1 FROM hc_rollup_day INDEXED BY hc_rollup_day_zone
                          WHERE device_id = ?1 AND tz_digest < ?2)
                 OR EXISTS (SELECT 1 FROM hc_rollup_day INDEXED BY hc_rollup_day_zone
                             WHERE device_id = ?1 AND tz_digest > ?2)) AS rezone`;

/**
What a device still has outstanding. Anything non-zero or true means an
answer from the rollups or the summaries may not include everything yet.
*/
export async function storeBacklog(ctx: Ctx, deviceId: string): Promise<StoreBacklog> {
  const digest = await tzDigest(ctx, await getTimezone(ctx));
  const row = await one<{
    batches: number;
    parked: number;
    dirty: number;
    parkedMarks: number;
    rezone: number;
  }>(ctx.db.prepare(STORE_BACKLOG_SQL).bind(deviceId, digest, PARKED_PREFIX, `${PARKED_PREFIX}~`));
  return {
    queuedBatches: row?.batches ?? 0,
    parkedBatches: row?.parked ?? 0,
    dirty: row?.dirty ?? 0,
    parkedMarks: row?.parkedMarks ?? 0,
    rezonePending: row?.rezone === 1,
  };
}
