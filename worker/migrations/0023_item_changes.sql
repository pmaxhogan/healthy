-- Healthy: remember when each item of the record was first seen and how it
-- changed, so an assistant can ask "what is new or changed since T" and get
-- an answer that survives a sync outage and an old clinical date.
--
-- Apply with `npm run migrate:local` (Miniflare) or `npm run migrate:remote`
-- (production) BEFORE deploying code that depends on it.
--
-- Additive only: three new tables, filled from the existing ones by plain
-- INSERT ... SELECT. Nothing existing is rewritten, and every statement is
-- safe to run twice (`CREATE ... IF NOT EXISTS`, `INSERT OR IGNORE`).
--
-- Why side tables and not columns on the caches: `fhir_cache` rows expire
-- (`purgeExpired`, eight days) and are deleted on disconnect, and the next
-- refresh re-inserts them as if new. These tables are never purged with the
-- cache; only deleting the health system removes them (ON DELETE CASCADE).
--
-- Nothing here names anyone or says anything clinical. Keys are the source
-- tables' own keyed blinds (`fhir_cache.resource_id`, `portal_messages.
-- message_key` / `thread_key`, `portal_visits.csn`); `status` is a short code
-- from a fixed vocabulary (a FHIR status code, a portal visit status, `read` /
-- `unread`), guarded in code (`worker/src/db/repos/item-changes.ts`);
-- `change_digest` is a keyed digest; the rest are times. No sealed column.
--
-- `item_registry`: one row per item ever seen. `first_seen_at` is NULL for an
-- item that was already there when tracking began for its (health system,
-- type) -- see `item_tracking` -- and is never faked. `last_changed_at` is the
-- time of the item's latest change event, NULL until it has one.
CREATE TABLE IF NOT EXISTS item_registry (
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  item_type        TEXT NOT NULL,
  item_key         TEXT NOT NULL,
  group_key        TEXT,
  status           TEXT,
  change_digest    TEXT,
  first_seen_at    INTEGER,
  last_changed_at  INTEGER,
  PRIMARY KEY (health_system_id, item_type, item_key)
) WITHOUT ROWID;

-- `item_changes`: append-only, one row per change the sync detected. `at` is
-- the server's detection time, never a clinical date; `seq` is the cursor a
-- caller pages by (assigned at insert, inside the commit that wrote the item,
-- so a row is never visible before its seq is final). `kind` is not CHECKed
-- here so a new kind does not need a rebuild of a log that must never be
-- rebuilt; the repo writes only its own fixed vocabulary.
CREATE TABLE IF NOT EXISTS item_changes (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  at               INTEGER NOT NULL,
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  item_type        TEXT NOT NULL,
  item_key         TEXT NOT NULL,
  kind             TEXT NOT NULL,
  status           TEXT,
  previous_status  TEXT
);
CREATE INDEX IF NOT EXISTS item_changes_at ON item_changes (at);

-- `item_tracking`: per (health system, type), when change tracking began. A
-- pair with no row is in baseline mode: its next successful pass registers
-- what it sees with no first-seen time and emits nothing, then writes the row.
CREATE TABLE IF NOT EXISTS item_tracking (
  health_system_id TEXT NOT NULL REFERENCES health_systems (id) ON DELETE CASCADE,
  item_type        TEXT NOT NULL,
  tracking_since   INTEGER NOT NULL,
  PRIMARY KEY (health_system_id, item_type)
) WITHOUT ROWID;

-- Baseline: everything already cached is registered with no first-seen time
-- and no change event. The tracked FHIR types are `TRACKED_FHIR_TYPES` in
-- worker/src/db/repos/item-changes.ts; a unit test holds this list to it.
-- `status` and `change_digest` start NULL and are filled silently by the next
-- pass that sees the item.
INSERT OR IGNORE INTO item_registry
  (health_system_id, item_type, item_key, group_key, status, change_digest,
   first_seen_at, last_changed_at)
SELECT health_system_id, resource_type, resource_id, NULL, NULL, NULL, NULL, NULL
  FROM fhir_cache
 WHERE resource_type IN ('Patient', 'Encounter', 'Condition', 'Observation',
                         'MedicationRequest', 'MedicationDispense', 'AllergyIntolerance',
                         'Immunization', 'Procedure', 'DiagnosticReport',
                         'DocumentReference', 'CarePlan', 'CareTeam', 'Goal', 'Device',
                         'Coverage', 'ServiceRequest', 'Specimen');

INSERT OR IGNORE INTO item_registry
  (health_system_id, item_type, item_key, group_key, status, change_digest,
   first_seen_at, last_changed_at)
SELECT health_system_id, 'portal_message', message_key, thread_key, NULL, NULL, NULL, NULL
  FROM portal_messages;

INSERT OR IGNORE INTO item_registry
  (health_system_id, item_type, item_key, group_key, status, change_digest,
   first_seen_at, last_changed_at)
SELECT health_system_id, 'portal_visit', csn, NULL, NULL, NULL, NULL, NULL
  FROM portal_visits;

-- Tracking begins now for every pair whose items are registered above: a pair
-- whose last good pass is not reflected in the registry (its cache was purged
-- by an outage, or cleared by a disconnect) must stay in baseline, or its next
-- pass would report the whole chart as new.
--   - a FHIR type whose last full-refresh pass succeeded within the cache's
--     eight-day lifetime, was not cut short (Epic codes 4135, 4127, 59133; see
--     CUT_SHORT_WARNING_CODES), for a health system that still has live cached rows;
--   - a FHIR type with live cached rows (only a successful pass writes them --
--     except Encounter, which the hourly calendar sync also writes from a
--     partial window, so Encounter counts only through the first rule);
--   - a Message Center whose last read succeeded and was COMPLETE (its messages
--     are never purged, and are cleared together with that sync row). A portal
--     that is permanently partial for a standing reason starts tracking on its
--     first qualifying hourly read after deploy instead;
--   - a portal with stored visits, or one that has answered a signed-in read,
--     is active and has no failing visit-list streak. Not "visits are stored"
--     alone: a portal with no upcoming visits would then treat its first one
--     as baseline.
INSERT OR IGNORE INTO item_tracking (health_system_id, item_type, tracking_since)
SELECT s.health_system_id, s.resource_type, CAST(strftime('%s', 'now') AS INTEGER)
  FROM fhir_sync_state s
 WHERE s.last_ok = 1
   AND s.last_full_at > CAST(strftime('%s', 'now') AS INTEGER) - 8 * 86400
   AND EXISTS (SELECT 1 FROM fhir_cache c
                WHERE c.health_system_id = s.health_system_id
                  AND c.expires_at > CAST(strftime('%s', 'now') AS INTEGER))
   AND NOT EXISTS (SELECT 1 FROM json_each(s.warnings_json) w
                    WHERE json_extract(w.value, '$.code') IN ('4135', '4127', '59133'))
   AND s.resource_type IN ('Patient', 'Encounter', 'Condition', 'Observation',
                           'MedicationRequest', 'MedicationDispense', 'AllergyIntolerance',
                           'Immunization', 'Procedure', 'DiagnosticReport',
                           'DocumentReference', 'CarePlan', 'CareTeam', 'Goal', 'Device',
                           'Coverage', 'ServiceRequest', 'Specimen');

INSERT OR IGNORE INTO item_tracking (health_system_id, item_type, tracking_since)
SELECT DISTINCT c.health_system_id, c.resource_type, CAST(strftime('%s', 'now') AS INTEGER)
  FROM fhir_cache c
 WHERE c.expires_at > CAST(strftime('%s', 'now') AS INTEGER)
   AND NOT EXISTS (SELECT 1 FROM fhir_sync_state s, json_each(s.warnings_json) w
                    WHERE s.health_system_id = c.health_system_id
                      AND s.resource_type = c.resource_type
                      AND json_extract(w.value, '$.code') IN ('4135', '4127', '59133'))
   AND resource_type IN ('Patient', 'Condition', 'Observation',
                         'MedicationRequest', 'MedicationDispense', 'AllergyIntolerance',
                         'Immunization', 'Procedure', 'DiagnosticReport',
                         'DocumentReference', 'CarePlan', 'CareTeam', 'Goal', 'Device',
                         'Coverage', 'ServiceRequest', 'Specimen');

INSERT OR IGNORE INTO item_tracking (health_system_id, item_type, tracking_since)
SELECT health_system_id, 'portal_message', CAST(strftime('%s', 'now') AS INTEGER)
  FROM portal_message_sync
 WHERE last_ok_at IS NOT NULL
   AND complete = 1;

INSERT OR IGNORE INTO item_tracking (health_system_id, item_type, tracking_since)
SELECT DISTINCT health_system_id, 'portal_visit', CAST(strftime('%s', 'now') AS INTEGER)
  FROM portal_visits;

INSERT OR IGNORE INTO item_tracking (health_system_id, item_type, tracking_since)
SELECT a.health_system_id, 'portal_visit', CAST(strftime('%s', 'now') AS INTEGER)
  FROM portal_accounts a
 WHERE a.last_ok_at IS NOT NULL
   AND a.session_state = 'active'
   AND NOT EXISTS (SELECT 1 FROM sync_failures f
                    WHERE f.subject = 'portal:' || a.health_system_id
                      AND f.check_name = 'visits');
