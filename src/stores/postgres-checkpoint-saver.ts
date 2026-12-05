import { Injectable } from "@agboss/core";
import { stepOf, type LatestByStepCheckpointSaver } from "@agboss/core/stores";
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  BaseCheckpointSaver,
  copyCheckpoint,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from "@langchain/langgraph-checkpoint";
import type { DataMap } from "@agboss/core";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { changesOf, firstRowOf, rowsOf } from "../connection/query.js";
import { inPoolTransaction } from "../connection/transaction.js";
import { checkTreeNotErased } from "./cancel-fence.js";
import {
  checkpointRowOf,
  DELETE_CHECKPOINTS,
  DELETE_WRITES,
  GET_BY_ID,
  GET_LATEST,
  GET_LATEST_BY_STEP,
  listQueryOf,
  PUT_CHECKPOINT,
  PUT_REGULAR_WRITE,
  PUT_SPECIAL_WRITE,
  tupleOf,
} from "./checkpoints/checkpoint-rows.js";
import {
  CheckpointTreeError,
  configOf,
  keyOf,
  listFilterOf,
  matchesMetadata,
  tenantOf,
  tenantOfConfig,
  treeOf,
  writeIndexOf,
} from "./checkpoints/checkpoint-keys.js";
import { CHECKPOINT_DATA_MAP } from "./data-maps/service-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

/** `checkpoint` (a copy) with `newVersions` laid over its channel versions: LangGraph's already are among them. */
const withVersions = (checkpoint: Checkpoint, newVersions: ChannelVersions): Checkpoint => ({
  ...checkpoint,
  channel_versions: { ...checkpoint.channel_versions, ...newVersions },
});

/**
 * LangGraph's `BaseCheckpointSaver` on PostgreSQL (agbossjs/agboss#265 AC7, #482, #1471 decision 61): direct SQL over two
 * tables of the instance's schema, `agboss_checkpoints` and `agboss_checkpoint_writes`, the values as `this.serde` dumps
 * them, inline — the shape of the core's SQLite saver and of the MongoDB one, never LangGraph's `PostgresSaver`. Each row
 * is tagged with its run's tenant (`configurable.tenant_id`, `"default"` without one) and its tree's root
 * (`configurable.root_execution_id`). Every write is one transaction that first reads the tree's fence row `FOR SHARE`:
 * a tree erased in phase 2 refuses the write (`ExecutionError.Erased`), and an erasure that marks it waits for the write
 * or is read by it. The tables are made by the migrations (`agboss-postgres migrate`), never at start. Listed in
 * `@Application({ providers })` with `PostgresPausedExecutionRepository`, a pause survives a restart and is resumed on
 * any instance; recovery continues a `running` tree from its last checkpoint. It never ends the shared pool:
 * `PostgresConnection` does, when the instance stops.
 */
