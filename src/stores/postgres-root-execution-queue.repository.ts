import {
  ApplicationContext,
  Clock,
  ExecutionRecordStatus,
  Injectable,
  Logger,
  LogLevel,
  RootExecutionQueueRepository,
  type ChildExecutionQueueWatch,
  type DataMap,
  type EnqueueRootOutcome,
  type QueuedRootExecution,
  type RootClaimEligibility,
  type RootExecutionQueueCounts,
  type RunningRootPage,
} from "@agboss/core";
import type { CodecBlocked, RootClaimCodecs } from "@agboss/core/stores";
import { listenerOf, PostgresConnection } from "../connection/postgres-connection.js";
import { changesOf, firstRowOf } from "../connection/query.js";
import { inLongTransaction } from "../connection/transaction.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "./data-maps/service-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";
import { finishedRootQueue } from "./erasure/erase-late.js";
import { holdingOn } from "./erasure/holds-data.js";
import {
  claimOf,
  eligibleOf,
  rootOf,
  ROOT_QUEUED_CHANNEL,
  skippedOf,
} from "./root-queue/root-queue-rows.js";
import { codecBlockedOf, countsOf, runningPageOf } from "./root-queue/root-queue-reads.js";
import { savedRoot } from "./root-queue/root-queue-save.js";
import { withdrawnOfThread, withdrawnRoot } from "./root-queue/root-queue-withdraw.js";

/**
 * `RootExecutionQueueRepository` on PostgreSQL (agbossjs/agboss#1614, ADR-0045): one row per accepted root in
 * `agboss_root_execution_queue`. A claim is one `WITH first AS MATERIALIZED (SELECT … FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE`,
 * so of two instances exactly one claims a root and neither waits on the other's; a business key is unique per tenant (a partial
 * unique index) and decided in the one transaction that saves the row, under an advisory lock on the key; a completion is one
 * `UPDATE` matching the claim. Times are the framework clock's. `watchQueued` is a `LISTEN` on the channel every statement that
 * queues a root notifies, with the schema as its payload (one connection of its own per instance, beside the pool; behind a
 * transaction-mode pooler the roots are claimed at the sweep). The store lives in `@DatabaseStorage`: an acknowledged root with no
 * checkpoint survives a restart of a cache. Listed in `@Application({ providers })`.
 */
