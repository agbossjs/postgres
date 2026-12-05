---
section: Added
issue: 1471
---

**`PostgresExecutionRecordRepository.reachOfScope`** (agbossjs/agboss#1471): the runs an owner's or a thread's erasure reaches through the thread and record tables — the trees whose fence row carries no owner or thread are found there, never dropped — as a keyset page by run id by code point, on `agboss_threads_by_owner` and `agboss_execution_records_by_thread_run`.
