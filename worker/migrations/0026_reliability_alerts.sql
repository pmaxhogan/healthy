-- Healthy: alerts for the failures that used to be only a log line.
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
