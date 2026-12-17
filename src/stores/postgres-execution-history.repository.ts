import { anonymising, bindingKeyring } from "./actors/actor-members.js";
import { HISTORY_ACTORS } from "./actors/anonymise.js";
import { erasingOn } from "./erasure/erase-by-map.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_HISTORY_DATA_MAP } from "./data-maps/record-maps.js";
import {
  ExecutionHistoryRepository,
  Injectable,
  type ExecutionAnomalyMark,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
  type ExecutionSteerEntry,
} from "@agboss/core";
import {
  compactedRecordOf,
  ActorShape,
  endedStatuses,
  historyCursorOf,
  startedMillisecondsOf,
  type ExecutionHistorySearch,
  type Page,
} from "@agboss/core/stores";
import { z } from "zod";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { changesOf, firstRowOf, rowsOf, type Parameters } from "../connection/query.js";
import { inLongTransaction, inPoolTransaction } from "../connection/transaction.js";
import { checkTreeNotErased } from "./cancel-fence.js";
import { guardedValue } from "./actors/postgres-actors.js";
import { historyRecordOf } from "./history/history-rows.js";
import { recordedHistorySteer } from "./history/history-steers.js";
import { searchStatementOf } from "./history/history-search.js";
import {
  APPEND_ANOMALY,
  APPEND_FEEDBACK,
  COMPACTABLE,
  DELETE_RUNNING,
  LOCKED_ANOMALIES,
  SAVE,
  saveParametersOf,
  WRITE_COMPACTED,
} from "./history/history-statements.js";
import { escapedJsonOf } from "./nul-escape.js";

/** What `markAnomaly` reads under the row lock. */
const LockedRow = z.object({ has_code: z.boolean() });

const SELECT = "SELECT record FROM agboss_execution_history";

/** Oldest start first; one start: by tenant, then execution id, byte-wise (the columns are `COLLATE "C"`). */
const ORDER = "ORDER BY started_ms, tenant_id, execution_id";

/** How many rows one compaction transaction rewrites: bounded locks and transaction size. */
const COMPACTION_BATCH = 200;

/**
 * `ExecutionHistoryRepository` on PostgreSQL (agbossjs/agboss#483, #1030, #865): one row per kept root
 * execution, its record as `jsonb` beside the columns it is found, ordered and paged by — tenant,
 * execution, thread, start (UTC milliseconds), workflow, route signature, status, the counts of its
 * feedback and anomaly marks. `query` is a keyset over `(started_ms, tenant_id, execution_id)`, byte
 * ordered, with its filters in SQL on partial and composite indexes: no `OFFSET`. `save` is one
 * `INSERT … ON CONFLICT DO UPDATE` that keeps the stored row's feedback, anomalies and first start;
 * `appendFeedback` is one `UPDATE`; `markAnomaly` locks the row and adds one mark per code;
 * `compactPayloadsBefore` locks its candidates (`FOR UPDATE SKIP LOCKED`) and rewrites each in the
 * transaction that read it, so feedback is never lost to a save or a compaction, in either order of
 * each race. Every statement runs at `READ COMMITTED`. Listed in `@Application({ providers })`.
 */
