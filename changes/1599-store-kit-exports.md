---
section: Changed
issue: 1599
---

**The core's store kit instead of restated copies** (agbossjs/agboss#1599): a late write into an erased tree is refused by the core's `erasedWriteOf`, the special write channels' indexes are the core's `WRITES_IDX_MAP`, and `PostgresCheckpointSaver` declares `implements LatestByStepCheckpointSaver`. No behaviour changes.
