---
section: Fixed
issue: 1321
---

**Concurrent checkpoint writes of one super-step no longer deadlock** (agbossjs/agboss#1321): after
each `putWrites`, `PostgresCheckpointSaver` stored the tree's root on every pending write of the
checkpoint, every task's rows, in whatever order its plan read them. A root that joins many
children at once (example 14: 80 jobs, a worker killed, the root recovered) ran dozens of these
multi-row `UPDATE`s together, and two of them could wait on each other: `deadlock detected`
(40P01) failed the root's recovery. The statement now writes only the task's own rows, skips rows
that already hold the root (the common case: the table's trigger stores it at insert), and locks
what it writes in key order; a `put` skips a checkpoint row that already holds its root. No
migration, no change to what is stored.
