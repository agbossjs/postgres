import type { RunnableConfig } from "@langchain/core/runnables";
import { emptyCheckpoint, type PendingWrite } from "@langchain/langgraph-checkpoint";
import { ExecutionError } from "@agboss/core";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { PostgresCheckpointSaver } from "../../src/index.js";
import { onSchema, testDatabase } from "../support/database.js";
import { blockedBy } from "../support/held-write.js";
import { connectionTo } from "../support/stores.js";

/**
 * The rows the 2-table saver's writes lock (agbossjs/agboss#1321, #149, #152): example 14's batch failed in its recovery
 * with 40P01 — the 80 tasks of its join each rewrote every pending write of the checkpoint, two multi-row statements
 * visiting the rows in different orders. Now a task's `putWrites` touches only its own rows, a regular write that is
 * already there is left alone and locked by nothing, and the rows a call writes go in key order. Each case holds a row
 * open on a second connection and reads the server's lock graph (`pg_blocking_pids`), no timer.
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
function checkpointOf(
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

const LOCK_TASK = `SELECT 1 FROM agboss_checkpoint_writes WHERE thread_id = $1 AND task_id = $2 FOR UPDATE`;

/** Settles `true` when `write` waited for the session `pid`, `false` when it ended without. */
async function waitedFor(pid: number, write: Promise<unknown>): Promise<boolean> {
  const waited = await blockedBy(database.url(), pid, write);
  // a write that waited is let go by the holder's end, never left running
  if (waited) for (const client of holders.splice(0)) await client.end();
  await write;
  return waited;
}

describe("PostgresCheckpointSaver.putWrites locks its own task's rows only", () => {
  it("another task's rows held locked are not waited for", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const config = await checkpointOf(saver, "tree-a", "tree-a");
    await saver.putWrites(config, [["a", 1]], "task-1");
    const pid = await holding(LOCK_TASK, ["tree-a", "task-1"]);

    expect(await waitedFor(pid, saver.putWrites(config, [["a", 2]], "task-2"))).toBe(false);

    const { rows } = await onSchema(
      database.url(),
      "SELECT task_id, root_execution_id FROM agboss_checkpoint_writes WHERE thread_id = 'tree-a' ORDER BY 1",
    );
    expect(rows).toEqual([
      { task_id: "task-1", root_execution_id: "tree-a" },
      { task_id: "task-2", root_execution_id: "tree-a" },
    ]);
  });

  it("its own regular rows already there are left alone: a replay held open elsewhere is not waited for", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const config = await checkpointOf(saver, "tree-b", "tree-b");
    await saver.putWrites(config, [["a", 1]], "task-1");
    const pid = await holding(LOCK_TASK, ["tree-b", "task-1"]);

    expect(await waitedFor(pid, saver.putWrites(config, [["a", 1]], "task-1"))).toBe(false);
  });

  it("a special write replaces its own row and waits for that row's holder, nobody else's", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const config = await checkpointOf(saver, "tree-c", "tree-c");
    await saver.putWrites(config, [["__error__", "first"]], "task-1");
    const pid = await holding(LOCK_TASK, ["tree-c", "task-1"]);

    expect(await waitedFor(pid, saver.putWrites(config, [["__error__", "again"]], "task-1"))).toBe(
      true,
    );

    const tuple = await saver.getTuple(config);
    expect(tuple?.pendingWrites).toEqual([["task-1", "__error__", "again"]]);
  });

  it("one task's rows written at once by many writers, each in its own order, end with no deadlock (40P01)", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url(), 12));
    const config = await checkpointOf(saver, "tree-d", "tree-d");
    const orders = [
      [
        ["__error__", "e"],
        ["__interrupt__", "i"],
        ["a", 1],
        ["b", 2],
      ],
      [
        ["b", 2],
        ["a", 1],
        ["__interrupt__", "i"],
        ["__error__", "e"],
      ],
      [
        ["__interrupt__", "i"],
        ["b", 2],
        ["__error__", "e"],
        ["a", 1],
      ],
    ] satisfies PendingWrite[][];

    const ends = await Promise.allSettled(
      Array.from({ length: 24 }, (_unused, round) =>
        saver.putWrites(config, [...(orders[round % orders.length] ?? [])], "task-1"),
      ),
    );

    expect(ends.filter((end) => end.status === "rejected")).toEqual([]);
    const tuple = await saver.getTuple(config);
    // the two special channels keep their fixed rows; a regular write's row is its position in the call (LangGraph's
    // index), first written kept: the three orders reach the four positions 0 to 3, whichever channel got there first
    expect(tuple?.pendingWrites).toHaveLength(6);
  });
});

describe("a checkpoint write and the tree's erasure fence (agbossjs/agboss#1471, D25)", () => {
  it("a put waits for a phase 2 that holds the tree's fence row (the row is read FOR SHARE), and goes through when that phase 2 rolls back", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    await checkpointOf(saver, "tree-e", "tree-e");
    // phase 2 in flight: the fence row locked FOR UPDATE and marked erased, not yet committed
    const pid = await holding(
      `UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'default' AND root_execution_id = 'tree-e'`,
      [],
    );

    const write = saver.put(
      { configurable: { thread_id: "tree-e", checkpoint_ns: "", root_execution_id: "tree-e" } },
      { ...emptyCheckpoint(), id: "c-late" },
      { source: "loop", step: 2, parents: {} },
      {},
    );
    const refused = write.then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(await blockedBy(database.url(), pid, refused)).toBe(true);
    for (const client of holders.splice(0)) await client.end();
    // the holder rolled back: the tree is not erased, the write goes through
    expect(await refused).toBeUndefined();
  });

  it("a committed erased_at refuses the put and the pending writes, nothing written", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const config = await checkpointOf(saver, "tree-f", "tree-f");
    await onSchema(
      database.url(),
      `UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'default' AND root_execution_id = 'tree-f'`,
    );

    await expect(
      saver.put(
        config,
        { ...emptyCheckpoint(), id: "c-2" },
        { source: "loop", step: 2, parents: {} },
        {},
      ),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(saver.putWrites(config, [["a", 1]], "task-1")).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );

    const { rows } = await onSchema(
      database.url(),
      `SELECT (SELECT count(*) FROM agboss_checkpoints WHERE thread_id = 'tree-f')::int AS checkpoints,
              (SELECT count(*) FROM agboss_checkpoint_writes WHERE thread_id = 'tree-f')::int AS writes`,
    );
    expect(rows).toEqual([{ checkpoints: 1, writes: 0 }]);
  });
});
