---
section: Added
issue: 1628
---

**`PostgresRootExecutionQueueRepository`: the durable queue of root executions on PostgreSQL** (agbossjs/agboss#1628, #1614, ADR-0045):
every root `app.enqueue` accepts is a row of `agboss_root_execution_queue`, claimed by exactly one worker in one
`FOR UPDATE SKIP LOCKED` statement — the longest waiting first, only what the claiming build may start (#1465, #1665) and
whose payload codec it reads (#1689). A business key is decided in one transaction under an advisory lock (the unique index is
the net, never the answer), a withdrawal and a claim of one root never both win, and `watchQueued` is a `LISTEN` on the channel
every statement that queues a root notifies. An erasure deletes a root with no business key and tombstones a keyed one. The
store answers `holdsDataOf` from its data map. Migration 0004 is a new table and indexes, `stop-required`: a 0.1.3 instance does not know the table, so its erasures and its snapshot sweep would not be correct beside it. Stop the 0.1.3 instances, migrate, start 0.1.4. It is part of
`POSTGRES_STORES`, so `PostgresDriver` provides it.
The snapshot sweep keeps the snapshot a queued or running root names.
