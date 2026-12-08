-- Healthy: read the sleep nights and workouts of a window without every one before it.
--
-- Apply with `npm run migrate:local` (Miniflare) or `npm run migrate:remote`
-- (production) BEFORE deploying code that depends on it.
--
-- Additive only: two indexes over tables of a few hundred rows a year each.
--
-- A session is in a window when it starts before the window ends and ends at or
-- after it starts. With only `(device_id, start_ms)` to go by, the readers
-- (`sessionRowsSql`, worker/src/hc/store/read.ts) walked every session that
-- starts before the window's end and fetched each row, payload and all, to look
-- at its end: every night on record to answer for last week. These index the
-- end, with the start beside it, so a read begins at the first session that
-- could reach the window and fetches only the rows that do.
--
-- Both tables are WITHOUT ROWID, so an index holds the key and nothing of the
-- payload.

CREATE INDEX hc_sleep_night_end ON hc_sleep_night (device_id, end_ms, start_ms);
CREATE INDEX hc_exercise_session_end ON hc_exercise_session (device_id, end_ms, start_ms);
