import type { RunnableConfig } from "@langchain/core/runnables";
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresCheckpointSaver } from "../../src/index.js";
import { ROOT_CHECKPOINT, ROOT_WRITES } from "../../src/stores/checkpoint-root.js";
import { onSchema, testDatabase } from "../support/database.js";
import { blockedBy } from "../support/held-write.js";
import { connectionTo } from "../support/stores.js";

/**
 * The rows the saver's root statements lock (agbossjs/agboss#1321): example 14's batch failed in its
 * recovery with 40P01 — the 80 tasks of its join each rewrote every pending write of the
 * checkpoint, two multi-row `UPDATE`s visiting the rows in different orders. Now a task's statement
 * locks only its own rows, only those whose root is not stored yet, in key order. Each case holds a
 * row open on a second connection and reads the server's lock graph (`pg_blocking_pids`), no timer.
 */
const database = testDatabase();

/** Connections a case opened, ended after it (a held lock is rolled back with its session). */
const holders: pg.Client[] = [];
afterEach(async () => {
  for (const client of holders.splice(0)) await client.end();
});

/** A session holding `sql`'s rows locked in an open transaction, and its backend. */
async function holding(sql: string, parameters: unknown[]): Promise<number> {
  const client = new pg.Client({ connectionString: database.url() });
  await client.connect();
  holders.push(client);
  await client.query("BEGIN");
  await client.query(sql, parameters);
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return rows[0]?.pid ?? -1;
}

/** A checkpoint of the thread `threadId` under the tree `root`, and its config. */
async function checkpointOf(
  saver: PostgresCheckpointSaver,
  threadId: string,
  root: string,
): Promise<RunnableConfig> {
  return saver.put(
    { configurable: { thread_id: threadId, checkpoint_ns: "", root_execution_id: root } },
    { ...emptyCheckpoint(), id: `c-${threadId}` },
    { source: "loop", step: 1, parents: {} },
    {},
  );
}

const LOCK_TASK = `SELECT 1 FROM checkpoint_writes WHERE thread_id = $1 AND task_id = $2 FOR UPDATE`;

/** How a session's plans read a table: the heap in its own order, or the primary key's index. */
const PLAN = {
  heap: ["SET enable_indexscan = off", "SET enable_bitmapscan = off"],
  index: ["SET enable_seqscan = off", "SET enable_bitmapscan = off"],
} as const;

/**
 * `sql` on a session that reads the table by `plan`, as the planner may choose either on a grown
 * table: the order rows are locked in must then be the statement's own, not the plan's.
 */
async function onPlan(
  plan: keyof typeof PLAN,
  sql: string,
  parameters: unknown[],
): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: database.url() });
  await client.connect();
  try {
    for (const setting of PLAN[plan]) await client.query(setting);
    return await client.query(sql, parameters);
  } finally {
    await client.end();
  }
}

/**
 * Resolves once `count` root statements wait for a lock (the test's timeout bounds it): the first
 * waits on the holder, a second on the same row waits on the first, which queued for it.
 */
