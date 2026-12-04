---
section: Added
issue: 1458
---

**The framework's hold of a tree on the lease row** (agbossjs/agboss#1458, ADR-0040): `PostgresExecutionLeaseRepository` implements `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold` and `listFrameworkHolds` on new columns of `agboss_execution_leases` (`hold_reason`, `hold_build`, `held_at`, `lift_at`, `hold_epoch`), a slot of its own beside the operator's pause. A raise is once (the first reason stays), `hold_epoch` only rises, the root lease's token is fenced in the same statement and a `reclaim` or a cluster sync under a hold inherits the fence; a lift latches `lift_at` once so a retry reads the same time; `listFrameworkHolds` is a byte-ordered keyset on a partial index.
