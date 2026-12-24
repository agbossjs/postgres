---
section: Added
issue: 1628
---

**`PostgresExecutionStreamRepository`: the execution streams on PostgreSQL** (agbossjs/agboss#1628, #1613): each tree's timeline
is a head row and a ring buffer of event rows (`agboss_execution_stream_heads`, `agboss_execution_stream_events`, migration 0005,
`stop-required`: a 0.1.3 instance does not know the tables, so its erasures would leave streams behind). `appendBatch` is one transaction that upserts and locks the head, so two instances writing one tree take their
sequences in turn — gapless, a batch whole — trims to `maxEventsPerTree` and refuses an erased tree; a reader gets the head and
its page from one statement, so they agree. The sweep removes the streams of ended trees whose time came, a page at a time,
checking the time again under the head's lock. An erasure deletes the rows; the store answers `holdsDataOf` from its data map.
No `watchTree`: a reader polls on its `Clock`. Part of `POSTGRES_STORES`, so `PostgresDriver` provides it.
