import {
  Clock,
  ExecutionStreamRepository,
  Injectable,
  Logger,
  type DataMap,
  type EndedTree,
  type ExecutionStreamAppendOptions,
  type ExecutionStreamSlice,
  type ExecutionStreamTreeKey,
  type ExecutionTree,
  type SequencedExecutionEvent,
} from "@agboss/core";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { EXECUTION_STREAM_DATA_MAP } from "./data-maps/stream-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";
import { finishedStreams } from "./erasure/erase-late.js";
import { holdingOn } from "./erasure/holds-data.js";
import { appendedBatch } from "./stream/stream-append.js";
import { deletedExpired, sliceOf } from "./stream/stream-reads.js";

/**
 * `ExecutionStreamRepository` on PostgreSQL (agbossjs/agboss#1613): a head row per tree (`agboss_execution_stream_heads`) and one
 * row per event (`agboss_execution_stream_events`), the event as JSON text beside the columns an erasure and a reader select
 * by. `appendBatch` is one transaction: the erased check, the head upserted and locked (two writers of one tree, on two
 * instances, take their sequences in turn), the inserts and the trim. A reader reads the head and its page in one statement.
 * It has no `watchTree`: a reader polls on its `Clock`, which is the contract's floor. Listed in `@Application({ providers })`.
 */
@Injectable({ deps: [PostgresConnection, Clock, Logger], effect: "writes-db" })
export class PostgresExecutionStreamRepository extends ExecutionStreamRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_STREAM_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, EXECUTION_STREAM_DATA_MAP);

  /** Whether the store still holds data of the tree (agbossjs/agboss#1689): a row of the map's collections the tree's keys reach. */
  readonly holdsDataOf = holdingOn(() => this.connection.pool, EXECUTION_STREAM_DATA_MAP);

  constructor(
    private readonly connection: PostgresConnection,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  appendBatch(
    tree: ExecutionStreamTreeKey,
    events: readonly Omit<SequencedExecutionEvent, "sequence">[],
    options: ExecutionStreamAppendOptions,
  ): Promise<number> {
    return appendedBatch(this.connection.pool, tree, events, options);
  }

  readAfter(
    tree: ExecutionTree,
    afterSequence: number,
    limit: number,
  ): Promise<ExecutionStreamSlice | undefined> {
    return sliceOf(this.connection.pool, tree, { afterSequence, limit });
  }

  /** The sweep: first what an older version's erasure left here (`erase-late.ts`), whatever the cutoff; then the expired streams. */
  async deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    const late = await finishedStreams(this.connection.pool, this.logger, this.clock);
    return late + (await deletedExpired(this.connection.pool, cutoff, isEnded));
  }
}
