---
section: Added
issue: 1628
---

**The record and build stores follow the core's 0.1.4 contract** (agbossjs/agboss#1628, #1614, #1661, #1689):
`appendIfRunAbsent` writes a run's record once however many instances race (the run's advisory lock, no unique
index over old data), `pruneThreadTurns` prunes the ended records of an active thread past `keepLatest` with the
pause answers of their runs and the status history from before the oldest record kept, `forgetExecutionBuilds`
removes the build identity of ended trees, and a build beat's `isWorker` keeps an `Api` instance out of
`liveBuilds`. Migration 0003 adds `agboss_build_instances.is_worker` (default `true`, so a 0.1.3 row counts as
before); it is annotated `online-safe`, so a 0.1.3 instance may keep running while it is applied.

The audit log reads the `traceparent` the core writes on a takeover and a hand-over (agbossjs/agboss#1611); 0.1.3
refused such a row.
