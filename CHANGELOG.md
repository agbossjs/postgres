# Changelog

All notable changes to `@agboss/postgres`, one section per release, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) form. The package is versioned with
`@agboss/core` and released right after it, as one train (agbossjs/agboss `RELEASE_CHECKLIST.md`):
`@agboss/postgres@X.Y.Z` declares the peer dependency `@agboss/core` `^X.Y.Z` and is built and
tested against the `@agboss/core@X.Y.Z` on npm. Before 1.0 a minor release may break the API; the
exact public surface is `api/postgres.api.md`. Issue numbers are agbossjs/agboss's, pull requests
this repository's.

## [0.1.3] — 2026-12-17

### Changed

- **The checkpoint saver extends the core's `BaseCheckpointSaver`** (agbossjs/agboss#1553, agbossjs/postgres#154): every
  checkpoint type comes from `@agboss/core/stores`, and `@langchain/core` / `@langchain/langgraph-checkpoint` are no
  longer peer dependencies — one `BaseCheckpointSaver` class in an application. `@agboss/core` peer `^0.1.3`.
- **The core's store kit instead of restated copies** (agbossjs/agboss#1599): a late write into an erased tree is refused by the core's `erasedWriteOf`, the special write channels' indexes are the core's `WRITES_IDX_MAP`, and `PostgresCheckpointSaver` declares `implements LatestByStepCheckpointSaver`. No behaviour changes.

### Added

