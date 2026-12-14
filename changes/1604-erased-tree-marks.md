---
section: Fixed
issue: 1604
---

**An erased tree takes no mark** (agbossjs/agboss#1604, #1471 decision 25): once `markErased` set a tree's `erased_at`,
`requestPause`, `requestCancel`, `requestStop`, `unpause`, `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold`
and `clearSteer` are refused with `ExecutionError.Erased` naming the writer, nothing written — no mark, no reason, no
history row. The check is the first statement of each write's transaction, on the fence row locked `FOR UPDATE`, so a
write racing the erasure either is waited for and cleared, or reads the tombstone. `markErased` also clears the
framework's hold (`hold_reason`, `hold_build`, `held_at`, `lift_at`; `hold_epoch` and the fence stay) in its one
statement, a repeat included. No migration.
