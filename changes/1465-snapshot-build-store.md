---
section: Breaking
issue: 1465
---

**The snapshot and build store replaces the config versions** (agbossjs/agboss#1465, #863): `PostgresExecutionRecordRepository.builds` implements the core's `BuildStore` on the tables `agboss_snapshots` (once per application and snapshot hash), `agboss_builds` (a rank per build, monotonic per application, assigned under a per-application advisory lock; `activateBuild` moves a build to `MAX + 1`; each workflow's version and config hash, where drift is read), `agboss_build_instances` (liveness) and `agboss_execution_builds` (the build an execution started under and was last taken by; `stampExecution` is a compare-and-set on the rank, a lower rank never replaces a higher one). `strandedRoots`, `restingCounts` and `sweepSnapshots` (serialised against a registration; keeps what a live instance, a resting execution or a queued child names) are keyset or indexed. `agboss_config_versions`, `rememberConfig` and `configSnapshots` are gone, and so are the turn-scoring table `agboss_execution_scores` and its methods (`saveScore`, `meanScore`, `summary` and `unscored` refuse).