@Injectable({ deps: [PostgresConnection], effect: "writes-db" })
export class PostgresExecutionHistoryRepository extends ExecutionHistoryRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_HISTORY_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, EXECUTION_HISTORY_DATA_MAP);

  /** The key the write guard works under (agbossjs/agboss#1471). */
  readonly bindActorKeyring = bindingKeyring(() => this.connection);

  /** Replaces the actor in the kept pauses of the records, found by the `actor_ids` index. */
  readonly anonymiseActor = anonymising(() => this.connection, [HISTORY_ACTORS]);

  constructor(private readonly connection: PostgresConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async save(record: ExecutionHistoryRecord): Promise<void> {
    // a start that is no instant is a RangeError before any statement
    // Stryker disable next-line ArrayDeclaration: equivalent: the ids are the parameters' last, built here only to check the start; no statement is sent with them
    saveParametersOf(record, []);
    // one transaction: the write guard reads the tenant's rewrites in it (agbossjs/agboss#1471)
    await inPoolTransaction(this.connection.pool, async (client) => {
      await checkTreeNotErased(client, record, "saveExecutionHistory");
      const guarded = await guardedValue(client, record.tenantId, ActorShape.History, record);
      await changesOf(client, SAVE, saveParametersOf(guarded.value, guarded.ids));
    });
  }

  async appendFeedback(
    tenantId: string,
    executionId: string,
    entry: ExecutionFeedbackEntry,
  ): Promise<boolean> {
    const found = await firstRowOf(this.connection.pool, APPEND_FEEDBACK, [
      tenantId,
      executionId,
      escapedJsonOf(entry),
    ]);
    return found !== undefined;
  }

  markAnomaly(tenantId: string, executionId: string, mark: ExecutionAnomalyMark): Promise<boolean> {
    const parameters = [tenantId, executionId, escapedJsonOf(mark)];
    return inPoolTransaction(this.connection.pool, async (client) => {
      const locked = await firstRowOf(client, LOCKED_ANOMALIES, parameters);
      if (locked === undefined) return false;
      if (!LockedRow.parse(locked).has_code) await changesOf(client, APPEND_ANOMALY, parameters);
      return true;
    });
  }

  recordSteer(tenantId: string, executionId: string, entry: ExecutionSteerEntry): Promise<boolean> {
    return inPoolTransaction(this.connection.pool, (client) =>
      recordedHistorySteer(client, { tenantId, executionId }, entry),
    );
  }

  async compactPayloadsBefore(cutoff: Date, limit?: number): Promise<number> {
    // the contract's `limit` bounds the look: nothing at 0 or below, at most `limit` otherwise
    const bound = limit === undefined ? Number.POSITIVE_INFINITY : Math.floor(limit);
    let compacted = 0;
    while (compacted < bound) {
      const size = Math.min(COMPACTION_BATCH, bound - compacted);
      const batch = await this.#compactedBatch(cutoff, size);
      compacted += batch;
      if (batch < size) break;
    }
    return compacted;
  }

  async deleteRunning(tenantId: string, executionId: string): Promise<boolean> {
    return (await changesOf(this.connection.pool, DELETE_RUNNING, [tenantId, executionId])) > 0;
  }

  async findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ExecutionHistoryRecord | undefined> {
    const [found] = await this.#where("tenant_id = $1 AND execution_id = $2", [
      tenantId,
      executionId,
    ]);
    return found;
  }

  findAllByExecutionId(executionId: string): Promise<ExecutionHistoryRecord[]> {
    return this.#where("execution_id = $1", [executionId]);
  }

  findAllByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<ExecutionHistoryRecord[]> {
    return this.#where("tenant_id = $1 AND thread_id = $2", [tenantId, threadId]);
  }

  async query(search: ExecutionHistorySearch): Promise<Page<ExecutionHistoryRecord>> {
    const statement = searchStatementOf(search);
    const rows = (await rowsOf(this.connection.pool, statement.sql, statement.parameters)).map(
      historyRecordOf,
    );
    const items = rows.slice(0, statement.limit);
    // the page's last item is where the next one starts, when there is a next one
    const last = rows.length > statement.limit ? items.at(-1) : undefined;
    return last === undefined
      ? { items }
      : {
          items,
          nextCursor: historyCursorOf({
            startedMilliseconds: startedMillisecondsOf(last.startedAt),
            tenantId: last.tenantId,
            executionId: last.executionId,
          }),
        };
  }

  /** Removes the ended records that ended before `cutoff`; how many went (a running row has no end). */
  deleteExpired(cutoff: Date): Promise<number> {
    return inLongTransaction(this.connection.pool, (client) =>
      changesOf(
        client,
        "DELETE FROM agboss_execution_history WHERE ended_at IS NOT NULL AND ended_at < $1",
        [cutoff],
      ),
    );
  }

  /** One batch: its candidates locked, each rewritten in the same transaction; how many. */
  #compactedBatch(cutoff: Date, size: number): Promise<number> {
    return inLongTransaction(this.connection.pool, async (client) => {
      const rows = await rowsOf(client, COMPACTABLE, [cutoff, [...endedStatuses()], size]);
      for (const row of rows) {
        const record = historyRecordOf(row);
        await changesOf(client, WRITE_COMPACTED, [
          record.tenantId,
          record.executionId,
          escapedJsonOf(compactedRecordOf(record)),
        ]);
      }
      return rows.length;
    });
  }

  /** The records whose row matches `condition`, oldest start first. */
  async #where(condition: string, parameters: Parameters): Promise<ExecutionHistoryRecord[]> {
    const rows = await rowsOf(
      this.connection.pool,
      `${SELECT} WHERE ${condition} ${ORDER}`,
      parameters,
    );
    return rows.map(historyRecordOf);
  }
}
