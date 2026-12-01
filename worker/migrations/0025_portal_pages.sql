-- Healthy: keep three more of the patient portal's pages -- referrals, upcoming
-- orders, and documents (letters, My Documents, test-result scans) -- so the MCP
-- can serve them.
--
-- Apply with `npm run migrate:local` (Miniflare) or `npm run migrate:remote`
-- (production) BEFORE deploying code that depends on it.
--
-- Additive only: five new tables, nothing existing is rewritten.
--
-- The three item tables follow `portal_messages` (0013):
--
--   - The key is a keyed blind (worker/src/db/blind.ts) of the health system id
--     and the item's identity. A referral's identity is its referral number; an
--     order's, a letter's or a document's is a digest of its own immutable
--     content, because the portal's ids are per-session tokens with no evidence
--     they survive a new sign-in (worker/src/ehr/mychart/pages.ts).
--   - `payload_enc` is the parsed item (never portal markup), sealed and padded,
--     with the AAD bound to `<table>.payload_enc.<healthSystemId>:<key>`. It is
--     the LAST column: a large value spills to overflow pages, and a column after
--     it could only be read by walking them.
--   - `content_hash` is a keyed digest of the payload without the portal's fetch
--     handles, so an unchanged item is not re-sealed every hour, and a new
--     session's tokens do not make every row look changed.
--
-- Plaintext on purpose, and naming no one: `state` ('active', or 'missing' for an
-- item a complete read of its list stopped returning), `missing_since`,
-- `fetched_at` (when the row last changed), `first_party` (0 for a copy another
-- organisation linked to the chart showed: such a copy is never marked missing,
-- as with messages), and one fixed-vocabulary code per table where a filter or
-- change detection needs it -- a referral's `status` word ('open', 'closed',
-- 'code_<digits>' or 'unknown'), a document's `kind` and `unread` flag.
--
-- `row_ref` (every item table, and the result checks) is a keyed digest of the
-- portal's own id for the row (a document's dcsID|docID, a letter's id, an
-- order's id, a result's key): how two content-identical twins keep their
-- numbers from one read to the next (worker/src/ehr/mychart/pages.ts
-- `pairTwins`). A blind, never the id itself. `twin_group` (a keyed blind of
-- the identity without its ordinal) and `twin_ordinal` say which group a row
-- is a twin in and its number there, so a group's numbers in use are read
-- whole, gaps and all, never guessed.
--
-- Rows are kept until the health system is deleted: an item is part of the record.
CREATE TABLE portal_referrals (
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  referral_key     TEXT NOT NULL,
  status           TEXT NOT NULL,
  -- A keyed digest of the identity and the list entry the stored details were
  -- read for: when the list entry moves, the details are read again. The
  -- failed pair is the same digest for a details call that failed, and when:
  -- that entry's details are not asked for again for a day. A call the
  -- portal refused or failed (5xx, timeout) stops the pass's details and is
  -- a strike (`details_strikes`, the digest set, no time): the second strike
  -- in a row is a failure held back a day. `details_failing_since` is when
  -- this entry's details first failed and have not been read since: after
  -- three days the gap is reported as standing (`details_stuck`).
  details_digest   TEXT,
  details_failed_digest TEXT,
  details_failed_at INTEGER,
  details_strikes  INTEGER NOT NULL DEFAULT 0,
  details_failing_since INTEGER,
  first_party      INTEGER NOT NULL DEFAULT 1,
  content_hash     TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'active',
  missing_since    INTEGER,
  absent_reads     INTEGER NOT NULL DEFAULT 0,
  fetched_at       INTEGER NOT NULL,
  row_ref          TEXT,
  twin_group       TEXT,
  twin_ordinal     INTEGER,
  payload_enc      TEXT NOT NULL,
  PRIMARY KEY (health_system_id, referral_key),
  CHECK (state IN ('active', 'missing')),
  CHECK (state <> 'missing' OR missing_since IS NOT NULL),
  CHECK (first_party IN (0, 1))
);

CREATE TABLE portal_orders (
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  order_key        TEXT NOT NULL,
  first_party      INTEGER NOT NULL DEFAULT 1,
  content_hash     TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'active',
  missing_since    INTEGER,
  absent_reads     INTEGER NOT NULL DEFAULT 0,
  fetched_at       INTEGER NOT NULL,
  row_ref          TEXT,
  twin_group       TEXT,
  twin_ordinal     INTEGER,
  payload_enc      TEXT NOT NULL,
  PRIMARY KEY (health_system_id, order_key),
  CHECK (state IN ('active', 'missing')),
  CHECK (state <> 'missing' OR missing_since IS NOT NULL),
  CHECK (first_party IN (0, 1))
);