- **A polled answer names who gave it** (agbossjs/agboss#1520, agbossjs/postgres#154):
  `resolveOnPollByTenantIdAndPauseId(…, actor?)` keeps the actor under the actor write guard and in the row's
  `actor_ids`; `PauseFilter.pauseId` finds a pause by its id across tenants on the new index
  `agboss_pauses_by_pause_id` (migration `0002_0_1_3_steer_fence`).
- **An operator's pending directive on PostgreSQL** (agbossjs/agboss#1529, agbossjs/postgres#154): `pending_steer` on
  `agboss_tree_fences` (migration `0002_0_1_3_steer_fence`, run `agboss migrate db` or `agboss-postgres migrate` on a
  0.1.2 database), `recordSteer` / `pendingSteerOf` / `claimSteer` / `clearSteer` on the lease store — the refusals
  (erased, erasure in phase 1, cancel or stop, the framework's hold) under the fence row's lock in one transaction with
  the `steer` status row, a steer that seeds the row keeping its owner and thread — cleared by phase 2 of an erasure, and
  the execution history's `steers[]` merged by id under the row's lock and kept by a save and a compaction, with their
  actors' ids kept in the GIN-indexed `actor_ids` across a save that does not carry them, so an anonymisation finds them.
- **`@agboss/postgres/rag`: an opt-in hybrid knowledge base on PostgreSQL** (agbossjs/agboss#1533, #1551,
  agbossjs/postgres#153). `PostgresHybridRagSource` serves full-text search (`tsvector`, `ts_rank_cd`) and pgvector HNSW
  cosine similarity from one chunk table, fused natively in one CTE by RRF or a weighted sum exactly as the core's
  `fuseRetrievals` (`static capabilities`: full-text, cosine up to 4000 dimensions — a `halfvec` index past 2000 —,
  `rrf` and `weighted`, a metadata filter). Every arm is keyed on (corpus, tenant, scope id) byte-wise; ids are
  `${source}#${chunkIndex}`; `index()` embeds only the chunks whose text changed (an unchanged re-index costs `$0`);
  `deleteScope` erases one scope or every scope of a tenant by an index range, never the shared corpus. The schema is
  opt-in: `migratePostgresRag` or `agboss-postgres migrate --rag --dimensions <n>`, or the source's start under
  `SchemaSetup.MigrateOnStart`; the store migrations never need the `vector` extension
  (`PostgresVectorExtensionMissingError` names its absence).
- **A cancel bound to a hold epoch** (agbossjs/agboss#1552, agbossjs/postgres#154): `requestCancel(tree, transition?,
  { expectedHoldEpoch })` answers whether the mark is set; bound, it marks only while — under the fence row's lock — the
  tree is held at exactly that epoch with no lift latched, and otherwise writes nothing (no seed row, no mark, no
  history row).

### Fixed

- **A reclaim racing a tree's first pause keeps its new token fenced** (agbossjs/agboss#1336, agbossjs/postgres#154): when
  the tree had no fence row yet, a `reclaim` (or a cluster sync that is one) committing while an `Immediate` pause or a
  framework hold was still seeding the row inherited no fence, and the pause had read the old token — the reclaimed
  holder could write through the pause. The reclaim now seeds the row first, waiting for the pause, then reads its mark.
  No migration.
- **An erased tree takes no mark** (agbossjs/agboss#1604, #1471 decision 25): once `markErased` set a tree's `erased_at`,
  `requestPause`, `requestCancel`, `requestStop`, `unpause`, `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold`
  and `clearSteer` are refused with `ExecutionError.Erased` naming the writer, nothing written — no mark, no reason, no
  history row. The check is the first statement of each write's transaction, on the fence row locked `FOR UPDATE`, so a
  write racing the erasure either is waited for and cleared, or reads the tombstone. `markErased` also clears the
  framework's hold (`hold_reason`, `hold_build`, `held_at`, `lift_at`; `hold_epoch` and the fence stay) in its one
  statement, a repeat included. No migration.

## [0.1.2] — 2026-12-10

### Changed — breaking

- **The execution history is a keyset over indexes, with feedback, anomaly marks and payload compaction** (agbossjs/agboss#1030, #865): `PostgresExecutionHistoryRepository.query(search)` replaces `findAllByStartedAtBetween` and `findAllByTenantIdAndStartedAtBetween` (no `LIMIT … OFFSET` any more): a keyset on `(started_ms, tenant_id, execution_id)` in byte order, filters by tenant, period, workflow, route signature, status, feedback and anomaly, each on its own index; a cursor no page gave and a bad limit reject with `RangeError`. `save` keeps the stored row's feedback, anomalies and first `startedAt` inside its one statement; `appendFeedback` is one `UPDATE` (`false`, and no row, for an unknown execution; any UTF-8, NUL included); `markAnomaly` adds one mark per code under the row lock; `compactPayloadsBefore(cutoff)` strips the payloads of ended records with neither feedback nor an anomaly, each in the transaction that locked and checked it; `deleteRunning` removes a `Running` header. The table `agboss_execution_history` gains the columns `started_ms`, `workflow`, `route`, `status`, `feedback_count`, `anomaly_count`, `payload_compacted` (clean 0.1.2 baseline, no migration of 0.1.1 rows).
- **The package declares the core it was built for exactly** (agbossjs/agboss#1043): `"@agboss/core": "0.1.2"` in place of `^0.1.1`, because a release of the 0.1 series may change a store contract and the number does not say so. 0.1.2 starts from a clean `0001_baseline_0_1_2` schema: there is no migration from the 0.1.1 schema, and a database that holds the 0.1.1 baseline fails the start with `PostgresSchemaIncompatibleError` (`postgres.schema-incompatible`) before anything is read or written. Start on an empty database or schema.
- **The cancel, stop, external-pause and hold marks move to `agboss_tree_fences`** (agbossjs/agboss#1336, #1458): one row per tree, keyed by its root, with `cancel_requested_at`, `stop_mode`, the operator's pause and its `fenced_through_token`, the framework's hold, and the owner, thread and `erased_at` an erasure reads. A root's renewals and its children's fenced transactions no longer meet on the root's lease row (`agboss_execution_leases` loses those columns). A fenced write reads the fence row once, `FOR SHARE`, after its lease and the effect marks (the lock order: the child's lease, `agboss_fenced_effect_marks`, the fence row, the thread's lock); the root lease's token a child's pause check needs is read by a plain unlocked `SELECT`. A pause or a hold fences the root's token as it is; a `reclaim` or a cluster sync under an `Immediate` pause or a hold inherits the fence in its own transaction, locking the fence row first, so the new token is never left unfenced whichever write comes first. An erased tree refuses every fenced write, an undo's included.
- **The snapshot and build store replaces the config versions** (agbossjs/agboss#1465, #863): `PostgresExecutionRecordRepository.builds` implements the core's `BuildStore` on the tables `agboss_snapshots` (once per application and snapshot hash), `agboss_builds` (a rank per build, monotonic per application, assigned under a per-application advisory lock; `activateBuild` moves a build to `MAX + 1`; each workflow's version and config hash, where drift is read), `agboss_build_instances` (liveness) and `agboss_execution_builds` (the build an execution started under and was last taken by; `stampExecution` is a compare-and-set on the rank, a lower rank never replaces a higher one). `strandedRoots`, `restingCounts` and `sweepSnapshots` (serialised against a registration; keeps what a live instance, a resting execution or a queued child names) are keyset or indexed. `agboss_config_versions`, `rememberConfig` and `configSnapshots` are gone, and so are the turn-scoring table `agboss_execution_scores` and its methods (`saveScore`, `meanScore`, `summary` and `unscored` refuse).
- **`PostgresCheckpointSaver` is direct SQL over two tables** (agbossjs/agboss#1471, decision 61): `agboss_checkpoints` and `agboss_checkpoint_writes` hold the serialized checkpoint, metadata and write bytes inline (as the core's SQLite saver and the MongoDB one do), each row tagged with its tenant (`configurable.tenant_id`, `"default"` without one) and the root of its tree (`configurable.root_execution_id`, else the one the thread's rows store, else the thread id's first segment). LangGraph's `PostgresSaver`, its `checkpoints`, `checkpoint_blobs`, `checkpoint_writes` and `checkpoint_migrations` tables and the random fraction of `getNextVersion` are gone; the package no longer depends on `@langchain/langgraph-checkpoint-postgres`. `put` and `putWrites` are one transaction that reads the tree's `agboss_tree_fences.erased_at` `FOR SHARE` first: an erased tree refuses the write (`ExecutionError.Erased`), and a phase 2 that marks the tree waits for the write or is read by it. A task's `putWrites` touches only its own rows, in key order (the deadlock rules of #149/#152 stay). The newest checkpoint by step (`latestByStep`) is one walk of `agboss_checkpoints_latest_by_step` over the `step` written with the row. Every key carries the tenant: the primary keys and every conflict target start with `tenant_id`, a tenant or tree is never updated on conflict (a put into another tree's id is refused), every read and `deleteThread` is of one tenant (`deleteThread(root, tenantId?)`: the one given, else the one the root was claimed for, else the default). A write takes its tree from the config, else from the rows its thread stores, and is refused when that is ambiguous or unknown; the configs `getTuple` returns carry `tenant_id` and `root_execution_id`. The saver declares its data map, implements `eraseData` and `latestByStep` (`LatestByStepCheckpointSaver`).

  The migration run no longer sets up LangGraph's tables or builds the checkpoint index in a step of its own: `MigrationReport.checkpointMigrations` and `.stepIndex`, `StepIndexResult`, `PostgresStepIndexError` and the command's index lines are removed; the index is created with the table by the baseline.

### Changed

- **`compactPayloadsBefore(cutoff, limit?)` on PostgreSQL** (agbossjs/agboss#865): the optional `limit` of the execution history contract bounds one look (at most `limit` records, none at 0 or below, the rest on the next look); without it the store still compacts every candidate, in batches.

### Added

- **The framework's hold of a tree on the lease row** (agbossjs/agboss#1458, ADR-0040): `PostgresExecutionLeaseRepository` implements `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold` and `listFrameworkHolds` on new columns of `agboss_execution_leases` (`hold_reason`, `hold_build`, `held_at`, `lift_at`, `hold_epoch`), a slot of its own beside the operator's pause. A raise is once (the first reason stays), `hold_epoch` only rises, the root lease's token is fenced in the same statement and a `reclaim` or a cluster sync under a hold inherits the fence; a lift latches `lift_at` once so a retry reads the same time; `listFrameworkHolds` is a byte-ordered keyset on a partial index.
- **An actor is anonymised on request** (agbossjs/agboss#1471, decisions 61, 118, 122): the pauses, the paused runs, the mailboxes, the pause answers, the thread status history and the kept history records name their actors in a GIN-indexed `actor_ids` column written with every row; `anonymiseActor` on the pause, record and history stores records the rewrite (`agboss_actor_rewrites`, under the tenant's actor lock held exclusive by a try-lock, so no write that read the table before it is still in flight) then rewrites the rows the index names in batches of one transaction, the core's walkers over `actor` and `assignees` only — the raw id is drained, the organisation's pseudonym goes once through. Every write of those tables is guarded in its own transaction (`ActorGuard` over the rewrites read under the shared lock): an anonymised actor never comes back, a tenant whose rewrites no key of this instance reads (`erasure.actor-key-mismatch`) or with rewrites and no key bound (`erasure.actor-key-missing`) fails closed. A mailbox of an anonymised actor moves to the pseudonym's (merged with an existing one, every notice kept) so no raw id stays in `recipient`. `bindActorKeyring`, `openPausesOf`, and the actor flow of `openErasure` (job started in phase 2, sealed id wiped at the end, rewrite recorded with the job, `actorRewriteOf`, a tenant's erasure ends its actor requests) are on the stores.
- **Data maps and `eraseData` on every store but the checkpoint saver** (agbossjs/agboss#1471, #1470): each store class declares `static dataMap` over its own tables (every column classified; `agboss_threads.owner` is the owner the owner erasure reads) and implements `eraseData(target)` — one transaction driven by the map: collections selected by every key the scope reaches (the trees, executions and threads an owner holds are read once, first, from the fence rows and the records, D116), children before parents (the notices of an owner's or a thread's pauses through `(tenant_id, pause_id)` before the pauses, the messages of an A2A task through `(tenant_id, task_id)`, D139), the thread rows last; fenced effects and outbound calls keep their key and mark, lose their payload and raise `erased` (a replay is refused with `EffectErasedError` before anything is compared); the tree fence row clears its pause reason. `agboss_fenced_effect_results` / `_business_results` / `agboss_outbound_calls` carry the tenant, root, owner and thread they were written under, and `agboss_pauses` and the five other actor-bearing tables an `actor_ids` GIN-indexed column (the anonymisation that writes it follows). An outbound call's result or failure is refused inside an erased tree; a mesh request, a direct A2A message and an A2A task are refused while an erasure blocks their tenant, owner or thread, in their own transaction under the tenant's erasure lock.
- **The erasure state of the lease store** (agbossjs/agboss#1471, ADR-0037): `agboss_erasure_jobs` (one unfinished job per selector, a unique partial index; the runner's epoch and lease, each claimed, saved, finished or cancelled by one conditional `UPDATE`) and `agboss_erasure_blocks`; `claimExecutionId` takes the ids with their owner, thread and root, under the tenant's shared advisory lock that an opening erasure takes exclusively, refuses a start whose keys an unfinished erasure blocks (`ErasureInProgressError`; a key is compared exactly, never by a prefix or a pattern), refuses a tree whose fence row is erased (`ExecutionError.Erased`) and a thread another owner holds; `treesOfScope` pages the trees of a tenant, owner or thread by root id (a tenant's also the roots no fence row names); `markErased` sets `agboss_tree_fences.erased_at` once, irreversibly, in a transaction of that row alone. An actor's request is refused (fail closed) until the anonymisation is written, and the data maps and `eraseData` of the stores are not written yet, so an erasure request still fails before anything changes.
- **`PostgresExecutionRecordRepository.reachOfScope`** (agbossjs/agboss#1471): the runs an owner's or a thread's erasure reaches through the thread and record tables — the trees whose fence row carries no owner or thread are found there, never dropped — as a keyset page by run id by code point, on `agboss_threads_by_owner` and `agboss_execution_records_by_thread_run`.
- **Storage scrubbing policy on PostgreSQL** (agbossjs/agboss#1471, agbossjs/postgres#92): the README says why the PostgreSQL stores have no `scrubStorage()` (the log and the files are the server's), what `completed` does and does not promise, and what the operator owns: vacuum after an erasure, the write-ahead log, replicas and backups.
- **The erasure and data map contracts on PostgreSQL** (agbossjs/agboss#1472, #1470): `storeConformance` runs the erasure contract over the real world (every store of the package on one connection, the raw rows read with `SELECT *` from every table, a canary in every field, two tenants, two owners, two actors, the crash and recovery cases) and `dataMapContract` checks the stores' maps against the schema 1 to 1; `npm run test:faults` runs the erasure scenarios of the lock order (an erasure and the writes of its trees at once: no 40P01, no write survives) and of a runner that died half-way.
- **`@Channel` polling on `PostgresPausedExecutionRepository`** (agbossjs/agboss#1492, #1458): the six poll columns of `agboss_pauses` (`next_poll_at`, `poll_claimed_until`, `poll_claim_token`, `poll_attempts`, `poll_consecutive_failures`, `last_polled_at`) mirror the record, written by every change of a pause so a close clears them; the partial index `agboss_pauses_pending_by_poll` serves the keyset scan `findDuePolls`; `claimPoll`, `reschedulePoll`, `releasePoll` and `resolveOnPollByTenantIdAndPauseId` are each one row-locked compare-and-set over the core's rules (only the holder of the claim token writes); `markSentByTenantIdAndPauseId` takes `nextPollAt`; `shiftForHoldByTenantIdAndPauseId` moves a held tree's pause deadlines once per hold epoch.

### Fixed

- **A claim of pause notices takes at most `limit` mailboxes** (agbossjs/agboss#720): `claimNoticesDue` and
  `setAsideStaleNoticesBefore` chose their mailboxes with a `LIMIT … FOR UPDATE SKIP LOCKED` subquery joined to
  the table. On statistics taken while the table held about one row, PostgreSQL planned it as a nested loop that
  rescanned the subquery once per row; each rescan skipped the rows the statement had already changed and took
  the next, so one claim took every due mailbox (another instance got none until the claim lapsed) and one
  set-aside set aside every stale one. The choice is now a `MATERIALIZED` CTE, run once, as the child queue's
  claim has been since agbossjs/agboss#720. No migration.
- **Concurrent checkpoint writes of one super-step no longer deadlock** (agbossjs/agboss#1321): after
  each `putWrites`, `PostgresCheckpointSaver` stored the tree's root on every pending write of the
  checkpoint, every task's rows, in whatever order its plan read them. A root that joins many
  children at once (example 14: 80 jobs, a worker killed, the root recovered) ran dozens of these
  multi-row `UPDATE`s together, and two of them could wait on each other: `deadlock detected`
  (40P01) failed the root's recovery. The statement now writes only the task's own rows, skips rows
  that already hold the root (the common case: the table's trigger stores it at insert), and locks
  what it writes in key order; a `put` skips a checkpoint row that already holds its root. No
  migration, no change to what is stored.
- **Fixes of the first run on a real PostgreSQL 16** (agbossjs/agboss#1472, #1471, agbossjs/postgres#92): `requestPause` passed its parameters one position short (every external pause failed with "could not determine data type of parameter $3"); `pauseOf` dropped the framework hold; the erasure's run listing used an `ORDER BY` that a `SELECT DISTINCT` refuses; the child queue's watch failed to open behind the core's effect-guard proxy of the connection; a write of a history row, a pause, a queued child or a key of the tree's shared state is refused once its tree is erased (decision 25); a business key's fingerprint is a payload and goes with an erasure; a mailbox rewritten in place keeps its recipient in `actor_ids`.

## [0.1.1] — 2026-12-03

The first published version. An application runs on PostgreSQL alone: several instances — each its
own process, no shared disk — share every store on one database.

### Changed — breaking

- **The pause store holds `Date`s (core `main` 3c1a88f9d, P6b)** (agbossjs/agboss#1307): the local copies of the pause rules (`pause-changes` SQL closers, `timeoutChangePlan`, `reassignPlan`, `pauseReassigned`, `openingNotices`, `isOpenAt` / `isDueAt` / `isWithinCap`) are deleted; every change is the core's pure transition (`resolveChange`, `decideChange`, `cancelChange`, `expireChange`, `closeUntakenChange`, `remindChange`, `markSentChange`, `timeoutChange`, `reassignChange`, `onceNotices`) over the pause read `FOR UPDATE`, written with its notices in one transaction and answered as read back. Times kept as text (the record JSON, the `notices` jsonb, the answer log's `asked_at`, the unsent-replacement scan) are `toISOString()` texts (the answer log's column and the scan's keyset were bound as `Date`s: local time with an offset, which does not sort as the instant), read back in the canonical spelling only; an Invalid Date is refused with `StoreError.UnreadableRecord` before any write. Every connection is sent `SET TIME ZONE 'UTC'` and, with a schema, `SET search_path TO "<schema>"` on connect (pool, migrating pool, step-index client; awaited, a failure ends the connection), so a URL's own `options` cannot override either (a URL with `options` used to replace the schema's `search_path` silently). Answer-log rows written by the interim P6a build carry a local-time `asked_at`: reset such development databases. `PostgresDriver({ schema })` takes `string | EnvRef<string>`. No migration.

- **The pause store follows the core's `main` (fae106401: #1416–#1427)** (agbossjs/agboss#1307, #1310, #1324): `extendByTenantIdAndPauseId` is `changeTimeoutByTenantIdAndPauseId(…, PauseTimeoutChange, …)` — the deadline may move both ways, be set over none or be taken away (`expires_at` / `remind_at` take NULL), only while the pause is open at `at`, over the deadline the caller read (absent: none) and the pause as it was read (`seen`), within the record's own cap and `escalationLimits.maxExtensions`; the chain entry carries the actor and the reason, the `timeout-changed` notice (`PauseNoticeKind.TimeoutChanged`, no reader of `"extended"`) its `expiresAt` / `previousExpiresAt` only when present, the `actor` and the masked `changeReason` (kept in the mailbox JSON). `decideByTenantIdAndPauseId` takes a required `seen` and only a deadline that is absent or after `at`; `resolveByTenantIdAndPauseId` an optional one; `reassignByTenantIdAndPauseId` a required one (a change without it applies to nothing) — each under the pause's row lock, compared by the core's `isSeenAs` (trail length, assignees, deadline, `isSent`). A pause carries `firstAskedAt`, `maxExpiresAt?` and `escalationLimits` in its record (absent, never `null`; ISO text kept verbatim): the counts and the cap of a reassignment or a timeout change are the record's own, narrowed by `to.limits` of a move (the core's `narrowedLimits`, the replacement the core's `replacementPause`, in the transaction that read the record), a deadline past the cap — or none under a cap — is refused with the write. A pause changed in place during its first send gets its `reassigned` notice from `markSent` (its `opened` carries the deadline the channel was asked with). `findPageOfAllTenants` and the `assignee` / `externalRef` / `channel` filters of `findPageByTenantId` are on the record's JSON with indexes (`agboss_pauses_by_status`, `…_by_channel`, a GIN on `assignees`, `…_by_external_ref`, in the baseline). A mailbox row that does not read is set aside as dead (`unreadable mailbox`) at the claim instead of failing it. **Upgrade:** rows written before — an open pause without `firstAskedAt` / `escalationLimits`, a component of kind `"question"` / `"reply-interpreter"`, a notice of kind `"extended"` — are unreadable or set aside; there is no automatic rewrite (it would loosen limits a target had set): drain the open pauses first. The baseline migration gained the four indexes: a database that applied the earlier `0001_baseline_0_1_1` fails the run with `PostgresMigrationChangedError` — recreate it (no 0.1.1 database exists outside development).

- **One 0.1.1 baseline migration** (agbossjs/agboss#1321c): migrations `0001`-`0035` of 0.1.0 are squashed into `0001_baseline_0_1_1.sql`, the schema they ended in, every statement `IF NOT EXISTS`. A 0.1.0 database is not migrated; the lease guard reads the baseline's `finished` and `superseded` columns without a version check (`refuseLiveLeases(client)`, `waitForLeasesToLapse(client, wait)`). Each store train that changes a table adds the next numbered file, when the train is cut.

- **The pause, mesh and record stores follow the core's `main` contracts** (agbossjs/agboss#1321, #1307, #1310, #1319, #1341b): a pause is found by its `target` (`PauseFilter.target`; the `agboss_pauses.target` column is generated from the record, no `channel` filter), is reassigned in place or to a replacement through `PauseReassignmentChange` (a pool of `assignees`, a `reassigned` chain-of-custody entry, `seen`, `due`, `timeout`, `to`, `maxReassignments` / `maxExtensions`, each checked in the transaction of the write) and extended with a `timeout-changed` entry under `maxExtensions`; `markSent…` takes the channel's `externalRef`; a `reassigned` notice carries what moved. A mesh request keeps its tool, request hash, lease (`attempt_id`, `locked_until`) and `expires_at`: `saveIfAbsent` takes over an unanswered lapsed lease of the same call, `renewLease`, `saveResponse` and `deleteByKey` are conditional on the owner token and answer whether they applied, `deleteExpired(now)` removes what expired and is answered or lapsed. `completeUnlessInterrupted` writes a finish only while its tree's lease row carries no stop or cancel mark, read `FOR SHARE` in the write's own transaction. A2A pending pauses read back `input` and `toolCall`. No migration: the baseline changed.

- **The stores follow the core's 0.1.1 contracts** (agbossjs/agboss#1321, #1317, #1320, #1341): the baseline schema `0001_baseline_0_1_1.sql` grows the columns and tables below (no migration of a 0.1.0 database). The stores import their contracts from `@agboss/core/stores`. `PostgresFencedEffectRepository` extends the core's `FencedEffectRepository` (no settings, no `PoolClient`): the work is handed no transaction and writes through `connection.requireTransaction()` (or `requirePostgresTransaction()`), results and a scope's mark carry `expires_at` (a mark keeps the latest of its keys, `NULL` over any date) and `deleteExpired(now)` removes what is due; `PostgresOutboundCallRepository` takes the `expiresAt` of `markCompleted` / `markFailed`, pages as `Page<OutboundCallRecord>` (`cursor`, `nextCursor`) and sweeps with `deleteExpired(now)`; a refused write is `ExecutionError.Fenced` (`fencedRefusalOf`), `ExecutionFencedError` is gone. `deleteExpired` replaces the `delete…Before` retention methods of the audit log (an ended tree's rows only), the history, the mesh requests, the A2A tasks (per endpoint's cutoff) and the direct messages (per endpoint, completed before the cutoff). The A2A tasks, messages and direct messages carry their `endpoint` (three indexes) and `cancelRequestedAt` reads back as a `Date`. The cost ledger counts tokens (`findUsageByCounter`, `findLimitByAccount`, `saveLimit`, a nullable `max_spend_usd`, `max_tokens`); the child queue keeps `placement` and `exclude_instance_id` (`findQueuedIsolatedWorkerChildren`, `claimIsolatedWorkerByTenantIdAndExecutionId`, `withdrawByTenantIdAndExecutionIdIfQueued`); the history's period listings page by position. Usage records carry their `provider` and compensation entries their `branchIndex`, `heldBy`, `childPath` and `sequence` in the JSON they are kept in.

- **The connection is the application's `@DatabaseStorage`, nothing else** (agbossjs/agboss#1324b, the core's environment flip): `PostgresConnection` is `@Injectable({ deps: [DATABASE_SETTINGS] })` and reads no `ApplicationContext.environment` — `postgresUrl`, `postgresPoolSize`, `postgresSchema`, `postgresSchemaSetup`, `postgresWatchLivenessSeconds`, `postgresCommandTimeoutMs`, `postgresIdleInTransactionTimeoutMs`, `postgresAllowLiveLeases` and `environmentFields` are gone, and so is `settingsOfEnvironment`. Name the database with `@DatabaseStorage({ driver: PostgresDriver({ url: secret("POSTGRES_URL"), schema, poolSize, schemaSetup, timeouts }) })`; `new PostgresConnection(settings)` takes a `PostgresConnectionSettings` object (a script, a test) or the driver's resolved settings. An application that starts a PostgreSQL store with no `PostgresDriver` storage fails the start with `PostgresSettingsError` naming the storage to declare, before anything connects; a store class listed in `providers` beside a storage is the core's `[storage.providers-conflict]`. The fault set (`tests/faults/postgres.fault-stores.ts`) names `storage: { backend: "postgres", settings: { kind: "postgres", url: secret("AGBOSS_FAULT_DATABASE_URL"), poolSize: 4 } }` in place of `environment`. The process tests' applications have no `environment`; the `--env` / `{ env }` selections are gone.

- **The store errors are the core's `StoreError` variants** (agbossjs/agboss#1325, #909): a command timeout is `StoreError.CallTimeout` (`store.call-timeout`; a variant of its own, no longer a subclass of `StoreError.OutcomeUnknown` — test both with `isStoreOutcomeUnknown(error)` from `@agboss/core/stores`), a lost answer is `StoreError.OutcomeUnknown`, each with its facts `store`, `operation`, `source`; an unreadable stored record is `StoreError.UnreadableRecord` (`store.unreadable-record`, was `stored.unreadable`); an entry the ledger may have pruned is `StoreError.LedgerEntryExpired` (`store.ledger-entry-expired`, was `cost-ledger.entry-expired`); a write after its tree's cancel is refused with `cancelFencedOf(key)`, an `ExecutionError.CancelFenced`; minted ids that are all taken are `ExecutionError.ThreadIdsExhausted`. The `Stored…`, `Store…Error`, `CostLedger…Error` and `ExecutionCancelFencedError` classes are gone from the core. No migration.

### Changed

- **`answeredBy` is who answered, `answerer` is who may** (agbossjs/agboss#934) — a pause's record,
  its answer, the answer log and the kept history read as the core names them now; rows written by
  0.1.0 (`answeredBy` the kind, `responder` the person) read with the new names, nothing is migrated.
  `PauseAnswerRecord.answeredBy` is the person now: see the core's "Breaking (silent)".

- **One options object for every error, `Turn` to the end** (agbossjs/agboss#906, completing #890) —
  every error of the package is made from one options object whose keys are its own properties, with a
  `cause` (kept as `.cause`) and a literal instance `code`: `PostgresMigrationChangedError({ version, migration })` (the option was `name`, the field is `.migration`); an error with only its text takes
  `{ message }` (`PostgresSettingsError`). The store contract's
  `lastTerns` is `lastTurns`, a summary's `fromTernId` / `toTernId` are `fromTurnId` / `toTurnId`
  (the core's `Turn` names; no `Tern` stays in the API report). The columns are unchanged.

- **One schema per application, one setup enum, the store bundles** (#891, API review G11) —
  `PostgresConnectionSettings.schema` / the environment's `postgresSchema` put every connection in
  that schema (`DEFAULT_SCHEMA = "public"` when neither it nor the URL's `search_path` says
  otherwise; a plain lowercase identifier, else `PostgresSettingsError`), and
  `migratePostgres({ url, schema })` / `agboss-postgres migrate --schema <name>` create and migrate
  it — the migration files unchanged, so their checksums are. `schemaSetup: SchemaSetup` (the core's,
  re-exported; default `SchemaSetup.Check`) / `postgresSchemaSetup` replace `migrateOnStart` /
  `postgresMigrateOnStart`. The command and the docs read `POSTGRES_URL` (`DATABASE_URL` still
  read when it is unset, for this release only). `POSTGRES_STORES` (every store) and
  `POSTGRES_DURABLE_STORES` (without the leases, the child queue, the rate limits, the fenced
  effects and the outbound calls: beside `@agboss/redis`'s `REDIS_COORDINATION_STORES` and
  `provide(EXECUTION_ID_STORE, PostgresExecutionLeaseRepository)`). `DEFAULT_POOL_SIZE` exported.
  A start whose schema check fails ends the pool. `PostgresListener` / `PostgresListenerOptions`
  and `PostgresConnection.listen()` are no longer public (the child queue's own plumbing). The lease
  store's parameters are `held` / `identity` throughout.
- **The core's #890 (API review G8)** — the stores import what they are written with from
  `@agboss/core/stores` (the boundary rows `OutboundCallIntent`, …, and the core's store helpers
  `assertEffectName`, `replayedFromOf`, `assertLedgerEntries`, `idGeneratorNameOf`, …);
  `PostgresExecutionRecordRepository`'s methods name the core's record types (`Turn`, `NewTurn`,
  `TurnOutcome`, `NewThread`, `Summary`, `NewSummary`, `ConfigSnapshot`, `VersionScore`,
  `PauseAnswerRecord`), no local aliases; `PostgresFencedEffectRepository.runOnce` (was
  `saveResultIfAbsent`; an application injects `FencedEffects`), `deleteByResolvedAtBefore`
  (pauses) and `deleteByCreatedAtBefore` (mesh answers); `ThreadIdsExhaustedError({ generator,
tries })` (was `DuplicateThreadIdError`), `ExecutionFencedError.of(…)`; each error's static
  `code` is its literal.
- **The core's #889, the execution audit log** — `PostgresExecutionLeaseEventRepository` is
  `PostgresExecutionAuditLogRepository` (the contract `ExecutionAuditLogRepository`, its records
  `ExecutionAuditEventRecord`); the table keeps its name, `agboss_execution_lease_events`, and no
  migration runs. A record kept before #889 (pre-release builds only) keeps its copy of the log as
  `leaseEvents`; one kept from now on carries it as `auditLog`.
- **The core's #825** — every store declares one `static store = { backend: "postgres" }`, the A2A
  task store too; a fencing store checks a key's name, business key and fingerprint decision at its
  entry (`FingerprintRequiredError` before any statement); `findAllByTenantIdAndStatus({ tenantId,
status, limit, after? })` is keyset-paged on the row's identity `id`, its limit and cursor checked
  (`RangeError`); migration `0027_outbound_call_outcome_names` renames the lease log's outbound-call
  outcomes in place — `superseded` → `attempt-superseded`, `lease-superseded` → `lease-closed` with
  `supersededLease` as `closedLease` — in `agboss_execution_lease_events` and in the kept records'
  `leaseEvents`.
- **The core's #810, the mesh's facts of an A2A task** — `PostgresA2ATaskRepository` keeps a trusted
  task's `meshBodyHash` (migration `0028_a2a_task_mesh_body_hash`, a nullable column: a task saved
  before reads as untrusted) and its status's `errorDetails` (a mesh limit's facts) and `spentUsd`
  (what its run report signs); before, the two status fields were dropped on read. A status with a
  field the store does not know is now refused, never read without it.

- **The child queue's `LISTEN` watch is mutation-tested** (agbossjs/postgres#127, written agbossjs/agboss#127 as the fragment check wants it; the #1213 bar):
  `src/connection/listener.ts` and the two helpers it owns, `heartbeat.ts` and `drop-client.ts`, are
  the new `queue-watch` shard of `scripts/mutation-shards.mjs`, with its own job in the PR and the
  nightly runs; every mutant is killed or justified where it stands. Behaviour is unchanged: the
  reconnect pauses (1, 2, 4, 8, 16, then 30 s) are read from a list and a constant, and
  `watchLiveness` reports a dead connection through an `onDead` callback instead of its result.

- **Every Stryker disable hides exactly one mutant, and every module is in a mutation shard or named as not** (agbossjs/postgres#129, written agbossjs/agboss#129 as the fragment check wants it; agbossjs/agboss#1353): `check:suppressions` (so `npm run check`) runs `scripts/stryker-disables.mjs`, the core's, on the `@stryker-mutator/instrumenter` Stryker itself uses: only `// Stryker disable next-line <Mutator>: <reason>` (no `disable all`, no range), exactly one mutant ignored on the line below, a file's ignored mutants are its disables; no allowlist. `tests/scripts/mutation-shards-complete.test.ts` fails for a `src/` module that no shard's `mutate` covers and `NON_SHARDED_SRC` (`scripts/mutation-shards.mjs`) does not name with its reason. `src/connection/tracked-client.ts` and
  `src/connection/once.ts` are mutated in the `store-bound` shard at 100 %. Behaviour is unchanged: the abort listener of the
  queue watch is added without `{ once: true }` (the signal aborts once), which left two mutants under one disable.

- **The A2A direct-message store and the checkpoint saver are mutation-tested at 100 %** (agbossjs/agboss#129): two new shards, `a2a-direct` (the once-only claim, and a retake only after `expires_at`) and `checkpoints` (the latest checkpoint by step, and the version a branch gets); each store still left out of a shard names the guarantee it holds that a mutation run does not prove. No change to the stores.

- **The A2A task store and the mesh request store are mutation-tested at 100 %** (agbossjs/agboss#129): two new shards, `a2a-tasks` (the once-only claim of a message, which the direct-message store shares and which makes an A2A accept once-only, the task's compare-and-set, the page of `list`) and `mesh-requests` (`saveIfAbsent`, the guarantee behind MCP dedupe); the execution record and execution tree stores stay unsharded, their reasons saying that their compare-and-set runs under the held lease, which is the fence. No change to the stores.

- **The execution record store is a mutation shard at 100 %** (agbossjs/agboss#129): the new shard `execution-records` mutates `postgres-execution-record.repository.ts` and `records/*.ts`. Its status write, `completeIfStatus` (`UPDATE ... WHERE status = $expected`), is the only guard of the paused -> running mark that a resume's first phase and a channel's decision write on whichever instance got the answer, before and without any lease, so the earlier reason that the lease epoch fences it was false; the store is out of `NON_SHARDED_SRC`, and the reason of the execution tree store, re-checked at the pinned core, names what each of its writers relies on. New tests: two instances marking one paused record running at once (exactly one lands), the 100 ids a minted thread tries, `ping`. The record column list is an array, so the aliased list is no string split. No change in behaviour.

- **The execution tree store is a mutation shard at 100 %, and its "not sharded" reason is gone** (agbossjs/postgres#133, agbossjs/agboss#133): the new `execution-tree` shard mutates `postgres-execution-tree.repository.ts`: `saveIfAbsentInTree` (`INSERT ... ON CONFLICT DO NOTHING RETURNING`), the read of a key, and the delete of one tree. The reason the file was left out ("its writers hold the lease") was false: the public `ExecutionTreeRepository.saveIfAbsent` is called by user code in any execution of the tree, a child on any instance, with no lease of the root, and the child-failure claim of the core's re-entry is written by passes that overlap during a lease takeover, so the store's own insert is the only guard. A race test has 4 writers on connections of their own, released together, save one key: exactly one wins and its value is kept. With this, every store #133 listed is a shard. No behaviour changed.

- **The race on a caller's own thread id is pinned by a behavioural test** (agbossjs/postgres#133, agbossjs/agboss#133): `createThread` with the caller's `threadId` is `INSERT ... ON CONFLICT DO NOTHING`, and no test caught a last-writer-wins or a read-then-write version of it. A new test has 4 writers on connections of their own, released together, create one id for 8 rounds. A trigger of the test's own schema logs every write to the thread row: exactly one `INSERT` and no overwrite, the stored owner is that insert's, and every racer reads it back. `createThread` is in the `execution-records` shard, which stays at 100 %. No behaviour changed.

- **Cancel is a hard fence for effects** (agbossjs/agboss#909): `PostgresExecutionLeaseRepository.requestCancel(tree)`
  writes the tree's durable cancel mark (migration `0032_execution_cancel_requests`, the table
  `agboss_execution_cancel_requests`: tenant, root, `requested_at`) and the fenced-effect and
  outbound-call stores read it in their own transactions, after the lease row, the scope's mark and,
  for `runOnce`, the key's lookup, under a pair of advisory locks of the tree's identity (namespace
  909, beside the business key's 508): a cancel takes the exclusive one and waits for the tree's open
  fencing transactions, a fencing transaction takes the shared one and reads the committed mark. A new
  effect, intent (`saveIfAbsent`) or attempt (`markPending`) of a cancelled tree is refused with the
  core's `ExecutionCancelFencedError`; a stored result, an undo's key and the end of a claimed attempt
  are not. The mark's table and its advisory locks are replaced by the lease row (agbossjs/agboss#1117). Migrate (`agboss-postgres migrate`)
  before rolling out: an older instance neither writes nor reads the table.

- **`findClosedByResolvedAtBefore(cutoff, limit, after?)` returns a page** (agbossjs/agboss#939):
  `PostgresPausedExecutionRepository` lists what the retention would remove — closed, resolved before
  the cutoff, with no live mailbox — in insertion order (the `bigserial` `seq`) a page at a time, with
  the opaque cursor of `findOpenAfter`, so the retention repairs every missing answer-log entry before
  its one removal, whatever the backlog. `deleteByTenantIdAndThreadIdAndRunId` (the tree end's delete of
  the paused run) came with the pause store contract v2. No migration.

- **`PostgresCheckpointSaver.latestByStep`: a marked thread's latest checkpoint is one index walk**
  (agbossjs/agboss#962): the core's optional `latestByStep` — the checkpoint of a thread's namespace
  with the greatest `metadata.step`, ties by `checkpoint_id` by code unit (`COLLATE "C"`), a missing
  or non-number step counting as -2 — reads the id from a new expression index on `checkpoints`
  (`checkpoints_latest_by_step`) and the checkpoint by LangGraph's own read. `agboss-postgres migrate`
  (and `migratePostgres`) builds the index after the migrations, `CREATE INDEX CONCURRENTLY` on a session
  of its own behind a non-waiting `pg_try_advisory_lock`: a populated table keeps taking writes (1 000 000
  rows: a 1.5 s build, no write held over 90 ms), a run that does not get the lock skips the step, a start
  that migrates does not wait for it, an INVALID leftover is built again, and a read is correct without the
  index, only slower. On 10 000 checkpoints a read went from 38 ms (list and sort) to 1.7 ms. The core's
  `StoreCapability.LatestByStep` conformance case joins `store-conformance` at the next core repin.

- **Changelog entries are fragments** (agbossjs/agboss#981): a PR adds `changes/<issue>-<slug>.md`
  instead of editing `CHANGELOG.md`, and `scripts/changelog-assemble.mjs` folds them into the release
  section (`changes/README.md`). CI fails a PR that edits `CHANGELOG.md` unless its branch is
  `release/*`. Nothing for an application using the package.

- **`agboss-postgres migrate` says what it did to the checkpoint index** (agbossjs/agboss#1038, after
  agbossjs/agboss#962): the command printed only the numbered migrations ("nothing to apply … at
  migration 31"), so an operator could not tell whether `checkpoints_latest_by_step` had been built.
  Its last line now says it: `built index checkpoints_latest_by_step (<schema>)`, `index … is ready`
  (found valid), or `skipped index …: another run holds its build lock; run migrate again when it
ends`. `migratePostgres` returns the same in `MigrationReport.stepIndex` (`StepIndexResult`:
  `"built"`, `"present"`, `"skipped"`), unset when the run did not wait for the index (a start that
  migrates builds it in the background).

- **On the core's pause contract of agbossjs/agboss#942, #1099 and #941** (agbossjs/agboss#1064):
  `extendByTenantIdAndPauseId` takes a `PauseDeadlineChange` and is one compare-and-set over the
  deadline the caller read (`previousExpiresAt`) to a later one — the loser gets `undefined` and
  re-reads; `findPendingByExpiresAtBefore` and `findPendingByRemindAtBefore` take a keyset `after`
  `(at, tenantId, pauseId)`; `renewNotice` renews a notice claim while its receiver runs, only for
  its token and while it holds (agbossjs/agboss#1131). The `checkpointSaver` declares `StoreCapability.LatestByStep`
  (agbossjs/postgres#90). No migration.

- **`SchemaSetup.MigrateOnStart` follows the rule too** (agbossjs/agboss#1104, ADR-0034: no rolling
  upgrade across a schema change). A start with migrations pending on an already-migrated schema waits
  for live execution leases to lapse (twice the longest lease left: at least a minute, at most ten) (a stopped single instance's own do) and fails with
  `PostgresLiveLeasesError` while one is live, so a rolling restart over a running old pod is refused.
  No pending migration: no check. `allowLiveLeases: true` in `PostgresConnectionSettings` keeps the
  override (`postgresAllowLiveLeases: true` in the application's environment).

- **A schema upgrade is stop the old version, migrate, deploy** (agbossjs/agboss#1104, ADR-0034).
  `agboss-postgres migrate` and `migratePostgres` refuse when migrations are pending and an execution
  lease is live on the database's clock (not released, finished or superseded, not expired): they
  apply nothing and fail with the new `PostgresLiveLeasesError` (`code: "postgres.live-leases"`, the
  `count` and up to five `holders`). `--allow-live-leases` / `allowLiveLeases: true` migrates anyway;
  a run with nothing to apply still exits `0`. An idle old instance holds no lease, which the README
  says. Migration `0033` makes `agboss_pauses.channel` a stored generated column of
  `record->>'channel'`: a pause an old instance inserts without it (the insert before this version)
  is now in a channel-filtered page; the store no longer writes the column. The README replaces the
  Helm `pre-upgrade` example (scale to zero, Job, deploy) and restricts hooks to upgrades that apply
  no migration.

- **A tree's cancel mark is permanent and lives on its lease row** (agbossjs/agboss#1117, replaces the
  retention rule of #909): migration `0034_cancel_mark_on_lease_row` adds
  `agboss_execution_leases.cancel_requested_at`, moves the marks of `agboss_execution_cancel_requests`
  onto the lease rows (a tree with no row gets a seed row: token 0, released, never held; the first
  `acquire` is token 1 and no takeover; the token's CHECK now allows 0), and drops the table. No
  retention, release, retire or takeover lifts a mark, so a child of a cancelled tree — live, or taken
  later — is refused for good; the fencing stores' retention no longer touches marks. The fence is the
  root row's lock, not advisory lock 909: `requestCancel` writes the mark with an upsert, which waits
  for the share locks of the tree's open fencing transactions; a fenced write reads the mark with
  `SELECT … FOR SHARE` on the root's row (a child's check seeds the root's row first when there is
  none). **Stop every instance, migrate, then deploy**: an older instance writes the dropped table and
  the migration runs under the live-lease guard (agbossjs/agboss#1104).

- **The README says what exit `1` of `agboss-postgres migrate` means** (agbossjs/agboss#1145, after agbossjs/agboss#1102 and agbossjs/agboss#1116): exit `1` is "the migration failed" or "the migrations are applied, only the index step failed". The `migrate` section now lists the index-step failure line, how a script tells the two apart (`PostgresStepIndexError`, `code` `postgres.step-index-failed`, `report`, `invalidIndexLeft`), the INVALID-stays variant with the 3 s bound on the drop, and what to do when it keeps timing out (end the idle transaction on `checkpoints`, run `migrate` again). Documentation only.

- **The package meets the core's quality bar** (agbossjs/agboss#1213): the money-path modules — the lease, its fence and cancel mark, the fenced effects and outbound calls, the pause store and its notices, the ledger, rate limits and child queue, the migrations, the store-call bound and its outcome classification — are mutation-tested with Stryker at 100 % killed or justified (`MUTATION_SHARD=<shard> npm run test:mutation`; CI runs each shard incrementally, cold when its setup changes, a nightly run cold); `npm run check:static` is the cheap half of the gate (the root allowlist, knip, the README's ts blocks compiled against the build, lint, types, the API report); the lint forbids `@agboss/core/internal`, the core's testing entries in `src/`, a faked interrupt and a synchronous child process in a test. No change to the stores' behaviour.

- **`engines.node` is `>=22.16.0`** (agbossjs/agboss#1226), as `@agboss/core`'s is: `node:sqlite` of Node 22.13 to 22.15 has no FTS5, which the core's `SqliteFtsConnector` needs.

- **The live-lease refusal names the environment's switch** (agbossjs/agboss#1260, #1104):
  `PostgresLiveLeasesError`'s message now says `allowLiveLeases` in the connection's settings and
  `postgresAllowLiveLeases` in the application's environment next to the command's flag, so an
  operator whose start with `SchemaSetup.MigrateOnStart` is refused knows the switch without reading
  the README. Only the text changes.

- **A Stryker Timeout of the clock that is not listed is run again alone before it fails a mutation job** (agbossjs/agboss#1367, agbossjs/mongodb#103): which static mutants end as Timeouts moves from run to run on a loaded CI runner, so a list only hides it. `scripts/stryker-timeouts.mjs --rerun` (wired into `ci.yml` and `mutation-nightly.yml` for every shard) runs each such mutant again in a fresh Stryker process (`--concurrency 1 --force --mutate <file>:<lines>`, the shard's own config and servers, a 10 min `timeoutMS`, its own report, incremental file and temp dir): Killed is told and passes; Survived, a second Timeout of the clock, an error or a mutant the rerun does not find fails, unless the mutant is listed. A listed mutant is not rerun and keeps its rules (a Survived one, a stale entry, fails); more than 10 unlisted Timeouts of the clock is no flake and fails without a rerun. The script and its helper `scripts/stryker-rerun.mjs` are the core's, byte for byte. Test-only and CI changes; no product behaviour changes; no migration.

- **A Stryker Timeout in a mutation shard is a hang, not a hidden survivor** (agbossjs/agboss#1367, agbossjs/mongodb#103): Stryker's limit for one mutant is 1.5 x the net time of the tests that cover it + `timeoutMS` (20 s), and the net time leaves out hooks and setup, so a mutant no test kills could not finish within it, read as a Timeout, and counted as killed. Each shard of `scripts/mutation-shards.mjs` now has its own `timeoutMS` (120 s at least) beside a `timeoutFactor` of 3, so the limit is 3 x the shard's whole run, and `scripts/stryker-timeouts.mjs` (the core's, as it is) fails a shard's job in `ci.yml` and `mutation-nightly.yml` on any Timeout the time limit ended, and on any RuntimeError or CompileError, that is not in `scripts/stryker-proven-hangs.json` (shard, file, mutator, replacement, an anchor, kind, reason), or on an entry that matches no mutant of its shard; a Timeout of Stryker's hit limit (a loop that does not end) is counted, not listed. The `effects-and-calls`, `pauses` and `money` shards no longer set `testNamePattern`, which vitest keeps as an override of the pattern Stryker sets for each mutant, so every mutant ran every test of the shard: `tests/contracts/mutation-contracts.ts` leaves the other contracts out by the shard. The watch's loops read their abort signal through `hasEnded(signal)` in the loop, so Stryker counts the hits of a mutant of it (a closure made before the loop was evaluated once and the loop spun until the clock's limit). The cold runs found seven survivors in `effects-and-calls` that read as Timeouts, killed by tests. Test-only and CI changes; no behaviour changes; no migration.

### Added

- **The pause store, contract v2** (#936, #910) — `PostgresPausedExecutionRepository` keeps a
  pause's deadline, reminder and notices, on migration `0031_pause_deadlines_and_notices`
  (`agboss_pauses.expires_at` / `remind_at` / `channel`, `agboss_pause_notices`; it only adds: no
  `record` is rewritten, `channel` is filled from it). An answer is refused at or after `expiresAt`
  in the same `UPDATE … WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > $at)` that
  would record it; a transition and its notices — one ordered mailbox per pause and receiver, in
  `agboss_pause_notices` — are one transaction (a pause row lock, `READ COMMITTED`): never a change
  without its notice nor a notice without its change. Delivery claims a mailbox with `FOR UPDATE
SKIP LOCKED` under a random token (two instances never claim one), acknowledges, retries and sets
  aside only for that token, and keeps the head notice's time (`head_written_at`) for the retention's
  look. The scans (`expires_at` / `remind_at` on partial indexes, pages by `seq`, the `bigserial`
  insertion sequence — a cursor never meets a reused id), the retention that keeps a pause with a live
  mailbox, `deleteByTenantIdAndThreadIdAndRunId` and the answer log's `markPauseAnswerNotTaken`
  (the first entry's place in the order kept) complete the contract; the core's shared contract suite
  passes on PostgreSQL 16, pinned at the core commit `17ac3a56`.

- **The direct A2A replies, shared by the pods** (#860) — `PostgresA2ADirectMessageRepository`, the
  core's `A2ADirectMessageRepository` on migration `0030_a2a_direct_messages`
  (`agboss_a2a_direct_messages`): a skill that answers with a `Message` keeps its reply once, and a
  resend of the same `messageId` to any pod gets it — never a second run or charge. The message's
  id is claimed in the A2A task store's `agboss_a2a_messages` (a claim of no task, `task_id` `''`)
  in the same transaction as its row, so a task message and a direct message of one id are never
  both kept. Completing, taking over a lost attempt and removing a failed one are compare-and-set
  statements; the retention sweep removes the oldest rows a page at a time and frees their ids'
  claims, locking each claim before it deletes it (a resend saving under it is waited for). A reply
  is NUL-escaped `jsonb`; a row whose state and reply disagree is refused (by the table's check too).
  Declares `backend = "postgres"`: list it beside `PostgresA2ATaskRepository`, or an application
  with a direct-reply skill does not assemble (`[a2a.message-store-not-shared]`).
- **The A2A tasks, shared by the pods** (#824) — `PostgresA2ATaskRepository`, the core's
  `A2ATaskRepository` on migration `0026_a2a_tasks` (`agboss_a2a_tasks`, `agboss_a2a_messages`):
  the same `messageId` sent to two pods at once starts one execution and both answer the same task;
  `GetTask` / `ListTasks` (with its `totalSize`) read any pod's tasks; the retention sweep removes
  finished tasks with their messages. Declares `backend = "postgres"`: an application serving A2A on
  `PostgresExecutionLeaseRepository` lists it, or assembly refuses it (`[a2a.task-store-not-shared]`).
- **A run's record by its id** (#808) — `PostgresExecutionRecordRepository.findByTenantIdAndRunId`,
  the core's new record contract method (an A2A task's read repair finds its root record however
  many later turns its thread has), on migration 0025's index `(tenant_id, run_id)`. The process
  harness serves A2A v1.0; the old wire's trusted mesh dedupe test is gone with that wire.
- **A child queued by one pod wakes the others** (#777) — `PostgresChildExecutionQueueRepository`
  notifies `agboss_child_queued` (payload: its schema) in the statement that queues a child and
  implements the core's `watchQueued` with a `LISTEN` on a connection of its own per instance
  (`PostgresConnection.listen`): an idle pod claims at once instead of at its next sweep. Idle on an
  empty queue; a dropped connection reconnects and wakes once; a notification lost costs at most a
  sweep.
- **The ledger's entries are pruned** (agbossjs/agboss#771) — migration `0023_cost_entries_pruned`:
  `agboss_cost_entries.made_at` (indexed; entries of before dated `infinity`, never pruned) and
  `agboss_cost_entries_pruned`, the pruning mark. `deleteEntriesByMadeAtBefore` raises the mark and
  deletes in one statement; `saveAll` reads the mark `FOR SHARE` in its own statement and refuses an
  entry made before it that the table does not hold (`CostLedgerEntryExpiredError`, nothing added).
  Without the mark's row a save fails with `PostgresLedgerMarkMissingError`
  (`postgres.ledger-mark-missing`) and adds nothing. 0023's header also corrects 0022's, which
  described dropped ids.

- **Every store of the core on PostgreSQL** (#482, #483; #1, #3, #5, #8) — `PostgresExecutionLeaseRepository`,
  `PostgresExecutionRecordRepository`, `PostgresExecutionTreeRepository`,
  `PostgresPausedExecutionRepository`, `PostgresChildExecutionQueueRepository`,
  `PostgresCheckpointSaver` (LangGraph's `PostgresSaver` on the shared pool),
  `PostgresFencedEffectRepository` (#500, the work gets the transaction's `PoolClient`),
  `PostgresExecutionLeaseEventRepository` (#501), `PostgresCostLedgerRepository`,
  `PostgresExecutionHistoryRepository`, `PostgresRateLimitRepository`,
  `PostgresMeshRequestRepository` and `PostgresOutboundCallRepository` (#505, #508), on one `pg`
  pool per instance (`PostgresConnection`: `postgresUrl: Secret`, `postgresPoolSize`,
  `postgresMigrateOnStart`, declared environment fields, #511).
- **Migrations** (#482 AC5) — `migrations/0001` … `0021` and LangGraph's checkpoint tables under one
  advisory lock per schema: `npx agboss-postgres migrate --url <url>`, `migratePostgres({ url })`, or
  `postgresMigrateOnStart`; a second run changes nothing; `PostgresSchemaMissingError`,
  `PostgresSchemaTooNewError`, `PostgresMigrationChangedError`, `PostgresSettingsError`.
- **One backend for the fencing stores** (#526; #11) — the lease, fenced-effect and outbound-call
  stores declare `static store = { backend: "postgres" }` (#825); a mixed layout fails assembly.
- **The database's clock decides a lease's expiry** (#533; #16) — `clock_timestamp()` inside each
  statement that takes, renews, yields, reclaims, fences or closes a lease; every take and renewal
  answers `remaining`; pods whose clocks disagree agree on the instant of expiry.
- **Proved on PostgreSQL** — the core's `storeConformance` over all 13 stores, the interleaving
  explorer (#533) and the linearizability checker (#23), the fault suite (#484; #15, #27: the real
  clock, three CI shards), two-process tests of each acceptance criterion (a takeover after
  SIGKILL, `AnyInstance` children once, a pause answered on the other pod, a shared budget and rate
  limit, the history export, mesh deduplication, a payment reconciled after its pod froze).
- **The release workflow** (#691) — a pushed tag `postgres-vX.Y.Z` publishes to npm with
  provenance, only on the published core (`.agboss-version.json` `source: "registry"`,
  `node scripts/pin-framework.mjs --registry X.Y.Z`) and after CI passed on that commit; a dry run
  on every pull request that touches it.

- **Every store command is bounded** (agbossjs/agboss#928, agbossjs/postgres#96): the pool sets
  `statement_timeout` (the environment's `postgresCommandTimeoutMs`, settings `commandTimeout`;
  default `DEFAULT_COMMAND_TIMEOUT`, 10 s; 100 to 30 000 ms, 0 refused) and `query_timeout` a second
  later. A command that does not answer is `StoreCallTimeoutError` (`store.call-timeout`, source
  `Command`), its outcome unknown: under a lease the holder hands the tree over. A connection lost
  under a COMMIT or a single write is `StoreOutcomeUnknownError` (source `Transport`,
  agbossjs/agboss#1017); a statement inside a transaction or a read stays an ordinary error. After a
  client-side timeout the socket is destroyed and no `ROLLBACK` is queued behind the hung statement.
  Retention deletes (`delete…Before`) run under `LONG_COMMAND_TIMEOUT` (5 min). A session idle in a
  transaction is ended by the server after `postgresIdleInTransactionTimeoutMs` (settings
  `idleInTransactionTimeout`, default 10 s): a frozen holder's lease row lock is freed, so `app.cancel`
  and a takeover are not held by it. A URL's `connect_timeout=0` is now a `PostgresSettingsError`
  (it read as the 10 s default), `connect_timeout=1` is 2 s as in libpq. No migration.

- **An open pause can be reassigned** (agbossjs/agboss#946, core `app.reassignPause`):
  `PostgresPausedExecutionRepository` implements `reassignByTenantIdAndPauseId` — one transaction: the
  old pause row-locked and closed `Cancelled` / `Reassigned` with `reassignedTo`, its `closed` notices
  written when it was sent, the replacement inserted `Pending` and unsent under the step key
  `<original>~r<n>` (of two racing reassignments, or a reassignment and an answer, exactly one wins) —
  and `findPendingUnsentReassignedBefore` (keyset `(askedAt, tenantId, pauseId)`, the re-send look's
  read after a pod was killed between the write and the new message). The retention keeps a reassigned
  pause while its replacement is stored. Migration `0035_pause_reassignment` adds the partial index of
  that scan (no column). Migrate (`agboss-postgres migrate`) before rolling out.

- **`PostgresConnection` has `onAbandon()`** (agbossjs/agboss#954, core `OnAbandon`): a stop that abandons its `onDestroy` destroys the listeners' and the pool's sockets, synchronously, and ends the pool.

- **`PostgresDriver`, and a tree's checkpoints deleted by their stored root** (agbossjs/agboss#1321d, #1321f): `@DatabaseStorage({ driver: PostgresDriver({ url: secret("POSTGRES_URL"), schema, poolSize, timeouts }) })` brings the connection and every store, with the lease store and the coordination stores named and `agboss migrate db` wired to `migratePostgres` (`StorageMigrate`, refusing live leases unless `--allow-live-leases`); the environment's `postgres…` fields stay for an application without a storage component. `PostgresCheckpointSaver.deleteThread(rootExecutionId)` deletes the thread and every thread whose stored `root_id` is it — never by a range or a prefix of thread ids: `checkpoints` and `checkpoint_writes` get a `root_id` column and an index after `PostgresSaver.setup()` (a step of the setup, not a numbered migration), written from `configurable.root_execution_id` after each write, a row written without it taking its thread id's first segment by a trigger.

- **Stop and pause marks, the status history and the cluster mirror on the lease row** (agbossjs/agboss#1341, #1321e): `agboss_execution_leases` keeps `stop_requested_at` / `stop_mode`, `is_externally_paused` with its reason and mode, and `fenced_through_token` (`GREATEST` of itself and the row's token on an immediate pause, never lowered, never cleared); `requestStop`, `stopOf`, `requestPause`, `unpause`, `pauseOf` and `markedOf` (one read) are on the row, each mark in ONE transaction with its `agboss_thread_status_transitions` row (the record store's `append`, `complete` and `completeIfStatus` write theirs in the transaction of the status change; `statusHistory`, `forgetStatusHistory`). The fenced-effect and outbound-call checks read the tree's ROOT row — also for a child's key — and refuse with `ExecutionPauseFencedError` (a write of the root's lease at or under the fenced token, a child's while the root's current token is the fenced one), `ExecutionStopFencedError` (an immediate stop with no cancel) or `ExecutionCancelFencedError`. `syncClusterLease`, `endClusterLease` and `mirroredLeaseOf` mirror a cluster's lease in one atomic upsert that keeps the marks and never lowers the token (`Behind` / `Retired`); a mirrored row passes `expires_at > now` unchanged. The memory sweep (`deleteIdleThreads`, `@Memory({ ttl })`) empties an idle thread, leaving an owned one as a tombstone (`is_swept`) only its owner restarts; summaries name their `memory`.

### Guarantees and safety fixes (before any release)

- A yielded lease stays its holder's, renewed (#516; #4); a finished lease is never taken again,
  migration `0017` (#520; #9); a lease is over at its expiry for its holder too (#534; #12, #14).
- Text with a NUL character round-trips (#521; #6, migration `0013`).
- Business keys, tenant, owner and thread ids are checked as a key's text at every store entry —
  lone surrogates, controls, invisible and unassigned characters refused (#538, #547, #552, #556,
  #580, #589; #13, #17, #18, #20, #25).
- Every execution id is kept once (#591, #638, #663; #24, #29, #31: migrations `0018` – `0020`); the
  pause answer log is keyed by tree, another tree's approval kept (#676; #34, migration `0021`);
  a minted thread id is a new thread (#550, #578, #613; #22, #26).
- A child's end is heard once (#562; #19); a held job's paid action is refused once another process
  spent the tenant's day (#634; #30); every automatic undo runs once (#607; #27).
- The published package keeps its command: `bin` is `bin/agboss-postgres.js` (npm 12 dropped the
  `./bin/…` form from the tarball's manifest, #691).

### Fixed

- **A question role's pause is read back** (agbossjs/agboss#746) — the pause row check took every
  `ask` for an approval's tool call (`callId`, `tool`, `summary`), so a question asked by a flow step
  (agbossjs/agboss#659) or an agent's tool (#712) failed its execution reading its own pause. A
  question's ask (`component.kind: "question"`) is kept as written; an approval's still needs its
  tool call. The core's `pausedExecutionContract` now has the case.
- **The README's wiring compiles** (agbossjs/agboss#749) — _1. List the stores_ imported `days` from
  `@agboss/core/units`, which has none; it reads `executionRecordRetention: hours(24 * 30)`.
- **A reconnect of the child queue's `LISTEN` watch no longer leaves the old connection attached** (agbossjs/postgres#130, written agbossjs/agboss#130 as the fragment check wants it): every connection added its drop to the listener's own signal, which only `destroy()` aborts, so each reconnect (a proxy that drops idle connections, a failover loop, the liveness ping) kept its `pg.Client` and `Socket` reachable for the life of the process, up to about 2,900 a day. A connection's drop now leaves the signal when its socket closes. A test makes five reconnects, and as many failing attempts, and counts the listeners on the signal.
- **The test of a business key's advisory lock kills its mutant on every run** (agbossjs/agboss#137, agbossjs/agboss#1367): "two business keys of one tenant do not wait on each other" started the slow call without waiting for it to take its lock, so a mutant that gave every key one lock survived when the fast call locked first (3 failures in 8 runs; `mutation effects-and-calls` was red on main at 99.48 %). The slow effect's work now signals that it runs, which is after the lock is taken, and the fast call starts only then. No change to the store.
- **The child queue's `LISTEN` notices a connection that dies silently** (agbossjs/agboss#789) — a
  half-open TCP connection (a NAT or a load balancer that lost its state: no FIN, no RST) no longer
  stops the wake-ups of #777 with no sign. The watch pings its connection (`SELECT 1`, plus TCP
  keepalive) and, when it is not answered within `postgresWatchLivenessSeconds` (default 10 s, at
  least 2: `PostgresConnectionSettings.watchLivenessSeconds`), logs `child-queue.watch-connection-lost`
  at `warn`, listens again on a new connection and wakes the claimers once. Every timer is on the
  `Clock`. `PostgresChildExecutionQueueRepository` takes the `Logger` as its fourth dependency.
- **The stores read a pause, an answer, a history record and a paused run through the core's schemas**
  (agbossjs/agboss#934): every field the readers read is checked — a history record's pauses and its
  children's at any depth, a pause's `answer` and its names, a log entry's — by the core's
  `pauseRecordOfJson`, `pauseAnswerRecordOfValue`, `executionHistoryRecordOfJson` and
  `pausedRunOfValue`. A value that is neither shape throws `StoredNamesUnreadableError`, naming the
  record's id and the field, never a value; text that is not JSON is refused by name too, never quoted.
  Rows written by 0.1.0 read as before; nothing is migrated.
- **An instance's stop against a quiet PostgreSQL leaves no connection open** (agbossjs/agboss#954) — `PostgresConnection.onDestroy` waited for `pool.end()`, which returns only when every client is back: a client in the middle of a statement the server never answers never was, and an idle one's graceful end waits for the server too. It now drops every client's socket (statements in flight reject) and does not wait for them; the child queue's LISTEN connection a stopped worker never closed is dropped with it, and after the stop begins no listener opens or reconnects.
- **No store call waits forever for its connection** (agbossjs/agboss#989): a statement waited for a
  connection that never answered its start — a black-holed network, a proxy that drops the forward,
  a socket connected to itself — forever. It now rejects with `pg`'s connection timeout after the
  URL's `connect_timeout` (libpq's, whole seconds), else `DEFAULT_CONNECT_TIMEOUT` (10 s): the pool,
  the child queue's `LISTEN` connection and `migratePostgres`. The test setup pins `localhost` to the
  address the server answers on, so a test connection cannot connect to itself (what hung the
  interleaving explorer for 17 minutes). The bound of a statement's own run time is
  agbossjs/agboss#928. No migration.
- **A COMMIT or a single write is a definite failure only when the error proves nothing was applied** (agbossjs/agboss#1017, agbossjs/postgres#113): the classifier was a blacklist of nine transport codes, so `08007`, `08P01`, `XX000` (a pooler's dropped upstream), `53100`, `58030`, `57P04`, `ECONNABORTED`, `EHOSTUNREACH`, TLS and stream errors at COMMIT were read as known failures, and the step failed and undid work after a charge that may have committed. Now only pg's never-sent errors and a server abort of a whitelisted SQLSTATE class (`09`, `21`, `22`, `23`, `25` but `25P03`/`25P04`, `2F`, `38`, `40` but `40003`, `42`, `44`, `P0`), with severity `ERROR`, of one statement (not a `CALL`, a `DO` or several statements), are known; everything else after the send is `StoreOutcomeUnknownError`. A connection of unknown outcome is ended at once: the pool never hands it out again, and every later statement on it (LangGraph's `PostgresSaver` rolls back in its own `catch`) rejects with that same outcome. `pool.query` with a query config is read as the text form is. No migration.
- **A settings object's `watchLivenessSeconds` is checked** (agbossjs/agboss#1029) — `new PostgresConnection({ url, watchLivenessSeconds: 0 | 1 | -1 | 2.5 | NaN })` is refused with a `PostgresSettingsError` naming the field (a whole number of at least 2), as `postgresWatchLivenessSeconds` is in the environment; before, `0` made the watch fail later with a misleading message and `1` pinged every 0.5 s.
- **`agboss-postgres migrate` tells the truth when only the checkpoint index step fails**
  (agbossjs/agboss#1102, after #1038): a cancelled `CREATE INDEX CONCURRENTLY`, or a role that may
  migrate but does not own `checkpoints`, made the command print "the migration failed" and drop every
  `applied …` line, though the numbered migrations and LangGraph's setup had committed. It now lists
  what the run applied (or `nothing to apply …`), then prints `index checkpoints_latest_by_step
(<schema>) failed: <cause>; …` and exits 1 as before. An INVALID index the failed build left is
  dropped when the session may; otherwise the next `migrate` drops it and builds the index again
  (reads are correct meanwhile, `latestByStep` slower). `migratePostgres` rejects with the new
  `PostgresStepIndexError` (`code: "postgres.step-index-failed"`, `report`: what the run applied), so a
  script tells "schema not migrated" (any other error) from "index not built".
- **`agboss-postgres migrate` no longer waits for another transaction to drop an INVALID checkpoint
  index** (agbossjs/agboss#1116, after #1102): `DROP INDEX CONCURRENTLY` waits for every transaction
  that holds a lock on `checkpoints`, an idle reader included, so after a cancelled build the run
  could wait for hours (44 s with a session idle in a transaction, the blocker's lifetime). The drop
  now runs under a `lock_timeout` of 3 seconds. When it gives up, the INVALID index stays, the run
  ends with exit 1 and the build's own cause, and the line says `an INVALID index
checkpoints_latest_by_step stays: the next migrate run drops and rebuilds it`
  (`PostgresStepIndexError.invalidIndexLeft`). The drop at the start of the next run has the same
  bound. Both drops stay `CONCURRENTLY`: no write to `checkpoints` waits for them.
- **The release changelog fold handles a BOM, lone-CR line endings and a failed run** (agbossjs/agboss#1118): a UTF-8 BOM before the version heading or CR-only line endings made `changelog-assemble` miss the section and write a second one (even for a released version); the file is now parsed as LF and written back in its own form, the written file is verified before it replaces CHANGELOG.md (a failed run leaves it byte-identical and keeps the fragments), a bullet with trailing spaces is not written twice, and the release checklist's static chain check also sees `a&&b` and `a &&\` and each block's first line.
- **A stored text that is not JSON fails with `StoredNamesUnreadableError`** (agbossjs/agboss#1121) — a paused run or a pause answer (and, on MongoDB, a pause, its closing and a history record) whose stored text was no JSON failed with a plain `Error` that had no `code`, while a record that failed the schema check was `StoredNamesUnreadableError` (`code: "stored.unreadable"`). Both are the coded error now, with the row's ids; its `cause` is a `SyntaxError` that keeps no stored text (the parser's own message quotes it).
- **`watchLivenessSeconds` and the URL's `connect_timeout` have an upper limit** (agbossjs/agboss#1129) — a value above 3600 s is refused with a `PostgresSettingsError` naming the field, on the settings object, in the environment (`postgresWatchLivenessSeconds`) and in the URL (`connect_timeout`); before, a value of 2147484 s or more overflowed Node's timer (2^31-1 ms) and the timer fired at once. The connection also copies the settings object it is given: changing it after construction no longer bypasses the check.
- **A fenced effect's stored result that is not JSON fails with `StoredNamesUnreadableError`**
  (agbossjs/agboss#1166): its replay threw a `SyntaxError` with no `code` whose message quotes the
  stored text (the caller's data, agbossjs/agboss#906 D4-b). It is the coded error now
  (`code: "stored.unreadable"`, the effect's name), its `cause` a `SyntaxError` that keeps no text.
- **Every row lock of the fence is proven by a test and a mutant** (agbossjs/agboss#1302): a fenced
  write of a child placed `AnyInstance` reads its root's cancel mark `FOR SHARE`. That is the only
  lock it holds on the root's lease row, so a cancel of the root answers and commits its mark only
  after the child's write ends. The fence's `FOR UPDATE` on the child's own lease row makes a renewal
  or a takeover of that lease wait for the write. The take's read of the lease before it waits for a
  release in progress, so a released lease is never named as taken over. The behaviour is unchanged.
  Until now, dropping the first two locks left every test green and made no mutant: Stryker replaces
  a whole string, never a clause inside SQL. Each lock clause of the `fencing` mutation shard is now a
  constant of its own, and two-connection tests kill the mutants that drop them. No migration.
- **A chain of checkpoint writes keeps the tree's root, and the root-id setup no longer deadlocks with the step-index build** (agbossjs/agboss#1321d, #962): `put` answers the config with the `root_execution_id` it was given, so the next `put` of the chain (LangGraph passes the answer on) stores the same root — before, its row was given the thread id's first segment by the table's trigger, which deleted a thread of another tree whose id merely looks like a child's. The setup's `ALTER TABLE` / `CREATE INDEX` of `root_id` (locks even when nothing changes) runs only when the catalog says a part is missing, so a second concurrent migration never waits for a `CREATE INDEX CONCURRENTLY` that waits for it.
- **Every lock, tenant and token clause of the money-path SQL is proven by a test** (agbossjs/agboss#1327):
  Stryker replaces a whole SQL string with `""` and never drops a clause inside it, so a mutation shard
  at 100 % said nothing about a `FOR UPDATE`, a `SKIP LOCKED`, a tenant predicate or an `ON CONFLICT`
  target in a statement. A sweep that dropped each clause of the `effects-and-calls`, `pauses`, `money`
  and `migrations` shards in turn found the clauses no test missed. Each now has a test that fails
  without it, and the lock, the conflict target and the guards of the statements that matter are
  constants of their own, so the shard drops them too. Two-tenant tests stand for the tenant predicates:
  the answer to a pause, the reassignment, the paused run, the business key's effect and the child's
  claim of one tenant never touch another's. Clauses that no behaviour needed are removed (`WHERE id` of
  the one-row pruning mark, the `RETURNING` of a slot's insert, a `NOT NULL` test beside a comparison
  that is never true of NULL). The statements' behaviour is unchanged. No migration.
- **The outbound call's close names the lease's token again** (agbossjs/agboss#1327): the previous
  change removed the `token` clause of `CLOSE` as true in every state under `LOCK_LEASE`'s row lock. It is
  restored as the last guard should that lock be dropped or reordered, as a constant of its own with a
  reasoned `Stryker disable` (no test can fail without it while the lock holds). Behaviour unchanged.
- **Every tenant, holder and token clause of the lease and fence statements is proven by a test**
  (agbossjs/agboss#1327): the sweep that dropped each clause of the `money` and `pauses` shards in turn
  now covers the non-lock clauses of the `fencing` shard. The clauses that named a lease or a scope
  (the tenant and the root, the holder and the token of a renewal, a yield, a reclaim, a release and a
  retire; the fence's and the cancel check's tenant; the outbound call's close), the lease row's lock
  footprint, what a take clears, the mark's refreshed time and the two `ON CONFLICT` targets had no
  test that failed without them. Each has one now (two trees of two tenants that share a root id; a
  second unique key whose violation must be an error) and the take's clean-up, the mark's time and the
  conflict targets are constants of their own, so the shard drops them too. One clause is removed:
  the token of the outbound call's close, which the same transaction had just read under the row's
  lock. The statements' behaviour is unchanged. No migration.
- **A reclaim under an `Immediate` pause inherits the fence** (agbossjs/agboss#1341c): the reclaim's one statement (and `syncClusterLease(lease, { isReclaim: true })`'s upsert) raises `fenced_through_token` to `GREATEST(itself, token + 1)` while `is_externally_paused` and `external_pause_mode = 'immediate'`, so the holder's first write on the reclaimed token is refused and it parks; under an `AfterStep` pause or after `unpause` the fence stays.

### Changed

- **A pause record stores its kind and names its step** (agbossjs/agboss#801) — migration
  `0024_pause_kind`: the record's `kind` (`approval` | `question`) is read as written, never told by
  its `component`, and `agent` is `step`. A row written before is rewritten once by the rule it was
  written under: a question role's component → `question`, every other pause → `approval`.

- CI installs only reviewed releases (`npm ci`, `--before` three days back, #523; #7); the gate
  fails by name unless every declared test file ran (#630; #28).