@Injectable({ deps: [PostgresConnection], effect: "writes-db" })
export class PostgresCheckpointSaver
  extends BaseCheckpointSaver
  implements LatestByStepCheckpointSaver
{
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = CHECKPOINT_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, CHECKPOINT_DATA_MAP);

  constructor(private readonly connection: PostgresConnection) {
    super();
  }

  /** One `SELECT 1` (#300): what `app.checkReadiness()` asks of the checkpoint saver. */
  ping(): Promise<void> {
    return this.connection.ping();
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const key = keyOf(config, "getTuple");
    const { threadId, namespace, checkpointId } = key;
    const row = await firstRowOf(
      this.connection.pool,
      checkpointId === undefined ? GET_LATEST : GET_BY_ID,
      [tenantOf(key), threadId, namespace, ...(checkpointId === undefined ? [] : [checkpointId])],
    );
    return row === undefined ? undefined : this.#tupleOf(row);
  }

  /**
   * The checkpoint of the thread and namespace newest by `(step, id)` (agbossjs/agboss#962, the core's optional
   * `latestByStep`): one walk of `agboss_checkpoints_latest_by_step`. The step is the core's `stepOf` of the metadata, in
   * the row `put` writes, so the answer is never stale or half-written; `config`'s checkpoint id is ignored. A config that names no thread, or a thread
   * or namespace that is no text, answers nothing and asks the database nothing (agbossjs/postgres#129).
   */
  async latestByStep(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId: unknown = config.configurable?.thread_id;
    const namespace: unknown = config.configurable?.checkpoint_ns ?? "";
    // a config that names no thread, or a thread or namespace that is no text, reads nothing (agbossjs/postgres#129)
    if (typeof threadId !== "string" || typeof namespace !== "string") return undefined;
    const row = await firstRowOf(this.connection.pool, GET_LATEST_BY_STEP, [
      tenantOfConfig(config),
      threadId,
      namespace,
    ]);
    return row === undefined ? undefined : this.#tupleOf(row);
  }

  async *list(
    config: RunnableConfig,
    options: CheckpointListOptions = {},
  ): AsyncGenerator<CheckpointTuple> {
    const query = listQueryOf(tenantOfConfig(config), listFilterOf(config, options));
    const rows = await rowsOf(this.connection.pool, query.sql, query.values);
    let left = options.limit ?? Number.POSITIVE_INFINITY;
    for (const row of rows) {
      if (left <= 0) return;
      const tuple = await this.#tupleOf(row);
      if (!matchesMetadata(tuple, options)) continue;
      left -= 1;
      yield tuple;
    }
  }

  /**
   * LangGraph's full signature (agbossjs/agboss#891): `newVersions` are the channel versions this checkpoint changed. The
   * whole checkpoint is one row, its `channel_versions` with `newVersions` laid over them. The tenant and the root the
   * config named are in the config it answers, so the next `put` and the writes of the checkpoint keep the tree they
   * belong to.
   */
  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const key = keyOf(config, "put");
    const [[checkpointType, dumped], [metadataType, dumpedMetadata]] = await Promise.all([
      this.serde.dumpsTyped(withVersions(copyCheckpoint(checkpoint), newVersions)),
      this.serde.dumpsTyped(metadata),
    ]);
    await inPoolTransaction(this.connection.pool, async (client) => {
      const tree = await treeOf(client, key, { operation: "put", isFirstWrite: true });
      await checkTreeNotErased(client, tree, "putCheckpoint");
      const written = await changesOf(client, PUT_CHECKPOINT, [
        ...[tree.tenantId, tree.rootExecutionId, key.threadId, key.namespace, checkpoint.id],
        ...[key.checkpointId ?? null, checkpointType, dumped, metadataType, dumpedMetadata],
        stepOf(metadata),
      ]);
      // the checkpoint stored under this id belongs to another tree: nothing was replaced
      if (written !== 1)
        throw new CheckpointTreeError(
          "put",
          "a checkpoint of another tree is stored under this id",
        );
    });
    return configOf(key, checkpoint.id);
  }

  /**
   * A task's pending writes, one transaction: a regular write is kept as first written and locks nothing it leaves alone,
   * a special one (an error, an interrupt) replaces its own. The rows are written in key order — the special ones, at
   * their negative indexes, then the regular ones — so two writers of one task's rows wait for one another and never
   * deadlock (agbossjs/agboss#1321, #149); a task's statements never touch another task's rows.
   */
  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string): Promise<void> {
    const key = keyOf(config, "putWrites");
    if (key.checkpointId === undefined)
      throw new Error("PostgresCheckpointSaver.putWrites: the config has no checkpoint_id");
    const { checkpointId } = key;
    const dumped = new Map<number, { channel: string; type: string; bytes: Uint8Array }>();
    for (const [position, [channel, value]] of writes.entries()) {
      const [type, bytes] = await this.serde.dumpsTyped(value);
      // two special writes to one channel share an index: the later one replaces the earlier, as one by one
      dumped.set(writeIndexOf(channel, position), { channel, type, bytes });
    }
    if (dumped.size === 0) return;
    await inPoolTransaction(this.connection.pool, async (client) => {
      const tree = await treeOf(client, key, { operation: "putWrites", isFirstWrite: false });
      await checkTreeNotErased(client, tree, "putCheckpointWrites");
      for (const [index, write] of [...dumped].sort(([first], [second]) => first - second)) {
        const isSpecial = index < 0;
        const written = await changesOf(client, isSpecial ? PUT_SPECIAL_WRITE : PUT_REGULAR_WRITE, [
          ...[tree.tenantId, tree.rootExecutionId, key.threadId, key.namespace, checkpointId],
          ...[taskId, index, write.channel, write.type, write.bytes],
        ]);
        // a special write that replaced nothing met a row of another tree
        if (isSpecial && written !== 1)
          throw new CheckpointTreeError(
            "putWrites",
            "a pending write of another tree is stored here",
          );
      }
    });
  }

  /**
   * Deletes a tree's checkpoints (agbossjs/agboss#1321d): the thread `rootExecutionId` and every thread whose stored root
   * is it — never a range or a prefix of thread ids, so no id can reach another tree's rows (`<id>x`, `<id>0/child/…`
   * stay), of one tenant: `tenantId`, else the tenant the root was claimed for, else the default one. The pending
   * writes, then the checkpoints, in one transaction.
   */
  async deleteThread(rootExecutionId: string, tenantId?: string): Promise<void> {
    await inPoolTransaction(this.connection.pool, async (client) => {
      await changesOf(client, DELETE_WRITES, [rootExecutionId, tenantId ?? null]);
      await changesOf(client, DELETE_CHECKPOINTS, [rootExecutionId, tenantId ?? null]);
    });
  }

  #tupleOf(row: unknown): Promise<CheckpointTuple> {
    return tupleOf(this.connection.pool, this.serde, checkpointRowOf(row));
  }
}
