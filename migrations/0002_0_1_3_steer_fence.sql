-- The 0.1.3 store train (agbossjs/postgres#154): applied by `agboss migrate db` (or `agboss-postgres migrate`) to a
-- 0.1.2 database, after 0001_baseline_0_1_2. Every statement is IF NOT EXISTS, so it is written to rerun; both are
-- additive, so a 0.1.2 instance still running reads and writes its rows unchanged.

-- An operator's pending directive on the tree's fence row (agbossjs/agboss#1529, `app.steer`): JSON with no actor,
-- strings NUL-escaped; NULL while the tree has none, cleared by phase 2 of an erasure (a payload of the data map).
ALTER TABLE agboss_tree_fences ADD COLUMN IF NOT EXISTS pending_steer jsonb;

-- A pause found by its id across tenants (agbossjs/agboss#1520, `PauseFilter.pauseId`): the one lookup a channel
-- transport makes to learn a pause's tenant from the id its button or comment carries — an index, never a scan.
CREATE INDEX IF NOT EXISTS agboss_pauses_by_pause_id ON agboss_pauses (pause_id, seq);
