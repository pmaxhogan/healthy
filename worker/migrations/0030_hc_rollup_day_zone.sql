-- Healthy: find a day rollup built for another zone without reading them all.
--
-- Apply with `npm run migrate:local` (Miniflare) or `npm run migrate:remote`
-- (production) BEFORE deploying code that depends on it.
--
-- Additive only: one index, over a table of a few thousand rows a year, so it
-- is built in well under a second.
--
-- Every Health Connect tool call asks whether day rollups built for another
-- zone are still there (`storeBacklog`, worker/src/hc/store/read.ts): the
-- `timezone` setting changed and the runner has not been round yet. The answer
-- is nearly always no, and with nothing to seek on that "no" was reached by
-- reading every day rollup of the phone, through a table whose rows carry the
-- sealed payload. With this index a digest other than the current one is one
-- seek below it and one above.
--
-- `hc_rollup_day` is WITHOUT ROWID, so the index holds the row's key and
-- nothing of its payload.

CREATE INDEX hc_rollup_day_zone ON hc_rollup_day (device_id, tz_digest);
