---
section: Fixed
issue: 1472
---

**Fixes of the first run on a real PostgreSQL 16** (agbossjs/agboss#1472, #1471, agbossjs/postgres#92): `requestPause` passed its parameters one position short (every external pause failed with "could not determine data type of parameter $3"); `pauseOf` dropped the framework hold; the erasure's run listing used an `ORDER BY` that a `SELECT DISTINCT` refuses; the child queue's watch failed to open behind the core's effect-guard proxy of the connection; a write of a history row, a pause, a queued child or a key of the tree's shared state is refused once its tree is erased (decision 25); a business key's fingerprint is a payload and goes with an erasure; a mailbox rewritten in place keeps its recipient in `actor_ids`.
