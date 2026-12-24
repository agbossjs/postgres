# @agboss/postgres

**Version 0.1.3 · Released 2026-12-17 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.3](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/CHANGELOG.md)

## What is @agboss/postgres?

`@agboss/postgres` is the PostgreSQL storage for [AGBoss](https://github.com/agbossjs/agboss), a typed language for agent harnesses (HarnessDSL) embedded in TypeScript and compiled to LangGraph. It lets several application instances — each its own process, with no shared disk, such as pods on different Kubernetes nodes — share execution trees on one PostgreSQL database, so the core's guarantees under failure hold across instances.

What that gives an application:

- **Takeover.** A pod that dies mid-run is taken over by another from its last checkpoint.
- **Queued children.** Children queued with `ChildPlacement.AnyWorker` are claimed by any instance, each exactly once.
- **Pauses.** A pause made on one instance is resumed on another.
- **Shared limits.** Budgets, provider rate limits, the execution history and mesh request deduplication are shared: a tenant's $10 day is $10 across every pod.
- **Calls that leave the system.** A payment is recorded before it is sent and reconciled, never sent again blindly, when the pod that sent it dies or freezes mid-call.

Each of these is proven by two real `node` processes on one database (see [How is @agboss/postgres tested?](#how-is-agbosspostgres-tested)).

## What changed in @agboss/postgres 0.1.3?

`@agboss/postgres` 0.1.3 adds an opt-in hybrid knowledge base, `@agboss/postgres/rag`, and moves onto `@agboss/core` 0.1.3 from npm, with one new migration, `0002_0_1_3_steer_fence`. **Upgrading from 0.1.2 needs that migration:** stop every 0.1.2 instance, run `npx agboss-postgres migrate` (or `agboss migrate db`), then start 0.1.3. Under the default `SchemaSetup.Check` an unmigrated database fails the start with `PostgresSchemaMissingError`. The full list is in the [CHANGELOG](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/CHANGELOG.md).

- **Knowledge base** (agbossjs/postgres#153): `PostgresHybridRagSource` — full-text and pgvector search in one table. It needs the `vector` extension, which only this entry needs; see [Does the knowledge base need pgvector?](#does-the-knowledge-base-need-pgvector).
- **Migration `0002_0_1_3_steer_fence`** (agbossjs/postgres#154): `pending_steer` on `agboss_tree_fences` (an operator's pending directive) and the index `agboss_pauses_by_pause_id`. A 0.1.2 database applies this one file alone.
- **Checkpoint saver:** `PostgresCheckpointSaver` extends the core's `BaseCheckpointSaver`; `@langchain/core` and `@langchain/langgraph-checkpoint` are no longer peer dependencies.
- **Steer:** the lease store keeps an operator's pending directive: `recordSteer`, `pendingSteerOf`, `claimSteer` and `clearSteer`.
- **Pauses:** `resolveOnPollByTenantIdAndPauseId(…, actor?)` records who answered a polled pause, and `PauseFilter.pauseId` finds a pause by its id across tenants.
- **Marks and cancels:** an erased tree takes no mark, `requestCancel(tree, transition?, { expectedHoldEpoch })` now answers a boolean (whether the mark is set) and can be bound to a hold epoch, and a reclaim racing a tree's first pause keeps its new token fenced.

## How do I install @agboss/postgres?

`@agboss/postgres` installs from npm next to `@agboss/core`; version 0.1.3 declares the peer dependency `@agboss/core` `^0.1.3`, depends on `pg` and `zod`, and runs on Node.js 22.16 or newer. Its CI runs the tests on stock `postgres:16`, as [`package.json`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/package.json) and the [CI workflow](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/.github/workflows/ci.yml) show.

```sh
npm install @agboss/postgres
```

The package has two entries: `@agboss/postgres` (the stores, the driver and the migration) and `@agboss/postgres/rag` (the opt-in knowledge base).

## How do I name the database for an application?

An application on `@agboss/postgres` names its storage with `@DatabaseStorage` and `PostgresDriver`, which brings `PostgresConnection` and every store of the package. Its options are read once when the application starts: the URL is a `secret(…)`, never printed, and every duration is a `Milliseconds`. That is the only source of the connection: the application's environment is not read (agbossjs/agboss#1324), and a store class listed in `providers` beside a storage is `[storage.providers-conflict]`.

```ts
import { DatabaseStorage, secret } from "@agboss/core";
import { minutes, seconds } from "@agboss/core/units";
import { PostgresDriver } from "@agboss/postgres";

@DatabaseStorage({
  driver: PostgresDriver({
    url: secret("POSTGRES_URL"),
    schema: "desk",
    poolSize: 20,
    timeouts: { commandTimeout: seconds(10), watchLiveness: seconds(20) },
  }),
  auditLogTtl: minutes(60 * 24 * 30),
  ledgerEntriesTtl: minutes(60 * 24 * 90),
})
export class DeskDatabase {}
```

- **Migrating:** `agboss migrate db` migrates the schema of the application's driver. It refuses with `StoreError.LiveLeases` while a lease is live, unless the command says `--allow-live-leases`.
- **Reading the schema (agbossjs/agboss#1624):** `agboss db status` and `agboss db check` read the schema without changing it: which migrations are applied and pending, whether each pending step is `online-safe` (the previous version keeps running while it is applied) or `stop-required`, and the execution leases and instances that are live. A migration file says which it is in its leading comment lines (`-- agboss:safety online-safe`, `-- agboss:min-reader <schema version>`); a file with none is `stop-required`. `--online-only` refuses a pending `stop-required` step before any is applied; `--dry-run` lists what would be applied. An online-safe step never waits for a live lease.
- **Clusters:** a `@ClusterStorage` of another backend (Redis) takes the coordination stores' place; the lease store stays the application's durable one.
- **Bundles:** `POSTGRES_STORES` is every store the driver brings. `POSTGRES_DURABLE_STORES` is the same without the leases, the child queue, the rate limits and the two stores that check the lease in their own transaction (fenced effects, outbound calls) — for a driver of your own over the same classes (`defineStorageDriver`).
- **Inspecting:** `agboss describe` names each store the storage provides.

### Which stores does PostgresDriver bring?

`PostgresDriver` brings fifteen stores, one per core contract, each on its own tables of the schema. They are exported from `@agboss/postgres`, and the tables are created by the migrations in [`migrations/`](https://github.com/agbossjs/postgres/tree/postgres-v0.1.3/migrations).

| Store                                   | Core contract                   | Tables                                                                                               |
| --------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `PostgresExecutionLeaseRepository`      | `ExecutionLeaseRepository`      | `agboss_execution_leases`, `agboss_tree_fences` (cancel, stop, pause and hold marks), erasure state  |
| `PostgresExecutionRecordRepository`     | `ExecutionRecordRepository`     | `agboss_threads`, `agboss_execution_records`, `agboss_builds`, …                                     |
| `PostgresExecutionTreeRepository`       | `ExecutionTreeRepository`       | `agboss_execution_tree_keys`                                                                         |
| `PostgresPausedExecutionRepository`     | `PausedExecutionRepository`     | `agboss_paused_executions`, `agboss_pauses`, `agboss_pause_notices`, `agboss_pause_answers`          |
| `PostgresChildExecutionQueueRepository` | `ChildExecutionQueueRepository` | `agboss_child_execution_queue`                                                                       |
| `PostgresCheckpointSaver`               | LangGraph `BaseCheckpointSaver` | `agboss_checkpoints`, `agboss_checkpoint_writes`                                                     |
| `PostgresFencedEffectRepository`        | `FencedEffectRepository`        | `agboss_fenced_effect_marks`, `…_results`, `…_business_results`                                      |
| `PostgresOutboundCallRepository`        | `OutboundCallRepository`        | `agboss_outbound_calls` (and the leases' `superseded` column)                                        |
| `PostgresExecutionAuditLogRepository`   | `ExecutionAuditLogRepository`   | `agboss_execution_lease_events`                                                                      |
| `PostgresCostLedgerRepository`          | `CostLedgerRepository`          | `agboss_cost_counters`, `agboss_cost_max_spend`, `agboss_cost_entries`, `agboss_cost_entries_pruned` |
| `PostgresExecutionHistoryRepository`    | `ExecutionHistoryRepository`    | `agboss_execution_history`                                                                           |
| `PostgresRateLimitRepository`           | `RateLimitRepository`           | `agboss_rate_limit_keys`, `…_slots`, `…_window_buckets`, `…_pauses`                                  |
| `PostgresMeshRequestRepository`         | `MeshRequestRepository`         | `agboss_mesh_requests`                                                                               |
| `PostgresA2ATaskRepository`             | `A2ATaskRepository`             | `agboss_a2a_tasks`, `agboss_a2a_messages`                                                            |
| `PostgresA2ADirectMessageRepository`    | `A2ADirectMessageRepository`    | `agboss_a2a_direct_messages`, its ids claimed in `agboss_a2a_messages`                               |

### What is shared across pods when every store is listed?

With all of the stores of `@agboss/postgres` listed, nothing of the application is per pod: budgets sum every pod's spend, a provider's limits hold across pods, and `agboss executions export` on any pod lists every pod's executions. A mesh request retried against another pod is answered from the first run.

- **A2A tasks** (agbossjs/agboss#824): a message resent to another pod — the same `messageId` — gets the task the first pod accepted, never a second execution; `GetTask` and `ListTasks` read it on any pod. An application that serves A2A on these leases without `PostgresA2ATaskRepository` does not assemble (`[a2a.task-store-not-shared]`).
- **Direct replies** (agbossjs/agboss#860): a skill that answers with a direct `Message` keeps its reply in `PostgresA2ADirectMessageRepository`, so a resend to any pod gets the reply the first run made. Without it such an application does not assemble (`[a2a.message-store-not-shared]`).

### Whose clock decides when a lease ends?

The database's clock decides when a lease ends (agbossjs/agboss#533). Every statement of `@agboss/postgres` that takes, renews, yields, reclaims, fences a write under or closes a lease reads `clock_timestamp()` inside itself, so pods whose wall clocks disagree by seconds or minutes agree on the instant of expiry.

- Each take and renewal answers the time the lease has left, which the holder counts down on its monotonic clock less a 1 s margin.
- Under `testWith` and the contract suites the test's clock is injected instead (`StoreClock`), so time can be moved.
- An outbound call's attempt times are the database's too (agbossjs/agboss#658); other times (records, retention) are the application's `Clock`'s.
- Every store injects `PostgresConnection` — one `pg.Pool` per application instance, ended when the instance stops — and answers `ping()` with `SELECT 1` (`app.checkReadiness()`).
- A project subclasses a store through public tokens only: `@Injectable({ deps: [PostgresConnection, StoreClock, ApplicationContext] })`, the store's own `deps`.

### Why must the lease, fenced-effect and outbound-call stores share one backend?

In `@agboss/postgres`, `PostgresExecutionLeaseRepository`, `PostgresFencedEffectRepository` and `PostgresOutboundCallRepository` declare `static store = { backend: "postgres" }` (agbossjs/agboss#526, #825). A fenced effect or an outbound call checks its lease in its own transaction, so assembly requires its store and the application's lease store to declare the same backend.

- The driver brings the three together. A mixed layout — PostgreSQL leases with in-memory or SQLite fenced effects or outbound calls, or PostgreSQL fencing stores with any other lease store — fails with `[application.store-backend-mismatch]`, naming both stores and both backends.
- A subclass inherits `"postgres"`; one on another database declares `"postgres:<database>"` on all three.
- Rate limits, the child queue, the audit log and the other stores are not constrained.
- To write a store of your own, on another database, see the Wiki's [Your own store](https://github.com/agbossjs/agboss/wiki/Your-own-store).

### How do I run a side effect once, in the same transaction?

A component of an application on `@agboss/postgres` injects the application's `Idempotency` (agbossjs/agboss#1317) — never this package's store class, because the store is the application's, brought by its storage. `runOnce`'s `execute` is handed no transaction: a repository writes through the connection's `requireTransaction()` — the transaction, rolled back with the effect on any uncaught error — and may `await` its statements.

<!-- snippet-context
import { Idempotency } from "@agboss/core";
import { hours } from "@agboss/core/units";
import type { PostgresConnection } from "@agboss/postgres";
declare const idempotency: Idempotency;
declare const connection: PostgresConnection;
declare const orderId: string;
declare const amount: number;
-->

```ts
const outcome = await idempotency.runOnce({
  name: "charge",
  ttl: hours(24),
  execute: async () => {
    await connection
      .requireTransaction()
      .query("INSERT INTO charges (order_id, amount) VALUES ($1, $2)", [orderId, amount]);
    return { receipt: orderId };
  },
});
```

- `requirePostgresTransaction()` gives the same transaction to a repository that holds no connection of its own.
- With a business key the effect is one per tenant, name and key — whatever execution, visit or thread makes it — instead of one per step: `idempotency.runOnce({ name: "charge", key: "order:42", fingerprint: { amount }, ttl, execute })`.
- A second execution's call replays the first one's result (`replayedFrom` names its step); the same key with another fingerprint is `IdempotencyError.KeyConflict`, nothing run.
- Every result and every scope's mark carries the `expires_at` its `ttl` set (a scope's mark keeps the latest of its keys, never before a key that never expires); the recovery sweep's `deleteExpired(now)` removes what is due.

### How do I send a call that leaves the system exactly once?

`Idempotency.sendOnce` (agbossjs/agboss#505, #1317), served by `@agboss/postgres`'s `PostgresOutboundCallRepository`, records an intent in `agboss_outbound_calls` before the request goes out and settles it after. An intent left pending — the pod died or froze mid-call — is recovered by whichever pod runs the step next (`recovery`), never sent again blindly.

<!-- snippet-context
import { Idempotency, OutboundRecovery, Reconciliation } from "@agboss/core";
import { days, seconds } from "@agboss/core/units";
declare const idempotency: Idempotency;
declare const orderId: string;
declare const amount: number;
interface Charge {
  readonly receipt: string;
}
declare const gateway: {
  charge(order: { orderId: string; amount: number }, key: string, signal: AbortSignal): Promise<Charge>;
  find(key: string): Promise<Charge | undefined>;
};
-->

```ts
const { result } = await idempotency.sendOnce({
  name: "charge",
  key: `order:${orderId}`,
  target: "payments",
  request: { orderId, amount },
  timeout: seconds(20),
  ttl: days(30),
  send: (call) => gateway.charge({ orderId, amount }, call.idempotencyKey, call.signal),
  // the gateway's own record: a lookup that never expires is trusted at any age
  recovery: OutboundRecovery.permanentLookup(async (lookup) => {
    const found = await gateway.find(lookup.idempotencyKey);
    return found === undefined ? Reconciliation.notExecuted() : Reconciliation.completed(found);
  }),
});
```

- The driver brings `PostgresOutboundCallRepository` with the `PostgresExecutionLeaseRepository` it reads. `PostgresConnection` need not be listed — the storage provides it (agbossjs/agboss#526); inject it only in a component of yours.
- Under a business key, a pending intent found under another execution's lease asks `leaseStateOf`: a live lease is a call in flight (`OutboundCallError.InFlight`, code `outbound-call.in-flight`).
- An expired lease is closed by that check, in the same transaction — released and marked `superseded`, so its holder can neither renew it nor write under it again, and the next take of its tree names it (`takenOverFrom`). The call is then reconciled (`lease-superseded` in the audit log, with the closed lease).

An attempt's times are the database's (agbossjs/agboss#658):

- `saveIfAbsent` writes the first attempt's `attemptStartedAt` and `firstAttemptStartedAt`, `markPending` each next `attemptStartedAt`, and every `findByKey` answers its record with `readAt` — all the store's time the fence read right after it locked the lease row (`clock_timestamp()`), to the millisecond, never a pod's wall clock.
- So `lookup.attemptStartedAt`, `lookup.keyAge` and a `NotSentTrust.KeyReplay`'s `keyRetention` mean the same on every pod and after a takeover.
- No migration: they live in the record's `jsonb`. An intent written before has none, so its key's age is unknown and a `KeyReplay` refuses its replay.

### How do I read who took a tree over?

`@agboss/postgres` keeps an audit log of who took a tree over and from whom, in `agboss_execution_lease_events`. `app.auditLogOf({ tenantId, rootExecutionId })` reads it on any instance, oldest first.

<!-- snippet-context
import type { createApp } from "@agboss/core";
declare const app: Awaited<ReturnType<typeof createApp>>;
declare const rootExecutionId: string;
-->

```ts
const [takeover] = await app.auditLogOf({ tenantId: "default", rootExecutionId });
// { kind: "takeover", reason: "recovered", holderInstanceId: "<B>",
//   previousHolderInstanceId: "<A>", previousToken: 1, token: 2, … }
```

## Which settings does PostgresDriver take?

`PostgresDriver` takes a `url`, a `schema`, a `poolSize`, a `schemaSetup` and `timeouts`; they are what `PostgresConnection` reads. A script or a test builds a connection from a settings object instead (`new PostgresConnection({ url, poolSize, … })`, `PostgresConnectionSettings`). The defaults are constants exported by `@agboss/postgres`, defined in [`settings.ts`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/src/connection/settings.ts).

| Option                              | Type               | Default                                         | What                                                                         |
| ----------------------------------- | ------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `url`                               | `SecretRef`        | —                                               | the database: `postgres://user:password@host:5432/db`                        |
| `poolSize`                          | `number`           | `DEFAULT_POOL_SIZE` (`10`)                      | the most connections this instance's pool opens                              |
| `timeouts.watchLiveness`            | `Milliseconds`     | `DEFAULT_WATCH_LIVENESS_SECONDS` (`10` s)       | the longest a silently dead `LISTEN` connection goes unnoticed (2 to 3600 s) |
| `timeouts.commandTimeout`           | `Milliseconds`     | `DEFAULT_COMMAND_TIMEOUT` (`10000`)             | how long a store command may run (100 ms to 30 s; 0 is refused)              |
| `timeouts.idleInTransactionTimeout` | `Milliseconds`     | `DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT` (`10000`) | how long a session may idle inside a transaction (100 ms to 30 s)            |
| `schema`                            | `string \| env(…)` | the URL's `search_path`, `DEFAULT_SCHEMA`       | the schema of the stores' tables (one per application)                       |
| `schemaSetup`                       | `SchemaSetup`      | `SchemaSetup.Check`                             | what the start does with the schema (see the migrations below)               |

- An application with no `@DatabaseStorage` of `PostgresDriver` that starts a PostgreSQL store fails the start with `PostgresSettingsError`, naming the storage to declare, before anything connects.
- A value out of range (a pool size under 1, a schema that is no identifier, a timeout outside its bounds) fails the same way, never printing the URL. A schema or timeout message names the option; a pool size under 1 is reported with the settings validator's own text ("Too small: expected number to be >=1").
- `allowLiveLeases` is the migrate command's flag, or a field of a settings object (`new PostgresConnection({ url, schemaSetup, allowLiveLeases: true })`).

### Does a connection ever wait forever?

No: with `@agboss/postgres` no connection waits forever (agbossjs/agboss#989). A statement waits for its connection — a free one of the pool, or a new one up to the server's first answer — at most the URL's `connect_timeout` (libpq's parameter, whole seconds, at most 3600: `postgres://…/db?connect_timeout=5`), else `DEFAULT_CONNECT_TIMEOUT` (10 s); then it rejects with `pg`'s connection timeout.

- `connect_timeout=0` ("wait forever") and a negative value are a `PostgresSettingsError`; `1` is 2 s, as in libpq.
- A peer that takes the socket and never answers — a black-holed network, a proxy that drops the forward — fails the call instead of hanging it.
- The same bound holds for the child queue's `LISTEN` connection and for `migratePostgres`.
- A statement's own run time is bounded by the command timeout.

### How long may a store command run?

A store command of `@agboss/postgres` runs at most `commandTimeout` (agbossjs/agboss#928; default 10 s): each connection of the pool runs under `statement_timeout` = the `commandTimeout`, lock waits included, and the client gives up a second later (`query_timeout`) on a server that does not answer.

- A command past it fails as `StoreError.CallTimeout` (`store.call-timeout`, source `Command`, the driver's error as the cause). Its outcome is unknown: under a lease the holder hands the tree over, elsewhere the caller gets the error.
- After a client-side timeout the socket is destroyed and no `ROLLBACK` queues behind the hung statement.
- Retention deletes (`delete…Before`) run under `LONG_COMMAND_TIMEOUT` (5 min). Migrations run on their own connections with no command timeout.
- A session idle in a transaction is ended by the server after `idleInTransactionTimeout` (default 10 s): a frozen holder's row lock is freed, so `app.cancel` and a takeover are not held by it. A fenced work that idles longer between its statements fails rolled back, a known outcome.

### When is a COMMIT's outcome unknown?

A COMMIT's outcome is unknown unless `@agboss/postgres` can prove it did not take effect (agbossjs/agboss#1017, [`known-failure.ts`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/src/connection/known-failure.ts)). A COMMIT, or a single write outside a transaction, is classified by whitelist; a definite failure is rethrown as it is, and everything else is `StoreError.OutcomeUnknown` (source `Transport`). A statement inside a transaction before its COMMIT, or a read, stays an ordinary error. Only these are definite failures:

- pg never sent it: "Client has encountered a connection error and is not queryable" or "Client was closed and is not queryable" (the two messages, compared whole), for any statement;
- the server answered that it aborted it: an error of **severity `ERROR`**, of **one statement**, whose SQLSTATE class is 09, 21, 22, 23, 25 (except 25P03 and 25P04), 2F, 38, 40 (except 40003), 42, 44 or P0.

Everything else is unknown:

- every other SQLSTATE (08007, 08P01, XX000, 53100, 53200, 57P01, 58030, …), a socket, TLS or stream error, a pg framing error, an error with no code, anything that is not a `pg.DatabaseError`;
- 25P03 (`idle_in_transaction_session_timeout`) and 25P04 (`transaction_timeout`) end the session from a timer, possibly after the commit record is durable, and 40003 (`statement_completion_unknown`) says so itself;
- a `FATAL` or `PANIC`, whatever its class (a pooler's synthetic error is `FATAL`): only `ERROR` is the server's word that the transaction rolled back;
- the one-statement rule: a `CALL`, a `DO` or a string of several statements may `COMMIT` inside itself before it raises, so their server error is unknown, whatever its class.

A connection of unknown outcome is ended at once and never handed out again; every later statement on it, the saver's `ROLLBACK` included, rejects with the same outcome. A command timeout is `StoreError.CallTimeout`, whatever the statement.

### Can a long fenced work cost a tree its lease?

Yes: a fenced `work` in `@agboss/postgres` that blocks the lease renewals for about three ticks — roughly 20 s or more of a busy transaction — costs the tree its lease (agbossjs/agboss#1334). The holder stops at its fence and the tree is recovered after the lease lapses. Safety holds, every fence stands; what is lost is liveness. Why it happens:

- A fenced write holds its tree's root lease row for the whole transaction (`FOR SHARE` for a child's, `FOR UPDATE` on its own row for the root's), and the root's lease renewal takes that row `FOR UPDATE`, so a renewal sent while a fenced `work` is open waits.
- The core bounds a background or checkpoint renewal at 5 s as an ordinary store error, never a hand-over; the holder survives two failed ticks in a row (a tick every 7.5 s of a 30 s lease, 29 s trusted after the last confirmed renewal).
- A leased call that waits on the same row (`fence.renewNow()` before an outbound send, a write of the root's own under its lease) ends at the `commandTimeout` with an unknown outcome and hands the tree over; the `commandTimeout` does not move the 5 s renewal bound.

Keep the work short and do the slow part outside it. A session idle inside the transaction is ended earlier, by `idleInTransactionTimeout`.

### How do two applications share one database?

Give each application its own schema (agbossjs/agboss#891). The driver's `schema` (or `PostgresConnectionSettings.schema`) puts every connection of the pool in that schema (`options: -c search_path="<schema>"`), so two applications of `@agboss/postgres` share one database without seeing each other's rows. Migrate it with `--schema <name>`; it is created when missing.

- The name is a plain lowercase identifier — `a-z`, `0-9`, `_`, at most 63 characters. Anything else is refused with `PostgresSettingsError` before any SQL.
- Unset, the tables go to the first existing schema of the URL's `search_path` (`DEFAULT_SCHEMA`, `public`, by default).

### How does an instance learn that a child was queued?

Each instance of `@agboss/postgres` holds one more connection than its pool (agbossjs/agboss#777): the child queue's `LISTEN agboss_child_queued`, so a child another pod queues wakes this one at once instead of at its next sweep (30 s). It is idle while nothing is queued — the server pushes each `NOTIFY`, nothing is polled — and reconnects on its own (1 s, doubling up to 30 s), waking the claimers once when it is back.

Behind a transaction-mode pooler (PgBouncer `pool_mode = transaction`) a `LISTEN` hears nothing: the children are still claimed, at the sweep. Point the URL at the server or a session-mode pool for the wake-ups.

### What if a connection dies silently?

A connection that dies silently — a half-open TCP connection behind a NAT or a load balancer: no FIN, no RST, the wake-ups just stop (agbossjs/agboss#789) — is noticed by `@agboss/postgres` within `timeouts.watchLiveness` (default 10 s). The connection runs a `SELECT 1` every half of it (5 s) and the answer is due within the other half; TCP keepalive is on as well.

- A connection that does not answer is dropped, `child-queue.watch-connection-lost` is logged at `warn`, and the watch listens again on a new one after its first pause (1 s), waking the claimers once.
- A child queued during the gap waits for neither the sweep nor the next `NOTIFY`: the worst case is the bound, plus 1 s, plus a connection. A new connection that is swallowed too is dropped at the bound and tried again, 2 s later, doubling up to 30 s.
- The cost is one `SELECT 1` per instance per 5 s on an empty queue.
- The bound of a settings object (`watchLivenessSeconds`) is checked as the driver's is: a whole number from 2 to 3600, else `PostgresSettingsError` at construction (agbossjs/agboss#1029).

## How do I migrate the schema of @agboss/postgres?

`@agboss/postgres` creates its schema by versioned SQL files (`migrations/NNNN_<name>.sql`, shipped in the package), never implicitly; the checkpoint tables are among them, the saver is direct SQL. Run them either as a command, after the old version has stopped and before the new version starts, or in code.

```sh
npx agboss-postgres migrate --schema desk   # the database: POSTGRES_URL from the environment
```

```text
applied 0001_baseline_0_1_2 (desk)
applied 0002_0_1_3_steer_fence (desk)
```

- A second run prints `nothing to apply: desk is at migration 2`; a 0.1.2 database applies `0002_0_1_3_steer_fence` alone.
- The index behind `latestByStep` (`agboss_checkpoints_latest_by_step`: a thread's newest checkpoint by step) is created with the table, by the baseline migration.
- Exit codes: `0` done, `1` the run failed (the reason on stderr, any password in it masked), `2` a usage error. A failed run (`agboss-postgres: the migration failed — <reason>`) leaves the schema not fully migrated: fix the cause and run again.
- The command reads `POSTGRES_URL`. `--url <url>` overrides it, but puts the URL — its password included — in the process list and the shell history, so prefer the variable. `DATABASE_URL` (the name before agbossjs/agboss#891) is still read as a fallback when `POSTGRES_URL` is unset.

**Or in code**, from a script of your own:

<!-- snippet-context
declare const url: string;
declare const signal: AbortSignal;
-->

```ts
import { migratePostgres } from "@agboss/postgres";

const report = await migratePostgres({ url, schema: "desk", signal });
// on a fresh schema: { schema: "desk", applied: [{ version: 1, name: "baseline_0_1_2" }, { version: 2, name: "0_1_3_steer_fence" }], version: 2 }
```

### How do I upgrade across a schema change?

Stop every instance of the old version, run `agboss-postgres migrate`, then start the new version. A version of `@agboss/postgres` that ships a migration (`migrate` prints `applied …`, not `nothing to apply`) is not rolled out over the old one: there is no rolling upgrade across a schema change (agbossjs/agboss ADR-0034). The sequence:

1. **Stop every instance of the old version** (scale the Deployment to zero and wait for the pods to end; let their execution leases lapse — a lease lasts at most its TTL after its holder is gone).
2. **Run `agboss-postgres migrate`** (the Job, or `migratePostgres`).
3. **Start the new version.**

An old instance that keeps running after the migration writes rows in the old shape, and the guarantees the new schema adds hold only when no old instance runs. The start check (`SchemaSetup.Check`) refuses a _new start_ of an old version over a migrated database (`PostgresSchemaTooNewError`); it cannot stop an old instance already running.

#### What does migrate check before it changes a live deployment?

When migrations are pending and the schema is already migrated (not the first run), the `agboss-postgres migrate` command of `@agboss/postgres` looks for execution leases live on the **database's clock** — not released, finished or superseded, expiring after `clock_timestamp()`. If one exists it applies nothing and fails with `PostgresLiveLeasesError` (`code: "postgres.live-leases"`, exit code 1): the live-lease count and up to five holder instance ids are in the message and on the error (`count`, `holders`). Stop the old instances and run again, or override it on purpose:

```sh
npx agboss-postgres migrate --allow-live-leases     # in code: migratePostgres({ url, allowLiveLeases: true })
```

- A run with nothing to apply (`applied` equals the package's newest) is a no-op that exits `0` even with live leases, so a re-run over a healthy deployment is safe.
- An **idle** old instance holds no lease — a pod between executions is invisible to the check — so a clean check is not proof that every old pod is gone: stop them first, do not rely on the check.
- A start with `SchemaSetup.MigrateOnStart` is held to the same rule: with migrations pending on an already-migrated schema it waits for live leases to lapse: twice the longest time any live lease has left, so a longer lease duration than the default 30 s is waited for too, but at least a minute and at most ten, polled each second on the database's clock. If one is still live it fails to start with `PostgresLiveLeasesError`: stop the old pods first. Nothing pending, no look: a normal restart is unaffected.
- `allowLiveLeases: true` in the connection's settings (`new PostgresConnection({ url, schemaSetup, allowLiveLeases: true })`), or `agboss migrate db --allow-live-leases`, migrates over live leases, for an operator who accepts the risk.

#### How do I run the migration in Kubernetes?

Scale the application to zero, run the migration Job, then deploy the new version of `@agboss/postgres` — as steps of the pipeline or of a Helm release's upgrade script:

```sh
kubectl scale deployment/desk --replicas=0
kubectl wait --for=delete pod -l app=desk --timeout=300s
kubectl apply -f desk-migrate-job.yaml
kubectl wait --for=condition=complete job/desk-migrate --timeout=600s
kubectl apply -f desk.yaml                   # the new version
```

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: desk-migrate
spec:
  backoffLimit: 2
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: registry.example.com/desk:1.4.0 # the application's own image: same package version
          command: ["npx", "agboss-postgres", "migrate"]
          env:
            - name: POSTGRES_URL
              valueFrom:
                secretKeyRef: { name: desk-postgres, key: url }
```

A Helm `pre-upgrade` hook or an Argo CD `PreSync` Job runs while the old pods still serve, and a `RollingUpdate` then runs old and new pods together: use it **only for an upgrade that changes no schema** (`migrate` prints `nothing to apply`), never for one that ships a migration. Its guard fails the hook on a live lease, which is the point; do not add `--allow-live-leases` to it.

### What does the application's start do with the schema?

At `onInit`, `PostgresConnection` of `@agboss/postgres` compares the database with the package, and the driver's `schemaSetup` (the core's `SchemaSetup`, shared with `@agboss/mongodb`; agbossjs/agboss#891) decides what happens. The default, `SchemaSetup.Check`, never changes the schema; `SchemaSetup.MigrateOnStart` migrates it.

| The database is…   | `SchemaSetup.MigrateOnStart`                                            | `SchemaSetup.Check` (the default)                               |
| ------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------- |
| at this version    | starts                                                                  | starts                                                          |
| missing or older   | migrates it, then starts (an older schema: after the live leases lapse) | `PostgresSchemaMissingError`, naming the command and the option |
| newer (a rollback) | `PostgresSchemaTooNewError`                                             | `PostgresSchemaTooNewError`: migrations are never rolled back   |

A start that fails here ends the pool before it rejects: no connection is left open. `MigrateOnStart` suits a single instance or a development database; with several pods, prefer the Job, so a pod never waits on another's migration at start and needs no right to change the schema (both are safe: they serialize on the lock).

- Each migration runs in its own transaction under an advisory lock (per schema), so concurrent runs serialize; a second run applies nothing (`applied: []`) and leaves the schema unchanged.
- `agboss_schema_migrations (version, name, checksum, applied_at)` records what ran; an applied migration whose file changed fails the run (`PostgresMigrationChangedError`).
- A database that holds another baseline than this package's `0001_baseline_0_1_2` (a 0.1.1 database) fails the start with `PostgresSchemaIncompatibleError`: there is no migration from the 0.1.1 schema.

### Which migrations does @agboss/postgres 0.1.3 ship?

`@agboss/postgres` 0.1.3 ships two migration files in [`migrations/`](https://github.com/agbossjs/postgres/tree/postgres-v0.1.3/migrations): the 0.1.2 baseline and one additive file for 0.1.3. Each store train that changes a table adds the next numbered file when the train is cut.

| Migration                | What it makes                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0001_baseline_0_1_2`    | the whole schema of the stores: the leases and tree fences, records, trees, pauses and notices, queue, fenced effects, outbound calls, audit log, cost ledger, history, rate limits, mesh requests, A2A tasks and direct messages, builds, erasure state, actors' rewrites and the checkpoint tables; no 0.1.1 database is migrated.                                                                                                                                        |
| `0002_0_1_3_steer_fence` | the 0.1.3 train (agbossjs/postgres#154): `pending_steer jsonb` on `agboss_tree_fences` (an operator's pending directive, agbossjs/agboss#1529; cleared by phase 2 of an erasure) and `agboss_pauses_by_pause_id` (a pause found by its id across tenants, agbossjs/agboss#1520). Both are additive, but there is no rolling upgrade: stop every 0.1.2 instance before migrating (see [How do I upgrade across a schema change?](#how-do-i-upgrade-across-a-schema-change)). |

No migration file names the `vector` extension or a vector type: the store schema never needs pgvector (checked by [`no-pgvector-stores.test.ts`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/tests/migrations/no-pgvector-stores.test.ts)).

## How do I add a hybrid knowledge base with @agboss/postgres/rag?

`@agboss/postgres/rag` is an opt-in entry of `@agboss/postgres` 0.1.3 (agbossjs/postgres#153): `PostgresHybridRagSource` keeps a `@Rag`'s passages in one chunk table of your PostgreSQL database and answers by words (`tsvector`, `ts_rank_cd`), by meaning (pgvector HNSW, cosine) or both, fused in one query by reciprocal rank fusion or a weighted sum, as the core's `fuseRetrievals` does. The stores never import it.

```ts
import { Rag, RagScope } from "@agboss/core/rag";
import { PostgresConnection } from "@agboss/postgres";
import { PostgresHybridRagSource } from "@agboss/postgres/rag";

@Rag({
  name: "docs",
  description: "The product's documentation",
  scope: RagScope.Tenant,
  topK: 5,
  retrieval: {
    mode: "hybrid",
    dense: { embeddingModel: "text-embedding-3-small", dimensions: 1536 },
  },
  deps: [PostgresConnection],
})
export class Docs extends PostgresHybridRagSource {
  constructor(connection: PostgresConnection) {
    super(connection, { dimensions: 1536, directory: "docs" });
  }
}
```

### Does the knowledge base need pgvector?

Yes, `@agboss/postgres/rag` needs the pgvector `vector` extension; the stores of `@agboss/postgres` do not. The stores run on stock PostgreSQL 16, and no store migration mentions the extension. Only the opt-in RAG schema (`migratePostgresRag`, `agboss-postgres migrate --rag`, or the source's start under `SchemaSetup.MigrateOnStart`) runs `CREATE EXTENSION IF NOT EXISTS vector`.

- **A server that ships pgvector:** the `pgvector/pgvector:pg16` image, or a managed PostgreSQL with the `vector` extension. On a server whose available extensions lack `vector` the schema step fails with `PostgresVectorExtensionMissingError` (`postgres.vector-extension-missing`).
- **Rights:** the role that runs the schema step must be allowed to create the extension (or an administrator creates it beforehand); the failure is then the server's own error.
- **Under `SchemaSetup.Check`** (the default) the source's start only checks: a missing extension or table is `PostgresRagSchemaError`, naming the command to run.
- **Dimensions:** up to 2000 the HNSW index is on the `vector` column, up to 4000 on its `halfvec` cast (3072-dimension models index too), so 2001 to 4000 needs a pgvector that provides the `halfvec` type; more than 4000 is `PostgresInvalidDimensionsError`.
- **Tests:** the RAG tests run on a pgvector server named by `AGBOSS_POSTGRES_VECTOR_TEST_URL`; the store tests stay on stock `postgres:16`.

### How do I create the knowledge base's schema?

To create the schema of `@agboss/postgres/rag`, run `npx agboss-postgres migrate --rag --dimensions 1536` (add `[--table <name>]` and `[--text-search-config <name>]` if needed), for example as a Kubernetes init Job. It creates the `vector` extension when the server has it, then the chunk table and its full-text, tenant and HNSW indexes, idempotently, under an advisory lock. The same is `migratePostgresRag({ url, dimensions })` in code.

- The table is `agboss_rag_chunks` unless `--table` (or `tableName`) says otherwise; a table or configuration name is a lowercase identifier of at most 48 characters.
- The table is made for one vector length and one text search configuration. A table made for another shape is `PostgresRagSchemaError`: a vector length is never changed in place, migrate a new table.
- The table's `textSearchConfig` (default `simple`, safe for every language) is the only lexical language it answers.

### How does the knowledge base keep each tenant's passages apart?

Every statement of `@agboss/postgres/rag`'s `PostgresHybridRagSource`, each arm of a hybrid one, is keyed on (corpus, tenant, scope id), compared byte-wise (`COLLATE "C"`), so a scope never sees another's passages; the shared corpus is its own key (empty tenant and scope). Several `@Rag`s share one table under their own corpus name (default: the class's name).

- Passage ids are `${source}#${chunkIndex}`, so a `RetrievalExpectation`'s `requiredDocIds` name the same chunks as on `SqliteFtsRagSource`.
- A scope names its tenant and its id (both non-empty), or neither (the shared corpus); one part alone is a `TypeError`.
- `static capabilities` declares what it serves: full-text, cosine vectors up to 4000 dimensions, `rrf` and `weighted` fusion natively, and a metadata filter.

### How do I index documents into the knowledge base?

Indexing a `PostgresHybridRagSource` of `@agboss/postgres/rag` (`agboss rag index`) reads the scope's Markdown from `directory` (one folder, or a function of the scope's whole key; override `documentsOf` to read elsewhere), cuts it into chunks of at most 800 characters (`maxChunkLength`) and embeds only the chunks whose text changed (SHA-256) through the pipeline's `embedDocuments`. An unchanged re-index makes no embedding call and reports `$0`. A build is one transaction.

### How do I erase a scope from the knowledge base?

`deleteScope` of `@agboss/postgres/rag`'s `PostgresHybridRagSource` deletes one scope's passages, or every scope of a tenant, vectors included, by an index range. The shared corpus is never erased. `static dataMap` declares the table for the core's `eraseData`.

### How do I tune the fusion of words and meaning?

Fusion in `@agboss/postgres/rag` is set on the `@Rag`: `retrieval: { mode: "hybrid", fusion: { strategy: "rrf", k, weights } }` or `{ strategy: "weighted", weights, normalization }`; `candidatesPerArm` is each arm's depth. Both strategies are computed natively, in one CTE, as the core's `fuseRetrievals` does (see [`rag-query.ts`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/src/rag/rag-query.ts)).

## How do pauses work on PostgreSQL?

A pause in `@agboss/postgres` (agbossjs/agboss#1307) is one row of `agboss_pauses`: the record as `jsonb`, and the columns its queries filter on (`status`, `resolved_at`, `expires_at`, `remind_at`, the generated `target`). Every change of a pending pause is a compare-and-set over the row (`UPDATE … WHERE status = …`), in the transaction of the notices it writes.

- **The limits a pause carries.** The record holds `firstAskedAt`, `maxExpiresAt` (absent: no cap on the total wait) and `escalationLimits` (`maxExtensions`, `maxReassignments`; `{}`: none), written by the core when the pause is opened and only ever narrowed by a move to another target. A store never reads a limit from the change or from the application's configuration: the counts and the cap are the record's, judged in the transaction that reads it under its row lock and writes the change.
- **Refused deadlines.** A deadline a change sets past the cap, or none at all under a cap, is refused with the write. A reassignment's replacement is the core's `replacementPause` over that read, so the narrowing is of the record the write is made over.
- **Stored shape.** Absent optional fields are absent in the JSON, never `null`. Instants are the text `toISOString()` writes (milliseconds, `Z`), kept verbatim in the `jsonb` and read back strictly: a row without `firstAskedAt` or `escalationLimits` is `StoreError.UnreadableRecord`, never read as "no limit".
- **Changes are made over the pause as it was read** (`seen`: the trail's length, the assignees, the deadline, `isSent`, compared by the core's `isSeenAs`). `reassign…` and `changeTimeout…` take it, and a change without one applies to nothing; `decide…` takes it (required) and applies only while the deadline is absent or after `at`; `resolve…` takes it when the answer was permitted over a pause. The pause is row-locked and read first, so of an answer and an in-place reassignment, or of two racing changes, exactly one wins.
- **A deadline can move both ways, be set or be taken away** (`changeTimeoutByTenantIdAndPauseId`): the `expires_at` and `remind_at` columns take NULL and the partial scan indexes skip such a row. The chain's entry carries the actor and the reason; its notice (`timeout-changed`) carries `expiresAt` and `previousExpiresAt` each only when there was one, the `actor` and the masked `changeReason`, kept in the mailbox JSON so a late delivery names its own change.
- **A pause changed in place during its first send** gets its `reassigned` notice (channel and listeners) from the `markSent` that follows; its `opened` carries the deadline the channel was asked with.
- **A polled answer names who gave it** (0.1.3): `resolveOnPollByTenantIdAndPauseId(…, actor?)` keeps the actor in the row's `actor_ids`, and `PauseFilter.pauseId` finds a pause by its id across tenants on `agboss_pauses_by_pause_id`.
- **A mailbox row that does not read** (a notice kind no code writes any more, damage) is set aside as dead with the problem `unreadable mailbox` when it is claimed; the claim of the others goes on.

### How does @agboss/postgres list pauses?

`app.listPauses` on `@agboss/postgres` calls `findPageByTenantId` and `findPageOfAllTenants` (the same filter and cursor, no tenant clause). They filter `statuses`, `target`, `expiresBefore`, `channel`, `assignee` (any member of a pool), `externalRef` and the pause's own id on the record's JSON, each on an index (`agboss_pauses_by_status`, `…_by_channel`, a GIN on the record's `assignees`, `…_by_external_ref`, `agboss_pauses_by_pause_id`).

### Which times and time zones do the pause stores use?

The pause stores of `@agboss/postgres` hold `Date`s (P6b, agbossjs/agboss#1307) and never rest correctness on the session's time zone: no statement compares or keys by a cast of a `timestamptz` to text. A change is the core's pure transition (`resolveChange`, `decideChange`, `cancelChange`, `expireChange`, `closeUntakenChange`, `remindChange`, `markSentChange`, `timeoutChange`, `reassignChange`, `onceNotices`) planned over the pause read under its row lock, then written with `UPDATE … WHERE status = <as read>` and its notices in that transaction; nothing of the rules is restated here.

- `expires_at`, `remind_at`, `resolved_at` and the mailbox columns are `timestamptz` bound as `Date`s.
- Every time kept as text (the record's JSON, the notices' jsonb, the answer log's `asked_at`, the unsent-replacement scan's `record->>'askedAt'`) is the `toISOString()` text, read back in that one spelling only; anything else is `StoreError.UnreadableRecord`, and a mailbox like that is set aside at the claim. An Invalid Date is refused before the first write.
- Every connection is sent `SET TIME ZONE 'UTC'` and, when a schema is configured, `SET search_path TO "<schema>"` — on the pool (awaited by pg-pool before it lends the connection; a failing statement ends it), the migrating pool and the step-index client — so a URL carrying its own `options` can override neither the zone nor the schema. The startup `options` is sent only for a schema.
- Behind a pooler in transaction mode (PgBouncer, RDS Proxy) a session `SET` does not stick to the server connection (RDS Proxy pins the session): use session pooling, or set the zone and `search_path` on the role or the database.
- What a call returns is read from the database as written, never the caller's `Date`.

## How does @agboss/postgres store text with a NUL character?

`@agboss/postgres` escapes U+0000 on the way in and back on the way out, because PostgreSQL keeps no NUL character: `text` refuses it and `jsonb` refuses the escape `\u0000`. A model's or a tool's answer may hold one, and a store gives back what the framework hands it (agbossjs/agboss#521, the NUL case of each contract suite).

- Every framework string kept in `jsonb` (records' route and steps, tree values, pauses, audit events, history, mesh answers) or as free text (a record's task, answer and stop reason, a summary, an outbound call's record and the idempotency key and attempt owner it is matched by) is escaped: U+0000 → U+E000 `0`, U+E000 → U+E000 U+E000 ([`nul-escape.ts`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/src/stores/nul-escape.ts)).
- Nothing else changes, so `jsonb`'s operators keep working.
- Columns that keep JSON as `text` (a paused run, the pause log, the child queue, fenced-effect results) hold `\u0000` as an escape already. Checkpoints are `bytea`.

## What does erasure leave on the PostgreSQL server?

`app.eraseData` and `agboss erase` delete or rewrite the rows of every `@agboss/postgres` store in the database's own transactions (agbossjs/agboss#1471). A report of `completed` says the rows are gone and no query can read them; it does not say the server has overwritten the bytes. The core asks a store to scrub its file only when the store has a `scrubStorage()` (SQLite uses it to truncate its write-ahead log). The PostgreSQL stores have none, on purpose: the write-ahead log, the table files and the TOAST tables belong to the server, and no client connection can truncate them. The policy the operator owns:

- **Dead row versions.** A `DELETE` or an `UPDATE` leaves the old version in the table until vacuum removes it, and the freed space keeps its bytes until it is reused. Keep autovacuum on (the default) and do not exclude the `agboss_*` tables from it. After an erasure that must leave no readable bytes in the files, run `VACUUM (ANALYZE)` on the tables, or `VACUUM FULL` for a table you accept to lock while it is rewritten. Include the TOAST tables: they follow their table.
- **Write-ahead log, replicas and backups.** The log is recycled by the server's own checkpoints; archived segments, physical replicas, base backups and logical dumps hold what was there when they were taken. An erasure does not reach them. Rotate backups on the retention your data protection promise states, and say that retention in the same promise.
- **Not erased by `eraseData` at all.** Anything outside the `agboss_*` tables (your own tables, a log shipper, a trace backend) is not in the data map.

## What SQL does each store operation run?

All operations of `@agboss/postgres` run at `READ COMMITTED`. Losing the connection rejects the operation, and the core's rules then apply: a failed renewal past `confirmedUntil` aborts the execution's signal and hands the tree over, so a pod never moves a tree whose lease it could not renew. The table lists each operation's statement shape.

| Store         | Operation            | How                                                                                                                                                |
| ------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lease         | `acquire`            | `INSERT … ON CONFLICT DO UPDATE … WHERE NOT finished AND (released OR expires_at <= $now)` → token + 1, `takenOverFrom` if expired                 |
| Lease         | `retire`             | `UPDATE … SET released, finished WHERE holder AND token`: refused by every later `acquire`; a later `release` keeps it finished                    |
| Lease         | `renew` / `release`  | `UPDATE … WHERE holder AND token` (a renewal also `expires_at > $now`, #534); 0 rows: lost                                                         |
| Lease         | `yield` / `reclaim`  | `UPDATE … WHERE holder AND token AND expires_at > $now`: `yielded = true` (the time left) / token + 1; 0 rows: lost                                |
| Record        | `completeIfStatus`   | `UPDATE … WHERE status = $expected`                                                                                                                |
| Tree          | `saveIfAbsent`       | `INSERT … ON CONFLICT DO NOTHING RETURNING`                                                                                                        |
| Child queue   | claim                | `WITH … AS MATERIALIZED (SELECT … FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE … FROM` — chosen once (agbossjs/agboss#720)                               |
| Child queue   | `saveIfAbsent`       | `WITH saved AS (INSERT … ON CONFLICT DO UPDATE … RETURNING) SELECT pg_notify('agboss_child_queued', current_schema()) FROM saved`                  |
| Child queue   | `watchQueued`        | `LISTEN agboss_child_queued` on a connection of its own (agbossjs/agboss#777): its schema's notifications wake the claimers                        |
| Paused        | `Pending → …`        | `UPDATE … WHERE status = 'pending' [AND deadline] RETURNING`, over the row locked and compared with `seen` (none → `NotPausedError` from the core) |
| Fenced effect | `runOnce`            | one transaction: lease row `FOR UPDATE`, mark upsert, key lookup, `await work(client)`, insert                                                     |
| Fenced effect | business key         | the same, the key's identity serialized by `pg_advisory_xact_lock` first (no lease row covers two trees)                                           |
| Outbound call | `saveIfAbsent`       | one transaction: lease row `FOR UPDATE`, mark upsert, `INSERT … ON CONFLICT DO NOTHING` (unique by step / key)                                     |
| Outbound call | `mark*`              | the same checks, then one `UPDATE … WHERE status AND attempt AND attempt_owner` as read: a compare-and-set                                         |
| Outbound call | `leaseStateOf`       | one transaction: lease row `FOR UPDATE`; held → Live, expired at the token → closed (`superseded`), else Ended                                     |
| Audit log     | `save`               | append-only `INSERT`; read `ORDER BY occurred_at, id` (one moment: the order saved)                                                                |
| Cost ledger   | `saveAll`            | one `INSERT … ON CONFLICT DO UPDATE SET spent_usd = spent_usd + $cost` of every counter, in key order                                              |
| Cost ledger   | `findSpentByCounter` | `SELECT` of the counter's row; no other locking (the core accepts a small overrun on a race, nothing reserved)                                     |
| History       | `save`               | upsert of the root's row (`jsonb` record); reads by keyset on tenant, workflow, route signature, status, feedback, anomaly and period              |
| Rate limit    | `acquire`            | one transaction: the key's row `FOR UPDATE`, then sweep expired + `INSERT … WHERE count(valid) < max`                                              |
| Rate limit    | `renew` / `release`  | `UPDATE … WHERE slot_id AND expires_at > $now` (0 rows: expired) / `DELETE`                                                                        |
| Rate limit    | `addToWindow`        | the key's row `FOR UPDATE`, old buckets forgotten, sum, add to this millisecond's bucket if within the limit                                       |
| Rate limit    | `pauseUntil`         | upsert keeping `GREATEST(paused_until, $until)`: a 429 pause or an open breaker, seen by every pod                                                 |
| Mesh request  | `saveIfAbsent`       | `INSERT … ON CONFLICT DO NOTHING` by (tenant, peer, idempotency key); `deleteByCreatedAtBefore` for the sweep                                      |
| Checkpoints   | `put` / `putWrites`  | direct SQL on `agboss_checkpoints` and `agboss_checkpoint_writes`, one transaction reading the tree's `erased_at` `FOR SHARE` first                |

## How is @agboss/postgres tested?

`@agboss/postgres` is tested against a real PostgreSQL and real `node` processes: the tests need a server and fail, never skip, without `AGBOSS_POSTGRES_TEST_URL`. The global setup pins a host name (`localhost`) to the address the server answers on (agbossjs/agboss#989): Docker publishes a port on `127.0.0.1` only, and a client's attempt on `::1` with nothing listening there could be given that port as its own source and connect to itself.

```sh
docker run -d --name agboss-postgres -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:16
export AGBOSS_POSTGRES_TEST_URL=postgres://postgres:pw@localhost:5432/postgres
npm ci
npm run pack:framework   # @agboss/core and @agboss/cli from the SHA in .agboss-version.json
npm run install:packed   # installs those tarballs (package.json unchanged)
npm test                 # every test, the process tests included (~2 min: some wait out a lease)
npm run check            # format, suppressions, flow types, lint, types, tests + coverage, API report
npm run test:faults      # the fault suite (below): ~20 min on the real clock; AGBOSS_FAULT_SHARD=1/3 for a third
```

- Each test file works in a schema of its own (`t_<random>`), dropped after it.
- The RAG tests (`tests/rag/`) also need a pgvector server: `docker run -d -e POSTGRES_PASSWORD=pw -p 5433:5432 pgvector/pgvector:pg16` and `AGBOSS_POSTGRES_VECTOR_TEST_URL=postgres://postgres:pw@localhost:5433/postgres`.
- The pause contract holds `Date`s, so `npm run test:tz` also runs the contract suite under `TZ=Asia/Jerusalem`, under `TZ=America/New_York`, and with the server's session zone left alone (`test:tz:session`: `AGBOSS_TEST_KEEP_SESSION_TZ=1`, read by the test harness only, takes the package's `SET TIME ZONE` off the pool; first `ALTER DATABASE <db> SET timezone = '+02'` on the test database). It runs against the database, not in `npm test`.
- `npm run check:types` runs the pinned CLI's `agboss check` on the fixtures' application, which writes `.agboss/types.d.ts` (never committed) — the flow types `tsconfig.processes.json` compiles the fixtures against.
- A release pins the published core instead (`.agboss-version.json` `source: "registry"`: `npm run pack:framework` downloads the registry's tarballs), and `npm run install:published` installs a published one from the registry. See [CONTRIBUTING.md](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/CONTRIBUTING.md) → Releasing.

### What do the contract and process tests prove?

The contract and process tests of `@agboss/postgres` prove its guarantees across instances with two real `node` processes on one database, each with its own pool, driven by JSON lines on stdin and stdout; the processes share nothing but the database.

- **Contract suites** ([`store-conformance.test.ts`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/tests/contracts/store-conformance.test.ts)) — one `storeConformance` of `@agboss/core/testing/contracts` (agbossjs/agboss#526) runs every store's published suite against the real database, two instances with two pools, and the store set's cases (the three fencing stores declare one backend). Nothing is left out.
- **Backends at assembly** (`tests/processes/store-backends.test.ts`) — mixed layouts fail with `[application.store-backend-mismatch]`; the all-PostgreSQL layout assembles, and the layout on `PostgresDriver` starts.
- **Two real processes** (`tests/processes/`) — the application of `tests/fixtures/` runs on the test's schema in each instance; a step that must stay busy waits at a gate in its own process's memory, opened by the test:
  - `takeover.test.ts` (AC1): A is killed with SIGKILL mid-step; B, started afterwards, takes the tree over and finishes it — the finished step is not run again — and `app.auditLogOf` on B shows the takeover with A as the previous holder. It uses the real `Clock` and the core's lease, 30 s and not a setting, so it waits for B's second recovery sweep: about 30 s.
  - `child-queue.test.ts` (AC2): five `AnyWorker` children, one step slot per instance: A and B each hold one at the same time, and every child runs once (a few seconds).
  - `finished-child.test.ts` (agbossjs/agboss#520 AC1): A's worker asks for the lease of a child B runs; the ask is held in A's lease store by the core's published store hold points (`withHoldPoints(PostgresExecutionLeaseRepository)`, `@agboss/core/testing/faults`), A is frozen (SIGSTOP), B answers the child and finishes its lease, A is thawed (SIGCONT) and its ask goes on: A gets no lease, the child's row stays B's, finished, and the audit log has no takeover of it.
  - `pause-resume.test.ts` (AC3): a pause made on A is answered on B; the tool runs on B, once (a few seconds).
  - `shared-budget.test.ts` (#483 AC1): a $5 call on A and one on B spend the tenant's $10 day; the next execution, on either process, is refused with `LimitError.Budget` before any call.
  - `shared-rate-limit.test.ts` (#483 AC2): four executions on A and B against a provider with `maxConcurrentCalls: 1`; the provider's calls, timed on the `Clock`, never overlap.
  - `history-export.test.ts` (#483 AC3): `agboss executions export --all-tenants`, run with B's environment, lists the executions run on A and on B.
  - `a2a-dedupe.test.ts` (agbossjs/agboss#824 AC1): one A2A message with one `messageId` sent to both processes at once starts exactly one execution; both answers name one task.
  - `outbound-charge.test.ts` (AC1 + #505, #508): the payment gateway is two tables beside the stores. A is frozen (SIGSTOP) mid-charge — charged, the answer not stored; B takes the tree over and reconciles instead of charging. Then the same order's business key in a second tree: B closes A's expired lease (`lease-superseded`), reconciles, and its sweep finishes A's tree from the stored charge, the takeover naming A. Thawed, A's late answer is fenced each time: one request ever reaches the gateway. About 30 s and 50 s (the lease and the sweep, 30 s each).

### What does the fault suite prove?

The fault suite of `@agboss/postgres` (`tests/faults/`, `npm run test:faults`, CI's `faults` job) is the core's `faultSuite` (agbossjs/agboss#484) on PostgreSQL: its fixture application in real `node` pods on one database, each pod through a TCP proxy of its own. Its scenarios kill (SIGKILL), stop (SIGTERM), freeze (SIGSTOP / SIGCONT) and cut pods off the database. After each it checks that every tree had one owner at a time, every child and every charge happened once, no hand-over undid anything and every tree finished.

- `tests/faults/postgres.fault-stores.ts` is the store set every pod lists.
- Every run is on the real clock (agbossjs/agboss#607): PostgreSQL decides a lease's expiry by `clock_timestamp()`, so a faster pod clock would test another lease than the core's (`tests/faults/postgres-target.ts` says why). CI splits the scenarios over three parallel jobs instead (`AGBOSS_FAULT_SHARD=k/3`, which the suite reads: `shard: "env"`).
- After the scenarios the suite runs the core's sabotages (agbossjs/agboss#831): the fixture's payment integration broken on purpose, each case passing only when it charges twice on PostgreSQL.
- What it proves is described in the Wiki's [Guarantees across processes](https://github.com/agbossjs/agboss/wiki/Guarantees-across-processes).

### Which other tests guard the schema and the races?

`@agboss/postgres` also tests its migrations and its lock races against the real database, beyond the contract suites and the two-process tests above. The migration tests check that a second run changes nothing and that a 0.1.2 database upgrades with one file; the race tests run several connections against one row:

- **Migrations** (`tests/migrations/`): a second run changes nothing (a schema dump compared), concurrent runs serialize, a changed file fails, too new / too old fail at start; `upgrade-0-1-3.test.ts` upgrades a 0.1.2 database, which applies `0002_0_1_3_steer_fence` alone, and `no-pgvector-stores.test.ts` shows the stores' migrations never need pgvector.
- **Races** (`tests/stores/outbound-call.test.ts`, `fenced-effect.test.ts`, `execution-lease-finish.test.ts`) — beyond the contract's two instances: six connections racing on one business key, one intent and one expired lease, and a lease's finish and release against four acquires, fifteen rounds each — and a check-then-write port beside them that the same race catches. `execution-lease-finish-order.test.ts` runs the finish, the release and an acquire in each order, queued behind a row lock the test holds.

## Which licence covers @agboss/postgres?

`@agboss/postgres` is licensed under the Apache License 2.0, as the AGBoss core. The full terms are in [`LICENSE`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/LICENSE) and the attribution notices in [`NOTICE`](https://github.com/agbossjs/postgres/blob/postgres-v0.1.3/NOTICE), both shipped in the npm package.
