import { RecordingLogger } from "../support/recording-logger.js";
import { RandomIdGenerator } from "@agboss/core";
import {
  dataMapContract,
  storeConformance,
  type FencedEffectTarget,
  StoreCapability,
} from "@agboss/core/testing/contracts";
import { minutes } from "@agboss/core/units";
import type { BaseCheckpointSaver } from "@agboss/core/stores";
import { beforeAll } from "vitest";
import {
  PostgresA2ADirectMessageRepository,
  PostgresA2ATaskRepository,
  PostgresCheckpointSaver,
  PostgresChildExecutionQueueRepository,
  PostgresCostLedgerRepository,
  PostgresExecutionHistoryRepository,
  PostgresExecutionAuditLogRepository,
  PostgresExecutionLeaseRepository,
  PostgresExecutionRecordRepository,
  PostgresExecutionStreamRepository,
  PostgresExecutionTreeRepository,
  PostgresFencedEffectRepository,
  PostgresMeshRequestRepository,
  PostgresOutboundCallRepository,
  PostgresPausedExecutionRepository,
  PostgresRateLimitRepository,
  PostgresRootExecutionQueueRepository,
  POSTGRES_STORES,
} from "../../src/index.js";
import { onSchema, testDatabase, truncateAll } from "../support/database.js";
import { runsErasure, storesOfShard, withoutOfShard } from "./mutation-contracts.js";
import { dataTablesOf, postgresErasureTarget } from "./postgres-erasure-world.js";
import { postgresStore } from "./postgres-store.js";

/**
 * Every PostgreSQL store through the core's `storeConformance` (agbossjs/agboss#526): the 15
 * published contract suites, each as `<contract> (PostgreSQL)`, and `store set (PostgreSQL)` —
 * the three fencing stores declare one backend. One schema for the file, emptied before each case.
 * Nothing is left out (`without`): this package has a store of every contract. The interleaving
 * explorer (agbossjs/agboss#533) runs on the fencing stores too: `interleavings (PostgreSQL)`.
 */
const database = testDatabase();

beforeAll(async () => {
  // #500: the business rows a fenced effect's work inserts on the transaction's own connection
  await onSchema(
    database.url(),
    "CREATE TABLE contract_rows (seq bigserial PRIMARY KEY, row text NOT NULL)",
  );
});

/** The fenced-effect set: the effect and lease stores, and the work's business rows. */
const fencedEffects = postgresStore(
  database,
  async (connection, seam, onClose): Promise<FencedEffectTarget> => {
    // the reads of "another connection" on one already open: sent at once, when called
    const reader = await connection.pool.connect();
    onClose(() => {
      reader.release();
    });
    return {
      effects: new PostgresFencedEffectRepository(connection, seam.storeClock),
      leases: new PostgresExecutionLeaseRepository(connection, seam.storeClock, seam.application),
      rows: {
        // the effect's ambient transaction (#1317c)
        insert: async (row) => {
          await connection
            .requireTransaction()
            .query("INSERT INTO contract_rows (row) VALUES ($1)", [row]);
        },
        committed: async () => {
          const { rows } = await reader.query<{ row: string }>(
            "SELECT row FROM contract_rows ORDER BY seq",
          );
          return rows.map((found) => found.row);
        },
      },
    };
  },
);

