import { RandomIdGenerator } from "@agboss/core";
import type {
  ErasureContractTarget,
  ErasureWorld,
  RawRow,
  StoreInstanceContext,
} from "@agboss/core/testing/contracts";
import pg from "pg";
import {
  PostgresA2ADirectMessageRepository,
  PostgresA2ATaskRepository,
  PostgresCheckpointSaver,
  PostgresChildExecutionQueueRepository,
  PostgresConnection,
  PostgresExecutionHistoryRepository,
  PostgresExecutionLeaseRepository,
  PostgresExecutionRecordRepository,
  PostgresExecutionStreamRepository,
  PostgresExecutionTreeRepository,
  PostgresFencedEffectRepository,
  PostgresMeshRequestRepository,
  PostgresOutboundCallRepository,
  PostgresPausedExecutionRepository,
  PostgresRootExecutionQueueRepository,
} from "../../src/index.js";
import { onSchema, truncateAll, type TestDatabase } from "../support/database.js";
import { holdSnapshotSweep } from "../support/held-snapshot-sweep.js";
import { RecordingLogger } from "../support/recording-logger.js";

/**
 * The erasure contract's world on PostgreSQL (agbossjs/agboss#1472): the stores of the package over one connection, and a
 * reader of the raw rows — every table of the test's schema, read with `SELECT *` on a connection of its own, never through
 * a store: a column as its text (a `bytea` as the text it holds, a `jsonb` or an array as its JSON, an instant as ISO text).
 * The tables of the migrations' history and of the conformance suite's own business rows are not the package's data.
 */
const NOT_DATA: ReadonlySet<string> = new Set(["agboss_schema_migrations", "contract_rows"]);

/**
 * Tables the data map declares that the raw-row sweep leaves out: the cost ledger is no store of the erasure world, and its
 * one seeded row is a pruning instant (`-infinity`), no person's data. The data map contract still sees the table.
 */
const NOT_SWEPT: ReadonlySet<string> = new Set(["agboss_cost_entries_pruned"]);

/** One cell as its text: what a sweep for a canary reads. */
function textOf(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return String(value);
  return JSON.stringify(value);
}

/** The tables of the schema the stores keep rows in. */
export async function dataTablesOf(url: string): Promise<readonly string[]> {
  const { rows } = await onSchema(
    url,
    "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename",
  );
  return rows
    .map((row: { tablename: string }) => row.tablename)
    .filter((name) => !NOT_DATA.has(name));
}

/** Every row of every data table, as the database holds it. */
async function rawRowsOf(url: string): Promise<readonly RawRow[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const found: RawRow[] = [];
    for (const table of await dataTablesOf(url)) {
      if (NOT_SWEPT.has(table)) continue;
      const { rows } = await client.query<Record<string, unknown>>(`SELECT * FROM "${table}"`);
      for (const row of rows)
        found.push({
          collection: table,
          cells: Object.fromEntries(
            Object.entries(row).map(([column, value]) => [column, textOf(value)]),
          ),
        });
    }
    return found;
  } finally {
    await client.end();
  }
}

/** The target `storeConformance` takes as `erasure`: one connection, every store of the package on it. */
export function postgresErasureTarget(database: TestDatabase): ErasureContractTarget {
  return {
    name: "PostgreSQL",
    // the core set names SQLite's collections; PostgreSQL's pause notices live in agboss_pause_notices
    unplantable: new Map([
      [
        "agboss_pause_notices.problem",
        "the fixed code of the last failure (never a message): set by a failed delivery of a notice, no text a person wrote can be in it",
      ],
    ]),
    reset: async () => {
      await truncateAll(database.url());
    },
    world: (seam: StoreInstanceContext): ErasureWorld => {
      const connection = new PostgresConnection({ url: database.url(), poolSize: 4 });
      return {
        stores: {
          leases: new PostgresExecutionLeaseRepository(
            connection,
            seam.storeClock,
            seam.application,
          ),
          records: new PostgresExecutionRecordRepository(
            connection,
            seam.clock,
            seam.application,
            new RandomIdGenerator(),
          ),
          pausedExecutions: new PostgresPausedExecutionRepository(connection, seam.clock),
          executionTrees: new PostgresExecutionTreeRepository(connection),
          checkpointer: new PostgresCheckpointSaver(connection),
          meshRequests: new PostgresMeshRequestRepository(connection),
          a2aTasks: new PostgresA2ATaskRepository(connection),
          a2aDirectMessages: new PostgresA2ADirectMessageRepository(connection),
          executionHistory: new PostgresExecutionHistoryRepository(connection),
          childQueue: new PostgresChildExecutionQueueRepository(
            connection,
            seam.clock,
            seam.application,
            new RecordingLogger(),
          ),
          executionStreams: new PostgresExecutionStreamRepository(
            connection,
            seam.clock,
            new RecordingLogger(),
          ),
          rootQueue: new PostgresRootExecutionQueueRepository(
            connection,
            seam.clock,
            seam.application,
            new RecordingLogger(),
          ),
          fencedEffects: new PostgresFencedEffectRepository(connection, seam.storeClock),
          outboundCalls: new PostgresOutboundCallRepository(connection, seam.storeClock),
        },
        // a sweep held open for the core's case of a root queued beside it (agbossjs/agboss#1628); a pin before that case ignores it
        ...{
          snapshotSweep: {
            hold: (application: string, since: number) =>
              holdSnapshotSweep(connection, database.url(), application, since),
          },
        },
        rawRows: () => rawRowsOf(database.url()),
        close: () => connection.onDestroy(),
      };
    },
  };
}
