-- agboss:safety online-safe
-- agboss:min-reader 2
-- The 0.1.4 store train (agbossjs/agboss#1628): applied by `agboss migrate db` (or `agboss-postgres migrate`) to a
-- 0.1.3 database, after 0002_0_1_3_steer_fence. Every statement is IF NOT EXISTS, so it is written to rerun; it is
-- additive, so a 0.1.3 instance still running reads and writes its rows unchanged (its beats take the default).

-- Whether an instance runs the background duties (agbossjs/agboss#1614, `BuildBeat.isWorker`): `false` for an `Api`
-- instance, whose row keeps its build's snapshot alive but is no live worker — `liveBuilds` counts workers only.
-- A row written by 0.1.3 is a worker (the default), as it always counted.
ALTER TABLE agboss_build_instances ADD COLUMN IF NOT EXISTS is_worker boolean NOT NULL DEFAULT true;