@Injectable({ deps: [PostgresConnection, Clock, ApplicationContext, Logger], effect: "writes-db" })
export class PostgresRootExecutionQueueRepository extends RootExecutionQueueRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = ROOT_EXECUTION_QUEUE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037): a keyed row is tombstoned, any other deleted. */
  readonly eraseData = erasingOn(() => this.connection.pool, ROOT_EXECUTION_QUEUE_DATA_MAP);

  /** Whether the store still holds data of the tree (agbossjs/agboss#1689): a row of the map's collection the tree's keys reach. */
  readonly holdsDataOf = holdingOn(() => this.connection.pool, ROOT_EXECUTION_QUEUE_DATA_MAP);

  constructor(
    private readonly connection: PostgresConnection,
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
    private readonly logger: Logger,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome> {
    return savedRoot(this.connection.pool, root, this.clock.now());
  }

  async findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined> {
    const row = await firstRowOf(
      this.connection.pool,
      "SELECT * FROM agboss_root_execution_queue WHERE tenant_id = $1 AND execution_id = $2",
      [tenantId, executionId],
    );
    return row === undefined ? undefined : rootOf(row);
  }

  async claimNextQueued(
    eligibility?: RootClaimEligibility,
    codecs?: RootClaimCodecs,
  ): Promise<QueuedRootExecution | undefined> {
    const eligible = eligibleOf(eligibility, 3);
    const skipped =
      codecs === undefined ? undefined : skippedOf(codecs, 3 + eligible.parameters.length);
    const row = await firstRowOf(
      this.connection.pool,
      claimOf(`${eligible.sql}${skipped === undefined ? "" : ` AND NOT ${skipped.sql}`}`),
      [
        this.applicationContext.instanceId,
        this.clock.now(),
        ...eligible.parameters,
        ...(skipped?.parameters ?? []),
      ],
    );
    return row === undefined ? undefined : rootOf(row);
  }

  override codecBlocked(codecs: RootClaimCodecs, limit: number): Promise<CodecBlocked> {
    return codecBlockedOf(this.connection.pool, codecs, limit);
  }

  /** Queues a claimed root again, and wakes the workers: delivered at commit, in the same statement. */
  async requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    const requeued = await changesOf(
      this.connection.pool,
      `WITH requeued AS (UPDATE agboss_root_execution_queue SET status = 'queued', instance_id = NULL, claimed_at = NULL
         WHERE tenant_id = $1 AND execution_id = $2 AND status = 'running' AND claimed_at = $3 RETURNING 1)
       SELECT pg_notify('${ROOT_QUEUED_CHANNEL}', current_schema()) FROM requeued`,
      [tenantId, executionId, claimedAt],
    );
    return requeued === 1;
  }

  completeIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return this.#ended(
      "status = 'running' AND claimed_at = $5",
      [tenantId, executionId, status],
      claimedAt,
    );
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return this.#ended(
      "status = 'running' AND instance_id = $5",
      [tenantId, executionId, status],
      this.applicationContext.instanceId,
    );
  }

  /** `true` when the root `[tenant, id, status]` named, matching `guard` (its `$5`), was ended now: exactly one row. */
  async #ended(
    guard: string,
    [tenantId, executionId, status]: readonly [string, string, ExecutionRecordStatus],
    claim: Date | string,
  ): Promise<boolean> {
    const changes = await changesOf(
      this.connection.pool,
      `UPDATE agboss_root_execution_queue SET status = $3, ended_at = $4
       WHERE tenant_id = $1 AND execution_id = $2 AND ${guard}`,
      [tenantId, executionId, status, this.clock.now(), claim],
    );
    return changes === 1;
  }

  withdrawQueuedByThread(
    tenantId: string,
    threadId: string,
  ): Promise<readonly QueuedRootExecution[]> {
    return withdrawnOfThread(this.connection.pool, this.clock.now(), { tenantId, threadId });
  }

  withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    return withdrawnRoot(this.connection.pool, this.clock.now(), { tenantId, executionId });
  }

  /** Frees the queued roots of an aborted experiment: its shadow roots go, the rest lose their build pin; how many. */
  async releasePinnedBuildForExperiment(experimentId: string): Promise<number> {
    const queued = [experimentId, ExecutionRecordStatus.Queued];
    const shadows = await changesOf(
      this.connection.pool,
      "DELETE FROM agboss_root_execution_queue WHERE experiment_id = $1 AND status = $2 AND is_shadow_dry_run",
      queued,
    );
    const pinned = await changesOf(
      this.connection.pool,
      "UPDATE agboss_root_execution_queue SET target_build_id = NULL WHERE experiment_id = $1 AND status = $2",
      queued,
    );
    return shadows + pinned;
  }

  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    return runningPageOf(this.connection.pool, limit, after);
  }

  /** The sweep: first what an older version's erasure left here (`erase-late.ts`), whatever the cutoff; then the expired rows. */
  async deleteExpiredBefore(cutoff: Date): Promise<number> {
    const late = await finishedRootQueue(this.connection.pool, this.logger, this.clock);
    // one statement for the whole backlog, so a retention's long bound: under a command's it could be cancelled for ever
    const expired = await inLongTransaction(this.connection.pool, (client) =>
      changesOf(
        client,
        `DELETE FROM agboss_root_execution_queue WHERE ended_at IS NOT NULL AND ended_at < $1
           AND (idempotency_key_digest IS NULL
                OR (idempotency_expires_at IS NOT NULL AND idempotency_expires_at <= $1))`,
        [cutoff],
      ),
    );
    return late + expired;
  }

  countByStatus(): Promise<RootExecutionQueueCounts> {
    return countsOf(this.connection.pool);
  }

  /**
   * Wakes `onQueued` whenever any instance queues a root in this schema. A connection that dies silently is noticed within
   * `watchLiveness` (agbossjs/agboss#789): a warning (`root-queue.watch-connection-lost`), a new connection and one wake-up.
   */
  override async watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    const listener = await listenerOf(this.connection, {
      channel: ROOT_QUEUED_CHANNEL,
      payload: await this.connection.schema(),
      clock: this.clock,
      warn: (message) => {
        this.logger.write({
          level: LogLevel.Warn,
          code: "root-queue.watch-connection-lost",
          message,
          time: this.clock.now(),
        });
      },
      onNotify: onQueued,
    });
    return { close: () => listener.close() };
  }
}
