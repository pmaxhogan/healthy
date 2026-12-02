-- Healthy: keep the file behind a patient-portal letter, My Documents entry or
-- test-result scan once the MCP tool `get_portal_document_content` has fetched
-- it, so a second read (the next page of an eleven-page scan) costs no portal
-- request at all.
--
-- Apply with `npm run migrate:local` (Miniflare) or `npm run migrate:remote`
-- (production) BEFORE deploying code that depends on it.
--
-- Additive only: two new tables, nothing existing is rewritten.
--
-- `portal_document_files` is one row per document the tool has tried to fetch,
-- keyed exactly as its `portal_documents` row is (`document_key`, a keyed blind
-- of the health system and the document's identity -- never a portal id), and it
-- cascades with that row, which cascades with the health system. Plaintext on
-- purpose, and naming no one:
--
--   - `state`: 'fetching' while one call holds the fetch (`claimed_at` says
--     since when; a claim older than a few minutes is abandoned and may be
--     taken again), 'stored' once every chunk is written, or 'failed' with a
--     stable `error_code` (remembered for a few minutes so a confused client
--     cannot hammer the portal; `attempted_at` says when).
--   - `size` (bytes) and `chunks`: what a reader needs to rebuild the file
--     without first reading every chunk.
--   - `attempted_at`, `fetched_at`, `claimed_at`: unix seconds.
--   - `expires_at`: unix seconds after which a stored file is fetched again, or
--     NULL to keep it. Only a web page the portal served at a document's download
--     URL gets one (a day): unlike a TIFF or a PDF, a page cannot be told from an
--     error page by its bytes, so it is not trusted for good.
--
-- `portal_document_file_chunks` holds a stored file's bytes, as
-- `portal_message_attachment_chunks` (0014) does: each chunk is 576 KiB of the
-- file, base64'd, sealed and padded against
-- `portal_document_file_chunks.data_enc.<healthSystemId>:<document_key>:<seq>`,
-- so each seals to about 1.4 MB, under D1's 2,000,000-byte value limit. There is
-- no size ceiling: a file is as many chunks as it needs. The sealed column is
-- the last one.
--
-- A file is kept as long as its document row is, which is until the health
-- system is deleted: a document the portal stops listing keeps its file. (A
-- health system is soft-deleted, so its delete route clears these tables
-- explicitly, as it clears the attachments.)
CREATE TABLE portal_document_files (
  health_system_id TEXT NOT NULL,
  document_key     TEXT NOT NULL,
  state            TEXT NOT NULL,
  error_code       TEXT,
  size             INTEGER NOT NULL DEFAULT 0,
  chunks           INTEGER NOT NULL DEFAULT 0,
  claimed_at       INTEGER,
  attempted_at     INTEGER NOT NULL,
  fetched_at       INTEGER,
  expires_at       INTEGER,
  PRIMARY KEY (health_system_id, document_key),
  FOREIGN KEY (health_system_id, document_key)
    REFERENCES portal_documents (health_system_id, document_key) ON DELETE CASCADE,
  CHECK (state IN ('fetching', 'stored', 'failed')),
  CHECK (state <> 'failed' OR error_code IS NOT NULL),
  CHECK (state <> 'stored' OR fetched_at IS NOT NULL),
  CHECK (state <> 'fetching' OR claimed_at IS NOT NULL),
  CHECK (size >= 0 AND chunks >= 0)
);

CREATE TABLE portal_document_file_chunks (
  health_system_id TEXT NOT NULL,
  document_key     TEXT NOT NULL,
  seq              INTEGER NOT NULL,
  data_enc         TEXT NOT NULL,
  PRIMARY KEY (health_system_id, document_key, seq),
  FOREIGN KEY (health_system_id, document_key)
    REFERENCES portal_document_files (health_system_id, document_key) ON DELETE CASCADE
);
