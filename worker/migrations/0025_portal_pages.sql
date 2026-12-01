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
-- Rows are kept until the health system is deleted: an item is part of the record.
CREATE TABLE portal_referrals (
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  referral_key     TEXT NOT NULL,
  status           TEXT NOT NULL,
  -- A keyed digest of the identity and the list entry the stored details were
  -- read for: when the list entry moves, the details are read again. The
  -- failed pair is the same digest for a details call that failed, and when:
  -- that entry's details are not asked for again for a day.
  details_digest   TEXT,
  details_failed_digest TEXT,
  details_failed_at INTEGER,
  first_party      INTEGER NOT NULL DEFAULT 1,
  content_hash     TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'active',
  missing_since    INTEGER,
  fetched_at       INTEGER NOT NULL,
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
  fetched_at       INTEGER NOT NULL,
  payload_enc      TEXT NOT NULL,
  PRIMARY KEY (health_system_id, order_key),
  CHECK (state IN ('active', 'missing')),
  CHECK (state <> 'missing' OR missing_since IS NOT NULL),
  CHECK (first_party IN (0, 1))
);

-- `group_key` is set for a result scan: a keyed blind of the test result it
-- belongs to, so a result that was not re-read this pass keeps its scans.
--
-- `absent_reads` counts the complete reads in a row that did not return a My
-- Documents row: its list is paged by a position the portal keeps in the
-- session, so one read can come back short without any error, and a row is
-- flagged missing only when a second complete read agrees.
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
-- where the page's JSON belongs: past a few, the page is reported unsupported
-- and probed once a day.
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
  unavailable_streak INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (health_system_id, page),
  CHECK (page IN ('referrals', 'orders', 'documents')),
  CHECK (complete IN (0, 1)),
  CHECK (unavailable_streak >= 0)
);
