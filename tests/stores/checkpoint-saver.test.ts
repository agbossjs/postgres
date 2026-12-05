import { emptyCheckpoint } from "@langchain/langgraph-checkpoint";
import { describe, expect, it } from "vitest";
import { PostgresCheckpointSaver } from "../../src/index.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/** The 2-table saver (agbossjs/agboss#1471, decision 61) behind the core's contract: its values, its tenant, its pool. */
const database = testDatabase();

const META = (step: number) => ({ source: "loop", step, parents: {} }) as const;

const thread = (threadId: string, fields: Record<string, unknown> = {}) => ({
  configurable: { thread_id: threadId, checkpoint_ns: "", ...fields },
});

describe("PostgresCheckpointSaver", () => {
  it("a put with LangGraph's new versions keeps every value, the unchanged ones under their versions", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const first = await saver.put(
      thread("versions-1"),
      {
        ...emptyCheckpoint(),
        id: "c-1",
        channel_values: { a: "one", b: "two" },
        channel_versions: { a: 1, b: 1 },
      },
      { source: "input", step: 1, parents: {} },
      { a: 1, b: 1 },
    );
    await saver.put(
      first,
      {
        ...emptyCheckpoint(),
        id: "c-2",
        channel_values: { a: "one", b: "three" },
        channel_versions: { a: 1, b: 2 },
      },
      { source: "loop", step: 2, parents: {} },
      { b: 2 },
    );

    const latest = await saver.getTuple(thread("versions-1"));
    const earlier = await saver.getTuple({
      configurable: { ...thread("versions-1").configurable, checkpoint_id: "c-1" },
    });

    expect(latest?.checkpoint.channel_values).toEqual({ a: "one", b: "three" });
    expect(earlier?.checkpoint.channel_values).toEqual({ a: "one", b: "two" });
  });

  it("a row carries the tenant and the root its config named, and the default tenant when it named none", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const put = (id: string, fields: Record<string, unknown>) =>
      saver.put(thread(id, fields), { ...emptyCheckpoint(), id: `c-${id}` }, META(1), {});

    await put("named", { tenant_id: "acme", root_execution_id: "tree-1" });
    await put("plain/child/x", {});

    const { rows } = await onSchema(
      database.url(),
      'SELECT thread_id, tenant_id, root_execution_id FROM agboss_checkpoints ORDER BY thread_id COLLATE "C"',
    );
    expect(rows).toEqual([
      { thread_id: "named", tenant_id: "acme", root_execution_id: "tree-1" },
      { thread_id: "plain/child/x", tenant_id: "default", root_execution_id: "plain" },
    ]);
  });

  it("the writes of a config that names neither tenant nor root go to the tree the thread's checkpoint was written for", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    await saver.put(
      thread("resumed", { tenant_id: "acme", root_execution_id: "tree-2" }),
      { ...emptyCheckpoint(), id: "c-1" },
      META(1),
      {},
    );

    await saver.putWrites(thread("resumed", { checkpoint_id: "c-1" }), [["a", 1]], "task-1");

    const { rows } = await onSchema(
      database.url(),
      "SELECT tenant_id, root_execution_id FROM agboss_checkpoint_writes WHERE thread_id = 'resumed'",
    );
    expect(rows).toEqual([{ tenant_id: "acme", root_execution_id: "tree-2" }]);
  });

  it("a checkpoint put again under its id replaces the stored one and its step", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const put = (step: number, value: string) =>
      saver.put(
        thread("again"),
        {
          ...emptyCheckpoint(),
          id: "c-1",
          channel_values: { a: value },
          channel_versions: { a: step },
        },
        META(step),
        { a: step },
      );

    await put(1, "first");
    await put(7, "second");

    expect((await saver.getTuple(thread("again")))?.checkpoint.channel_values).toEqual({
      a: "second",
    });
    const { rows } = await onSchema(
      database.url(),
      "SELECT step FROM agboss_checkpoints WHERE thread_id = 'again'",
    );
    expect(rows).toEqual([{ step: 7 }]);
  });

  it("uses the instance's pool and never ends it", async () => {
    const connection = connectionTo(database.url());
    const saver = new PostgresCheckpointSaver(connection);

    await saver.ping();
    await saver.deleteThread("no-such-thread");

    expect(connection.pool.ended).toBe(false);
    expect(await saver.getTuple(thread("no-such-thread"))).toBeUndefined();
  });
});
