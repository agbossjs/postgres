import { ErasureKind, ExecutionRecordStatus, PauseStatus, type ErasureScope } from "@agboss/core";
import { historyCursorOf } from "@agboss/core/stores";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { postgresBuildStore } from "../../src/stores/builds/postgres-build-store.js";
import { EXECUTION_HISTORY_DATA_MAP } from "../../src/stores/data-maps/record-maps.js";
import { erasedByMap } from "../../src/stores/erasure/erase-by-map.js";
import { searchStatementOf } from "../../src/stores/history/history-search.js";
import { PauseScans } from "../../src/stores/paused/pause-scans.js";
import { recordsByStatus } from "../../src/stores/records/record-reads.js";
import * as lease from "../../src/stores/data-maps/lease-maps.js";
import * as records from "../../src/stores/data-maps/record-maps.js";
import * as pauses from "../../src/stores/data-maps/pause-maps.js";
import * as services from "../../src/stores/data-maps/service-maps.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import { scriptedPool } from "./recorded-pool.js";

/**
 * agbossjs/postgres#92 AC2 (agbossjs/agboss#1043): the statements of the keyset reads, the snapshot sweep and the erasure
 * selects are answered by an index, never by a scan of the table, and none pages with `OFFSET`. Each statement is the one the
 * store sends (captured, not retyped), explained on a migrated schema with sequential scans switched off for the session: a
 * `Seq Scan` is then left in a plan only where no index can answer the condition, whatever the size of an empty table makes
 * the planner prefer. The history's keyset must also need no `Sort`: its order is the index's.
 */
const database = testDatabase();

interface Statement {
  readonly sql: string;
  readonly values: readonly unknown[];
}

/** The plan of `statement` as text, on a session with sequential scans off. */
async function planOf(url: string, statement: Statement): Promise<string> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("SET enable_seqscan = off");
    const { rows } = await client.query(`EXPLAIN ${statement.sql}`, [...statement.values]);
    return rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
  } finally {
    await client.end();
  }
}

/** The statement and parameters of the first call a spied `pool.query` took. */
function firstSent(calls: readonly unknown[][]): Statement {
  const [text, values] = calls[0] ?? [];
  return { sql: typeof text === "string" ? text : "", values: Array.isArray(values) ? values : [] };
}

const expectIndexed = async (statement: Statement, sorted = false): Promise<void> => {
  expect(statement.sql).not.toMatch(/\bOFFSET\b/iu);
  const plan = await planOf(database.url(), statement);
  expect(plan, `${statement.sql}\n${plan}`).not.toMatch(/Seq Scan/u);
  if (sorted) expect(plan, `${statement.sql}\n${plan}`).not.toMatch(/\bSort\b/u);
};

describe("agbossjs/postgres#92 AC2: no statement of a keyset read, the sweep or an erasure scans a table", () => {
  it("the history search: every filter a search names, with and without a cursor, walks an index and sorts nothing", async () => {
    const from = new Date("2026-01-01T00:00:00.000Z");
    const to = new Date("2027-01-01T00:00:00.000Z");
    const cursor = historyCursorOf({
      startedMilliseconds: from.getTime(),
      tenantId: "acme",
      executionId: "e1",
    });
    const searches = [
      { from, to },
      { from, to, tenantId: "acme" },
      { from, to, workflow: "desk" },
      { from, to, routeSignature: "0123456789abcdef" },
      { from, to, status: ["done"] },
      { from, to, hasFeedback: true },
      { from, to, hasAnomaly: false },
      { from, to, tenantId: "acme", workflow: "desk", cursor, limit: 50 },
      { from, to, cursor },
    ];
    for (const search of searches) {
      const built = searchStatementOf(search as Parameters<typeof searchStatementOf>[0]);
      await expectIndexed(
        { sql: built.sql, values: built.parameters },
        search.cursor !== undefined,
      );
    }
  });

  it("the page of the records of a status (recovery's keyset): no scan of the records", async () => {
    const connection = connectionTo(database.url());
    const query = vi.spyOn(connection.pool, "query");

    await recordsByStatus(connection.pool, ExecutionRecordStatus.Running, 101, "some-id");

    await expectIndexed(firstSent(query.mock.calls));
  });

  it("the pause found by its id across tenants (agbossjs/agboss#1520): its index, no scan of the pauses", async () => {
    const connection = connectionTo(database.url());
    const query = vi.spyOn(connection.pool, "query");

    await new PauseScans(connection.pool).ofAllTenants(
      { statuses: [PauseStatus.Pending], pauseId: "pause-9" },
      "0",
      1,
    );

    // many pauses, analysed: the planner weighs the id's index against the walk of `seq` as it would in production
    await onSchema(
      database.url(),
      `INSERT INTO agboss_pauses (tenant_id, pause_id, step_key, root_execution_id, status, record)
       SELECT 't' || (n % 7), 'pause-' || n, 's' || n, 'r' || n, 'pending', '{}'::jsonb FROM generate_series(1, 5000) AS n;
       ANALYZE agboss_pauses`,
    );
    const plan = await planOf(database.url(), firstSent(query.mock.calls));
    expect(plan, plan).toMatch(/agboss_pauses_by_pause_id[\s\S]*Index Cond: \(+pause_id = /u);
  });

  it("the snapshot sweep: the live builds of an application read the instances and the builds by their keys", async () => {
    const connection = connectionTo(database.url());
    const query = vi.spyOn(connection.pool, "query");
    const store = postgresBuildStore(() => connection.pool, { now: () => new Date() });

    await store.liveBuilds("app", 0);

    await expectIndexed(firstSent(query.mock.calls));
  });

  it("the erasure of an owner and of a thread: every select, update and delete of every data map is answered by an index", async () => {
    const maps = [
      ...Object.values(lease),
      ...Object.values(records),
      ...Object.values(pauses),
      ...Object.values(services),
    ];
    expect(maps).toContain(EXECUTION_HISTORY_DATA_MAP);
    const scopes: ErasureScope[] = [
      { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "ann" },
      { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t1" },
    ];
    for (const scope of scopes) {
      for (const map of maps) {
        // the lists the erasure reads first come back with one id each, so every selection names its keys
        const { pool, sent } = scriptedPool((sql) =>
          sql.includes("SELECT root_execution_id")
            ? [{ root_execution_id: "r1" }]
            : sql.includes("SELECT execution_id FROM")
              ? [{ execution_id: "e1" }]
              : sql.includes("AS t FROM")
                ? [{ t: "t1" }]
                : undefined,
        );
        await erasedByMap(pool, map, scope);
        for (const statement of sent) {
          if (!/^(SELECT|UPDATE|DELETE)/u.test(statement.sql.trim())) continue;
          await expectIndexed(statement);
        }
      }
    }
  });
});
