/**
 * agbossjs/agboss#1628 — what a sweep of the root queue costs. It has no index of the erased trees: it looks at the roots that
 * are kept and at the fence of each by its key. A file of its own: no mutation shard runs it. The time is printed.
 */
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { PostgresRootExecutionQueueRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

const LONG_AGO = new Date(0);
/** What the sweep's cost is measured on (agbossjs/agboss#1628): it has no index of erased trees, it looks at the kept rows. */
const KEPT = 100_000;
/** Far below the bound of one command (10 s): a bad plan shows here, long before it costs a sweep its time. */
const SWEEP_LIMIT = 2_000;
/** The root queue of an instance on empty tables, and what it logs. */
async function rootQueue() {
  await sql(
    "TRUNCATE agboss_root_execution_queue, agboss_execution_stream_heads, agboss_execution_stream_events, agboss_tree_fences",
  );
  const connection = connectionTo(database.url(), 3);
  const logger = new RecordingLogger();
  const clock = new VirtualClock();
  const context = new TestApplicationContext();
  return {
    logger,
    queue: new PostgresRootExecutionQueueRepository(connection, clock, context, logger),
  };
}

describe("the cost of the sweep", () => {
  it("a sweep over 100,000 kept roots, none of an erased tree, ends within two seconds", async () => {
    const { queue, logger } = await rootQueue();
    await sql(
      `INSERT INTO agboss_root_execution_queue
         (tenant_id, execution_id, thread_id, workflow, start_name, status, tenant_weight, queued_at)
       SELECT 'default', 'kept-' || n, 't', 'w', 's', 'answered', 1, now() FROM generate_series(1, $1::int) AS n`,
      [KEPT],
    );
    await sql(
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) SELECT 'default', 'kept-' || n FROM generate_series(1, $1::int) AS n",
      [KEPT],
    );

    const from = performance.now();
    const swept = await queue.deleteExpiredBefore(LONG_AGO);
    const elapsed = performance.now() - from;

    process.stdout.write(
      `[sweep-volume] a sweep over ${String(KEPT)} kept roots took ${elapsed.toFixed(0)} ms\n`,
    );
    expect(swept).toBe(0);
    expect(logger.entries).toEqual([]);
    expect(elapsed).toBeLessThan(SWEEP_LIMIT);
  });
});
