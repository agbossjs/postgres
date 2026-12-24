/**
 * agbossjs/agboss#1628 — what an erasure run by a 0.1.3 instance leaves in the tables of 0.1.4, which it does not know:
 * the tree is marked erased, its queued root and its stream stay. The sweep of a 0.1.4 instance finishes that erasure whatever
 * the cutoff and whether or not the tree ended, says how much it found, and finds nothing the second time.
 */
import {
  ExecutionRecordStatus,
  LogLevel,
  type QueuedRootExecution,
  type RootExecutionQueueRepository,
  type SequencedExecutionEvent,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { inPoolTransaction } from "../../src/connection/transaction.js";
import {
  PostgresExecutionStreamRepository,
  PostgresRootExecutionQueueRepository,
} from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onSchema, testDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

const LONG_AGO = new Date(0);
const FAR_AHEAD = new Date("2100-01-01T00:00:00.000Z");
const MORE_THAN_A_BATCH = 250;
const KEYED = {
  idempotencyKeyDigest: "digest-1",
  fingerprint: "print-1",
  idempotencyExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
};

const rootOf = (
  executionId: string,
  fields: Partial<QueuedRootExecution> = {},
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "w",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "secret",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
  ...fields,
});

const treeOf = (rootExecutionId: string) => ({
  tenantId: "default",
  rootExecutionId,
  threadId: "thread-1",
  ownerId: undefined,
});

const eventOf = (root: string): Omit<SequencedExecutionEvent, "sequence"> => ({
  at: "2026-01-05T09:00:00.000Z",
  tenantId: "default",
  rootExecutionId: root,
  executionId: root,
  workflow: "w",
  event: {
    kind: "text-delta",
    step: { agent: "a", visit: 1, branch: "b", attempt: 1 },
    delta: "secret",
  },
});

/** The two stores of one instance on empty tables, and what they log. */
async function stores() {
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
    streams: new PostgresExecutionStreamRepository(connection, clock, logger),
  };
}

/** The trees marked erased, as an instance that does not know this version's tables leaves them. */
const markedByOlder = (...roots: readonly string[]): Promise<unknown> =>
  sql(
    `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) SELECT 'default', root, now()
     FROM unnest($1::text[]) AS root ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET erased_at = now()`,
    [roots],
  );

/** `count` queued roots of trees that are erased. */
async function plantedErased(count: number): Promise<void> {
  const roots = Array.from({ length: count }, (_, at) => `planted-${String(at)}`);
  await sql(
    `INSERT INTO agboss_root_execution_queue
       (tenant_id, execution_id, thread_id, workflow, start_name, status, payload, tenant_weight, queued_at)
     SELECT 'default', root, 't', 'w', 's', 'cancelled', 'secret', 1, now() FROM unnest($1::text[]) AS root`,
    [roots],
  );
  await markedByOlder(...roots);
}

const streamRoots = async () => ({
  heads: (
    await sql("SELECT root_execution_id AS root FROM agboss_execution_stream_heads ORDER BY 1")
  ).map((row) => row.root),
  events: (
    await sql("SELECT root_execution_id AS root FROM agboss_execution_stream_events ORDER BY 1")
  ).map((row) => row.root),
});

/** A root that a worker answered. */
async function endedRoot(queue: RootExecutionQueueRepository): Promise<void> {
  await queue.enqueue(rootOf("ended"));
  const claimed = await queue.claimNextQueued();
  expect(claimed?.executionId).toBe("ended");
  await queue.completeIfClaimed(
    "default",
    "ended",
    claimed?.claimedAt ?? LONG_AGO,
    ExecutionRecordStatus.Answered,
  );
}

