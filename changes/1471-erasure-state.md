---
section: Added
issue: 1471
---

**The erasure state of the lease store** (agbossjs/agboss#1471, ADR-0037): `agboss_erasure_jobs` (one unfinished job per selector, a unique partial index; the runner's epoch and lease, each claimed, saved, finished or cancelled by one conditional `UPDATE`) and `agboss_erasure_blocks`; `claimExecutionId` takes the ids with their owner, thread and root, under the tenant's shared advisory lock that an opening erasure takes exclusively, refuses a start whose keys an unfinished erasure blocks (`ErasureInProgressError`; a key is compared exactly, never by a prefix or a pattern), refuses a tree whose fence row is erased (`ExecutionError.Erased`) and a thread another owner holds; `treesOfScope` pages the trees of a tenant, owner or thread by root id (a tenant's also the roots no fence row names); `markErased` sets `agboss_tree_fences.erased_at` once, irreversibly, in a transaction of that row alone. An actor's request is refused (fail closed) until the anonymisation is written, and the data maps and `eraseData` of the stores are not written yet, so an erasure request still fails before anything changes.
