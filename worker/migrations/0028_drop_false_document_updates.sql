-- Healthy: remove the `updated` changes a bug logged for documents that never changed.
--
-- Apply with `npm run migrate:local` (Miniflare) or `npm run migrate:remote`
-- (production). Safe before or after the code that stops the bug: it touches
-- only rows inside a closed time window that has already passed.
--
-- `item_changes` is append-only and never pruned. This is the one documented
-- exception, and a one-off, not a precedent: a bug logged changes that never
-- happened. Some vendors serve a DocumentReference attachment as a pre-signed
-- object-store link whose signature, date and expiry are minted afresh on every
-- search, and the change digest was taken over that url as served, so one full
-- refresh logged an `updated` change for every such document although nothing
-- in any of them had moved (worker/src/fhir/change-facts.ts now drops the
-- query string of an absolute attachment url from the digest, under
-- CHANGE_DIGEST_REVISION 2).
--
-- The false rows are identified by vendor, type, kind and a closed window, and
-- by nothing that names a health system: every `updated` DocumentReference
-- change of a `modmed` health system detected before 2026-12-02 06:00:00 UTC
-- (1796191200), the start of the first full refresh that could run the fix.
-- They were logged at 1796178244..1796178347. A real update to such a document
-- inside the window could not be told apart from them, and goes with them.
--
-- Each registry row whose `last_changed_at` one of them set (inside the same
-- window: 1796178000..1796191200) is then put back to the time of its latest
-- change still in the log, or NULL when it has none -- what it would hold had
-- the false change never been logged. A status change logged in the same
-- window is kept, and so is its time.

DELETE FROM item_changes
 WHERE item_type = 'DocumentReference'
   AND kind = 'updated'
   AND at < 1796191200
   AND health_system_id IN (SELECT id FROM health_systems WHERE vendor = 'modmed');

UPDATE item_registry
   SET last_changed_at = (
         SELECT MAX(c.at) FROM item_changes AS c
          WHERE c.health_system_id = item_registry.health_system_id
            AND c.item_type = item_registry.item_type
            AND c.item_key = item_registry.item_key
       )
 WHERE item_type = 'DocumentReference'
   AND last_changed_at BETWEEN 1796178000 AND 1796191200
   AND health_system_id IN (SELECT id FROM health_systems WHERE vendor = 'modmed');