storeConformance({
  name: "PostgreSQL",
  // agbossjs/agboss#533, #590: the interleaving explorer — every schedule of two instances 4 steps
  // deep, 50 seeded walks of three; a search out of its time limit fails with what it explored
  interleavings: { depth: 4, walks: 50, timeLimit: minutes(15) },
  reset: async () => {
    await truncateAll(database.url());
  },
  // agbossjs/agboss#1472: a canary in every field of every row, one scope erased (an actor anonymised), the raw tables read;
  // the crash and recovery cases of an erasure are in it. A mutation shard runs the contracts of its own stores only,
  // the erasure's own shards (erasure-state, actors) this one too.
  ...(runsErasure() ? { erasure: postgresErasureTarget(database) } : {}),
  without: withoutOfShard(),
  stores: storesOfShard({
    // agbossjs/agboss#860: the direct replies, their ids claimed among the A2A task store's messages
    // on the same pool
    a2aDirectMessage: postgresStore(database, (connection) => ({
      messages: new PostgresA2ADirectMessageRepository(connection),
      tasks: new PostgresA2ATaskRepository(connection),
    })),
    // agbossjs/agboss#824: the A2A tasks, shared by the instances
    a2aTask: postgresStore(database, (connection) => new PostgresA2ATaskRepository(connection)),
    // agbossjs/agboss#962: `latestByStep` is one indexed read (agbossjs/postgres#88)
    checkpointSaver: {
      ...postgresStore<BaseCheckpointSaver>(
        database,
        (connection) => new PostgresCheckpointSaver(connection),
      ),
      capabilities: [StoreCapability.LatestByStep],
    },
    // agbossjs/agboss#831: the queue has a watch (LISTEN / a change stream / pub/sub): declared
    childExecutionQueue: {
      ...postgresStore(
        database,
        (connection, seam) =>
          new PostgresChildExecutionQueueRepository(
            connection,
            seam.clock,
            seam.application,
            new RecordingLogger(),
          ),
      ),
      capabilities: [StoreCapability.WatchQueued],
    },
    costLedger: postgresStore(
      database,
      (connection) => new PostgresCostLedgerRepository(connection),
    ),
    executionHistory: postgresStore(
      database,
      (connection) => new PostgresExecutionHistoryRepository(connection),
    ),
    executionLease: postgresStore(
      database,
      (connection, seam) =>
        new PostgresExecutionLeaseRepository(connection, seam.storeClock, seam.application),
    ),
    executionAuditLog: postgresStore(
      database,
      (connection) => new PostgresExecutionAuditLogRepository(connection),
    ),
    executionRecord: postgresStore(
      database,
      (connection, seam) =>
        new PostgresExecutionRecordRepository(
          connection,
          seam.clock,
          seam.application,
          new RandomIdGenerator(),
        ),
    ),
    // agbossjs/agboss#1613: the execution stream, polled by its readers (no watchTree)
    executionStream: postgresStore(
      database,
      (connection, seam) =>
        new PostgresExecutionStreamRepository(connection, seam.clock, new RecordingLogger()),
    ),
    executionTree: postgresStore(
      database,
      (connection) => new PostgresExecutionTreeRepository(connection),
    ),
    fencedEffect: fencedEffects,
    meshRequest: postgresStore(
      database,
      (connection) => new PostgresMeshRequestRepository(connection),
    ),
    outboundCall: postgresStore(database, (connection, seam) => ({
      calls: new PostgresOutboundCallRepository(connection, seam.storeClock),
      leases: new PostgresExecutionLeaseRepository(connection, seam.storeClock, seam.application),
    })),
    pausedExecution: postgresStore(
      database,
      (connection, seam) => new PostgresPausedExecutionRepository(connection, seam.clock),
    ),
    // agbossjs/agboss#1614: the durable root queue; its watch is a LISTEN on the channel every statement that queues a root notifies
    rootExecutionQueue: {
      ...postgresStore(
        database,
        (connection, seam) =>
          new PostgresRootExecutionQueueRepository(
            connection,
            seam.clock,
            seam.application,
            new RecordingLogger(),
          ),
      ),
      capabilities: [StoreCapability.WatchQueued],
    },
    rateLimit: postgresStore(
      database,
      (connection, seam) =>
        new PostgresRateLimitRepository(connection, seam.clock, seam.application),
    ),
  }),
});

/**
 * agbossjs/agboss#1470: every table of the schema is declared by a store's data map and every declared column is the
 * table's, 1 to 1 (the migrations' history and this file's own business rows are not the package's data).
 */
dataMapContract({
  name: "PostgreSQL",
  stores: POSTGRES_STORES,
  schema: async () => {
    const tables = await dataTablesOf(database.url());
    const { rows } = await onSchema(
      database.url(),
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position`,
    );
    const columns = new Map<string, string[]>(tables.map((table) => [table, []]));
    for (const row of rows as { table_name: string; column_name: string }[])
      columns.get(row.table_name)?.push(row.column_name);
    return columns;
  },
});
