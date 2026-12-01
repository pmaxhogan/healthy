-- Healthy: alerts for the failures that used to be only a log line, and for
-- the silences that used to be nothing at all.
--
-- `sync_failures.check_name` gets the steps of the scheduled run that can fail
-- on their own: the token keepalive, the Google Health read, the alert sweep and
-- the retention prune. Before this, a thrown keepalive skipped the rest of the
-- hour and said so only in `cron.failed`, and a prune that failed every time
-- stopped retention without a word. They are counted like any other pass (the
-- `sync` subject, or `google` for Google Health) and open the same failing-sync
-- card after three failures over an hour and a half.
--
-- SQLite cannot alter a CHECK, so the table is rebuilt the way 0019 built it:
-- copy every row, drop, rename. It is `WITHOUT ROWID` with the same primary
-- key, and nothing references it by foreign key. It holds a row only for a
-- pass that is failing right now, so it is empty or nearly so.
--
-- Codes and counts only. No message, no URL, nothing from a response.

CREATE TABLE sync_failures_new (
  subject         TEXT NOT NULL,
  check_name      TEXT NOT NULL,
  failures        INTEGER NOT NULL,
  first_failed_at INTEGER NOT NULL,
  last_failed_at  INTEGER NOT NULL,
  -- The code of the most recent failure. A code, never a message.
  last_error_code TEXT NOT NULL,
  PRIMARY KEY (subject, check_name),
  CHECK (failures > 0),
  CHECK (check_name IN (
    'calendar', 'refresh', 'visits', 'messages',
    'keepalive', 'google_health', 'alert_sweep', 'prune'
  ))
) WITHOUT ROWID;
INSERT INTO sync_failures_new
  (subject, check_name, failures, first_failed_at, last_failed_at, last_error_code)
  SELECT subject, check_name, failures, first_failed_at, last_failed_at, last_error_code
    FROM sync_failures;
DROP TABLE sync_failures;
ALTER TABLE sync_failures_new RENAME TO sync_failures;

-- `alerts` gets the kinds that watch for silence rather than for an error:
--
--   cron_stale       a cron schedule that has stopped starting, or stopped
--                    finishing (subject 'cron:<schedule>');
--   hc_upload_stale  a paired phone that has not uploaded for longer than the
--                    `hc_upload_stale_hours` setting (subject 'upload:<id>');
--   mail_rejected    a portal sign-in that waited for its emailed code in
--                    vain while inbound mail was being refused (subject 'mail');
--   hc_stuck         a phone's ingest runner that keeps running without
--                    making progress (subject 'hc_runner:<id>').
--
-- Each has a subject of its own, never 'device:<id>': one open alert per
-- subject is what the partial unique index enforces, and a phone that has
-- stopped uploading must not be hidden behind, or closed by, its parked-uploads
-- alert. The rebuild is 0019's, with `reason_code` carried over this time;
-- both indexes are recreated and nothing references `alerts` by foreign key.
CREATE TABLE alerts_new (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  -- 'health_system:<id>', 'portal:<id>', 'google', 'sync', 'device:<id>',
  -- 'cron:<schedule>', 'upload:<id>', 'mail' or 'hc_runner:<id>'.
  subject        TEXT NOT NULL,
  trello_card_id TEXT,
  opened_at      INTEGER NOT NULL,
  resolved_at    INTEGER,
  -- A stable error *code*, never a message.
  reason_code    TEXT,
  CHECK (kind IN (
    'reconnect', 'hc_parked', 'sync_failing',
    'cron_stale', 'hc_upload_stale', 'mail_rejected', 'hc_stuck'
  ))
);
INSERT INTO alerts_new (id, kind, subject, trello_card_id, opened_at, resolved_at, reason_code)
  SELECT id, kind, subject, trello_card_id, opened_at, resolved_at, reason_code FROM alerts;
DROP TABLE alerts;
ALTER TABLE alerts_new RENAME TO alerts;
CREATE UNIQUE INDEX alerts_open_subject ON alerts (subject) WHERE resolved_at IS NULL;
CREATE INDEX alerts_opened ON alerts (opened_at);

-- One row per cron schedule: when an invocation of it last started and last
-- finished. Each invocation stamps its own row and checks every row, so a
-- schedule that stops firing is noticed by the others (and by the admin UI's
-- requests, for when none fires at all). `unfinished_starts` counts the
-- starts since the last finish, the current one included: an invocation cut
-- off every time keeps it climbing while `started_at` stays fresh.
CREATE TABLE cron_heartbeats (
  schedule          TEXT PRIMARY KEY,
  started_at        INTEGER NOT NULL,
  finished_at       INTEGER,
  unfinished_starts INTEGER NOT NULL,
  CHECK (schedule IN ('hourly', 'full_refresh', 'portal_keepalive')),
  CHECK (unfinished_starts >= 0)
) WITHOUT ROWID;

-- Inbound mail refused by the email handler, one row per reason: how many,
-- and when the last one was. Bounded by construction (three rows, whatever an
-- unauthenticated sender does), and nothing about the mail itself: no sender,
-- no subject, no size. What it answers is "was mail refused while a sign-in
-- was waiting for its code".
CREATE TABLE mail_rejections (
  reason  TEXT PRIMARY KEY,
  count   INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  CHECK (reason IN ('too_large', 'parse_failed', 'not_allowed')),
  CHECK (count > 0)
) WITHOUT ROWID;

-- A daily Google Health metric that has never been read whole used to be asked
-- for its entire history in one paged read held in memory, every hour, and a
-- long history ran the hourly cron out of memory before anything after it
-- could run. The read now walks back through bounded windows, a few per run,
-- and `backfill_before` is where the walk has got to: everything on or after
-- it is stored. NULL when no walk is in progress. Not a cap: the walk goes on
-- until Google has nothing older.
ALTER TABLE google_health_sync ADD COLUMN backfill_before TEXT;