describe("the sweep finishes an erasure an older version ran", () => {
  it("of the root queue: a keyed root is tombstoned, any other deleted; another tree and another tenant keep theirs", async () => {
    const { queue, logger } = await stores();
    await queue.enqueue(rootOf("late-plain"));
    await queue.enqueue(rootOf("late-keyed", KEYED));
    await queue.enqueue(rootOf("live"));
    await queue.enqueue(rootOf("late-plain", { tenantId: "other" }));
    await markedByOlder("late-plain", "late-keyed");

    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(2);

    expect(await queue.findByTenantIdAndExecutionId("default", "late-plain")).toBeUndefined();
    const keyed = await queue.findByTenantIdAndExecutionId("default", "late-keyed");
    expect(keyed).toMatchObject({ status: ExecutionRecordStatus.Cancelled, erased: true });
    expect(JSON.stringify(keyed)).not.toContain("secret");
    for (const kept of [
      { tenantId: "default", id: "live" },
      { tenantId: "other", id: "late-plain" },
    ])
      expect(await queue.findByTenantIdAndExecutionId(kept.tenantId, kept.id)).toMatchObject({
        payload: "secret",
      });
    expect(logger.entries).toEqual([
      {
        level: LogLevel.Warn,
        code: "root-queue.erasure-finished",
        message:
          "2 rows of agboss_root_execution_queue belonged to erased trees and were erased now: their erasure had not removed them " +
          "(an instance of an older version ran it, or it is still running)",
        time: expect.any(Date) as Date,
        attributes: { table: "agboss_root_execution_queue", rows: 2 },
      },
    ]);
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(0);
    expect(logger.entries).toHaveLength(1);
  });

  it("of the streams: the events go with their head, of a tree that has not ended too; another tree's stay", async () => {
    const { streams, logger } = await stores();
    for (const id of ["late-1", "late-2", "live"])
      await streams.appendBatch(treeOf(id), [eventOf(id), eventOf(id)], { maxEventsPerTree: 10 });
    await markedByOlder("late-1", "late-2");

    expect(await streams.deleteExpired(LONG_AGO, () => Promise.resolve(false))).toBe(2);

    expect(await streamRoots()).toEqual({ heads: ["live"], events: ["live", "live"] });
    expect(logger.entries).toMatchObject([
      {
        level: LogLevel.Warn,
        code: "execution-stream.erasure-finished",
        attributes: { table: "agboss_execution_stream_heads", rows: 2 },
      },
    ]);
    expect(logger.entries[0]?.message).toMatch(
      /^2 streams of agboss_execution_stream_heads belonged/,
    );
    expect(await streams.deleteExpired(LONG_AGO, () => Promise.resolve(false))).toBe(0);
    expect(logger.entries).toHaveLength(1);
  });

  it("more than one batch is finished in one sweep, and the expired rows of the same sweep are counted with it", async () => {
    const { queue, logger } = await stores();
    await plantedErased(MORE_THAN_A_BATCH);
    await endedRoot(queue);

    expect(await queue.deleteExpiredBefore(FAR_AHEAD)).toBe(MORE_THAN_A_BATCH + 1);

    expect(logger.entries).toMatchObject([{ attributes: { rows: MORE_THAN_A_BATCH } }]);
  });

  it("a row another transaction holds is passed over, not waited for: the next sweep finishes it", async () => {
    const { queue } = await stores();
    await queue.enqueue(rootOf("held"));
    await queue.enqueue(rootOf("free"));
    await markedByOlder("held", "free");
    const connection = connectionTo(database.url(), 1);

    const swept = await inPoolTransaction(connection.pool, async (client) => {
      await client.query(
        "SELECT 1 FROM agboss_root_execution_queue WHERE execution_id = 'held' FOR UPDATE",
      );
      return queue.deleteExpiredBefore(LONG_AGO);
    });

    expect(swept).toBe(1);
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(1);
  });

  it("a clean-up that fails is logged and stops nothing: the expired rows and streams of the same sweep still go", async () => {
    const { queue, streams, logger } = await stores();
    await endedRoot(queue);
    await streams.appendBatch(treeOf("old"), [eventOf("old")], {
      maxEventsPerTree: 10,
      expiresAt: new Date("2026-01-06T00:00:00.000Z"),
    });
    await sql("ALTER TABLE agboss_tree_fences RENAME TO hidden_fences");
    try {
      expect(await queue.deleteExpiredBefore(FAR_AHEAD)).toBe(1);
      expect(await streams.deleteExpired(FAR_AHEAD, () => Promise.resolve(true))).toBe(1);
    } finally {
      await sql("ALTER TABLE hidden_fences RENAME TO agboss_tree_fences");
    }

    expect(await streamRoots()).toEqual({ heads: [], events: [] });
    expect(logger.entries).toMatchObject([
      { code: "root-queue.erasure-unfinished", attributes: { rows: 0 } },
      { code: "execution-stream.erasure-unfinished", attributes: { rows: 0 } },
    ]);
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(0);
    expect(logger.entries).toHaveLength(2);
  });

  it("what went before a failure is counted: a later batch that fails does not hide the first", async () => {
    const { queue, logger } = await stores();
    await plantedErased(MORE_THAN_A_BATCH);
    // in the order of the text the last one of them, so of the second batch
    await sql(`CREATE FUNCTION refuse_planted() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF OLD.execution_id = 'planted-99' THEN RAISE EXCEPTION 'refused planted-99'; END IF; RETURN OLD; END $$`);
    await sql(`CREATE TRIGGER refuse_planted BEFORE DELETE ON agboss_root_execution_queue
      FOR EACH ROW EXECUTE FUNCTION refuse_planted()`);
    try {
      expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(200);
    } finally {
      await sql("DROP TRIGGER refuse_planted ON agboss_root_execution_queue");
      await sql("DROP FUNCTION refuse_planted()");
    }

    expect(logger.entries).toMatchObject([
      { code: "root-queue.erasure-unfinished", attributes: { rows: 200 } },
      { code: "root-queue.erasure-finished", attributes: { rows: 200 } },
    ]);
    expect(JSON.stringify(logger.entries)).not.toContain("refused planted");
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(MORE_THAN_A_BATCH - 200);
  });
});