async function untilWaiting(count: number): Promise<void> {
  for (;;) {
    const { rows } = await onSchema(
      database.url(),
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE cardinality(pg_blocking_pids(pid)) > 0 AND query LIKE '%SET root_id%'`,
    );
    if ((rows[0] as { n: number } | undefined)?.n === count) return;
  }
}

/** Settles `true` when `write` waited for the session `pid`, `false` when it ended without. */
async function waitedFor(pid: number, write: Promise<unknown>): Promise<boolean> {
  const waited = await blockedBy(database.url(), pid, write);
  // a write that waited is let go by the holder's end (afterEach), never left running
  if (waited) for (const client of holders.splice(0)) await client.end();
  await write;
  return waited;
}

describe("PostgresCheckpointSaver.putWrites stores the root on its own task's rows only", () => {
  it("another task's rows held locked, still unrooted, are not waited for", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    // a remote child: the trigger stores the thread's own id, the config names the tree
    const config = await checkpointOf(saver, "remote-a", "tree-a");
    await saver.putWrites(config, [["a", 1]], "task-1");
    // as after a crash between the write and its root: task-1's rows wait for their root
    await onSchema(
      database.url(),
      "UPDATE checkpoint_writes SET root_id = 'remote-a' WHERE thread_id = 'remote-a'",
    );
    const pid = await holding(LOCK_TASK, ["remote-a", "task-1"]);

    expect(await waitedFor(pid, saver.putWrites(config, [["a", 2]], "task-2"))).toBe(false);
    const { rows } = await onSchema(
      database.url(),
      "SELECT task_id, root_id FROM checkpoint_writes WHERE thread_id = 'remote-a' ORDER BY 1",
    );
    expect(rows).toEqual([
      { task_id: "task-1", root_id: "remote-a" },
      { task_id: "task-2", root_id: "tree-a" },
    ]);
  });

  it("its own rows already rooted are not locked: a replay held open elsewhere is not waited for", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const config = await checkpointOf(saver, "tree-b", "tree-b");
    await saver.putWrites(config, [["a", 1]], "task-1");
    const pid = await holding(LOCK_TASK, ["tree-b", "task-1"]);

    expect(await waitedFor(pid, saver.putWrites(config, [["a", 1]], "task-1"))).toBe(false);
  });

  it("an unrooted row is still rooted: the guard skips only rows that hold the root", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const config = await checkpointOf(saver, "remote-c", "tree-c");

    await saver.putWrites(
      config,
      [
        ["a", 1],
        ["b", 2],
      ],
      "task-1",
    );

    const { rows } = await onSchema(
      database.url(),
      "SELECT DISTINCT root_id FROM checkpoint_writes WHERE thread_id = 'remote-c'",
    );
    expect(rows).toEqual([{ root_id: "tree-c" }]);
  });
});

describe("the root statements' locks", () => {
  it("a task's rows are locked in key order: waiting on idx 0, idx 1 is not locked yet", async () => {
    await onSchema(
      database.url(),
      // idx 1 first: the heap's order is the reverse of the key's
      `INSERT INTO checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, blob, root_id)
       VALUES ('order-d', '', 'c-d', 't', 1, 'a', '\\x00', 'x'), ('order-d', '', 'c-d', 't', 0, 'a', '\\x00', 'x')`,
    );
    const pid = await holding(
      "SELECT 1 FROM checkpoint_writes WHERE thread_id = 'order-d' AND idx = 0 FOR UPDATE",
      [],
    );
    const write = onPlan("heap", ROOT_WRITES, ["tree-d", "order-d", "", "c-d", "t"]);

    expect(await blockedBy(database.url(), pid, write)).toBe(true);
    const free = await onSchema(
      database.url(),
      "SELECT 1 FROM checkpoint_writes WHERE thread_id = 'order-d' AND idx = 1 FOR UPDATE SKIP LOCKED",
    );
    expect(free.rowCount).toBe(1);
    for (const client of holders.splice(0)) await client.end();
    expect((await write).rowCount).toBe(2);
  });

  it("a checkpoint row already rooted is not locked", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    await checkpointOf(saver, "tree-e", "tree-e");
    const pid = await holding(
      "SELECT 1 FROM checkpoints WHERE thread_id = 'tree-e' FOR UPDATE",
      [],
    );

    const write = onSchema(database.url(), ROOT_CHECKPOINT, ["tree-e", "tree-e", "", "c-tree-e"]);

    expect(await waitedFor(pid, write)).toBe(false);
  });
});

/**
 * One task's rows `idx` 0, 1, 2 written in the reverse order: the heap reads 2, 1, 0, the key 0, 1,
 * 2. A third session holds the middle row; a statement on an index plan locks 0 and waits for 1, one
 * on a heap plan locks 2 and waits for 1. When the middle row is let go, whichever takes it next
 * wants the row the other holds — unless both lock in key order.
 */
async function twoPlansOn(threadId: string, sql: string): Promise<PromiseSettledResult<unknown>[]> {
  await onSchema(
    database.url(),
    `INSERT INTO checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, blob, root_id)
     SELECT $1, '', 'c', 't', idx, 'a', '\\x00', 'x' FROM unnest(ARRAY[2, 1, 0]) AS idx`,
    [threadId],
  );
  await holding("SELECT 1 FROM checkpoint_writes WHERE thread_id = $1 AND idx = 1 FOR UPDATE", [
    threadId,
  ]);
  const parameters = ["tree", threadId, "", "c", "t"];
  const byIndex = onPlan("index", sql, parameters);
  await untilWaiting(1);
  const byHeap = onPlan("heap", sql, parameters);
  await untilWaiting(2);
  for (const client of holders.splice(0)) await client.end();
  return Promise.allSettled([byIndex, byHeap]);
}

describe("two root statements on one task's rows, on two plans (agbossjs/agboss#1321)", () => {
  it("0.1.1's statement — every row of the checkpoint, in the plan's order — deadlocks", async () => {
    const released = `UPDATE checkpoint_writes SET root_id = $1 WHERE thread_id = $2
      AND checkpoint_ns = $3 AND checkpoint_id = $4 AND $5::text IS NOT NULL`;

    const ends = await twoPlansOn("old-f", released);

    expect(ends.map((end) => end.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(ends.find((end) => end.status === "rejected")).toMatchObject({
      reason: { code: "40P01" },
    });
  });

  it("the statement now locks in key order: one waits for the other, both end", async () => {
    const ends = await twoPlansOn("new-g", ROOT_WRITES);

    expect(ends.map((end) => end.status)).toEqual(["fulfilled", "fulfilled"]);
  });
});
