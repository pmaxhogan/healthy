-- Healthy: why a patient-portal message read was only partial.
--
-- Apply with `npm run migrate:local` (Miniflare) or `npm run migrate:remote`
-- (production) BEFORE deploying code that depends on it.
--
-- Additive only: one column on `portal_message_sync`, which holds one row per
-- health system and has no sealed column, so the "sealed payload columns stay
-- last" rule does not apply. Rows written before this keep `[]`, which reads as
-- "no reason recorded", exactly what a row that predates the column knows.
--
-- `gaps_json` is a JSON array of `{folder, reason, count}`: the portal's folder
-- name, a stable reason code (`external_org_unsummarised`, `messages_unparsed`,
-- `thread_unparsed`, `undated`, `list_short`) and how many. Codes and counts
-- only, never an organisation's name or anything from a message.

ALTER TABLE portal_message_sync ADD COLUMN gaps_json TEXT NOT NULL DEFAULT '[]';