-- `group_key` is set for a result scan: a keyed blind of the test result it
-- belongs to, so a result that was not re-read this pass keeps its scans.
--
-- `absent_reads` (in all three item tables) counts the complete reads in a row
-- that did not return a row: a row is flagged missing only when a second
-- complete read agrees, because one read can come back short without any
-- error (My Documents is paged by a position the portal keeps in the session,
-- and a live read has blanked a field for one call).
--
-- The portal's fetch handles (its per-session tokens for the file) live in
-- `handle_enc`, sealed, outside `content_hash`, with `handle_digest` (keyed) to
-- tell when a read named different ones: they are refreshed on every read that
-- does, without re-sealing the item.
CREATE TABLE portal_documents (
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  document_key     TEXT NOT NULL,
  kind             TEXT NOT NULL,
  unread           INTEGER,
  group_key        TEXT,
  first_party      INTEGER NOT NULL DEFAULT 1,
  content_hash     TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'active',
  missing_since    INTEGER,
  absent_reads     INTEGER NOT NULL DEFAULT 0,
  fetched_at       INTEGER NOT NULL,
  handle_digest    TEXT,
  handle_enc       TEXT,
  row_ref          TEXT,
  twin_group       TEXT,
  twin_ordinal     INTEGER,
  payload_enc      TEXT NOT NULL,
  PRIMARY KEY (health_system_id, document_key),
  CHECK (kind IN ('letter', 'document', 'result_scan')),
  CHECK (unread IS NULL OR unread IN (0, 1)),
  CHECK (absent_reads >= 0),
  CHECK (state IN ('active', 'missing')),
  CHECK (state <> 'missing' OR missing_since IS NOT NULL),
  CHECK (first_party IN (0, 1))
);

-- Which test results have been opened to see whether they carry a scan, so each
-- is opened once (and again only when its list entry changes) rather than every
-- hour. A result with no scan leaves no `portal_documents` row, so without this
-- the backlog would never drain. A result whose details call failed is held
-- back a day (`failed_digest`, `failed_at`, and its stable `error_code`), so a
-- few that always fail cannot spend every pass's pace. Keys, digests, codes.
CREATE TABLE portal_result_checks (
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  result_key       TEXT NOT NULL,
  details_digest   TEXT,
  scans            INTEGER NOT NULL DEFAULT 0,
  checked_at       INTEGER,
  failed_digest    TEXT,
  failed_at        INTEGER,
  error_code       TEXT,
  -- As a referral's: strikes for calls the portal refused or failed, and when
  -- this result's details first failed without being read since.
  strikes          INTEGER NOT NULL DEFAULT 0,
  failing_since    INTEGER,
  row_ref          TEXT,
  twin_group       TEXT,
  twin_ordinal     INTEGER,
  -- 1 while the last complete results list did not include it.
  absent           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (health_system_id, result_key)
);

-- One row per (health system, page): how the last read of that page went, so an
-- MCP answer can say whether what it serves is current. Counts, stable codes and
-- `gaps_json` -- a list of {part, reason, count}, every value a fixed code or a
-- number (worker/src/ehr/mychart/pages.ts `PageGapReason`). Never a name.
--
-- `documents_count` (the documents page only) is how many My Documents the
-- last complete read of that list returned: a read a page or more shorter is
-- not trusted to flag anything (`shorter_than_last`). `unavailable_streak`
-- counts the passes in a row whose answer was a web page or a non-200 status
-- where the page's JSON belongs: once that run is three passes and a day long,
-- the page is reported failed (`portal_page_unavailable`) and probed once a day.
CREATE TABLE portal_page_sync (
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  page             TEXT NOT NULL,
  last_attempt_at  INTEGER NOT NULL,
  last_ok_at       INTEGER,
  last_error_code  TEXT,
  complete         INTEGER NOT NULL DEFAULT 1,
  count            INTEGER NOT NULL DEFAULT 0,
  gaps_json        TEXT NOT NULL DEFAULT '[]',
  documents_count  INTEGER,
  -- A short My Documents read's count and a keyed digest of the keys it
  -- returned: the next short read that agrees on both is accepted as the truth.
  short_count      INTEGER,
  short_digest     TEXT,
  -- When that run of agreeing short reads began, and how many passes it has
  -- had: an EMPTY one needs a day and three passes, not two reads.
  short_since      INTEGER,
  short_passes     INTEGER NOT NULL DEFAULT 0,
  -- When rows the reader could not parse first appeared, in an unbroken run of
  -- reads that had them: past three days the gap is reported as standing.
  unparsed_since   INTEGER,
  unavailable_streak INTEGER NOT NULL DEFAULT 0,
  -- When the current run of "answered with a page" passes began.
  unavailable_since INTEGER,
  PRIMARY KEY (health_system_id, page),
  CHECK (page IN ('referrals', 'orders', 'documents')),
  CHECK (complete IN (0, 1)),
  CHECK (unavailable_streak >= 0)
);
