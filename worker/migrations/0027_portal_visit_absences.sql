-- Healthy: count a stored portal visit's absences before calling it missing.
--
-- Apply with `npm run migrate:local` (Miniflare) or `npm run migrate:remote`
-- (production) BEFORE deploying code that depends on it.
--
-- Additive only: one column with a constant default, so no row is rewritten.
--
-- A portal linked to another organisation's record lists that organisation's
-- visits on some sessions and not on others, so one read without a visit is not
-- evidence it was cancelled: the old rule marked such a visit `missing` on the
-- first read that left it out, and logged `no_longer_listed` / `reappeared`
-- every time a session flipped. `absent_reads` is the number of consecutive
-- reads that could confirm an absence and did not list the visit
-- (worker/src/db/repos/portal-visits.ts): 1 while one is pending, 2 once it is
-- `missing` under this rule. A `missing` row left at 0 was marked by the old
-- rule, so its return is not news and is recorded silently.

ALTER TABLE portal_visits ADD COLUMN absent_reads INTEGER NOT NULL DEFAULT 0;
