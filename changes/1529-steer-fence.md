---
section: Added
issue: 1529
---

**An operator's pending directive on PostgreSQL** (agbossjs/agboss#1529, agbossjs/postgres#154): `pending_steer` on
`agboss_tree_fences` (migration `0002_0_1_3_steer_fence`, run `agboss migrate db` or `agboss-postgres migrate` on a
0.1.2 database), `recordSteer` / `pendingSteerOf` / `claimSteer` / `clearSteer` on the lease store — the refusals
(erased, erasure in phase 1, cancel or stop, the framework's hold) under the fence row's lock in one transaction with
the `steer` status row, a steer that seeds the row keeping its owner and thread — cleared by phase 2 of an erasure, and
the execution history's `steers[]` merged by id under the row's lock and kept by a save and a compaction, with their
actors' ids kept in the GIN-indexed `actor_ids` across a save that does not carry them, so an anonymisation finds them.
