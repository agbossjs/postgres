import { ExecutionError } from "@agboss/core";
import { emptyCheckpoint } from "@agboss/core/stores";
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

  it("a compressed payload's envelope (agbossjs/agboss#1661, `agboss:cmp:v1b:`) survives the checkpoint's columns byte for byte", async () => {
    // the core compresses above the saver: what reaches it is opaque bytes and the marker object, both kept as they are
    const binary = Buffer.concat([
      Buffer.from("agboss:cmp:v1b:gzip:42:"),
      Buffer.from([0, 1, 254, 255]),
    ]);
    const marker = { "$agboss-compressed": 1, d: "agboss:cmp:v1:gzip:42:H4sIAAAAAAAAA-0" };
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const put = await saver.put(
      thread("envelope-1"),
      { ...emptyCheckpoint(), id: "c-1", channel_values: { big: marker, raw: binary } },
      META(1),
      { big: 1, raw: 1 },
    );
    await saver.putWrites(
      put,
      [
        ["big", marker],
        ["raw", binary],
      ],
      "task-1",
    );

    const read = await saver.getTuple(thread("envelope-1"));

    const bytesOf = (value: unknown): string => Buffer.from(value as Uint8Array).toString("hex");
    const values = read?.checkpoint.channel_values;
    expect(values?.big).toEqual(marker);
    expect(bytesOf(values?.raw)).toBe(binary.toString("hex"));
    const writes = read?.pendingWrites ?? [];
    expect(writes.map(([task, channel]) => [task, channel])).toEqual([
      ["task-1", "big"],
      ["task-1", "raw"],
    ]);
    expect(writes[0]?.[2]).toEqual(marker);
    expect(bytesOf(writes[1]?.[2])).toBe(binary.toString("hex"));
  });

  it("a row carries the tenant and the root its config named, and the default tenant when it named none", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const put = (id: string, fields: Record<string, unknown>) =>
      saver.put(thread(id, fields), { ...emptyCheckpoint(), id: `c-${id}` }, META(1), {});

    await put("named", { tenant_id: "acme", root_execution_id: "tree-1" });
    await put("plain/child/x", {});

    const { rows } = await onSchema(
      database.url(),
      `SELECT thread_id, tenant_id, root_execution_id FROM agboss_checkpoints
       WHERE thread_id IN ('named', 'plain/child/x') ORDER BY thread_id COLLATE "C"`,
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

  it("two tenants with one thread id never see or overwrite each other", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const as = (tenant: string, root: string, value: string) =>
      saver.put(
        thread("shared", { tenant_id: tenant, root_execution_id: root }),
        {
          ...emptyCheckpoint(),
          id: "c-1",
          channel_values: { a: value },
          channel_versions: { a: 1 },
        },
        META(1),
        { a: 1 },
      );

    await as("acme", "tree-acme", "acme's");
    await as("globex", "tree-globex", "globex's");
    await saver.putWrites(
      thread("shared", { tenant_id: "acme", checkpoint_id: "c-1" }),
      [["a", "acme write"]],
      "task-1",
    );

    const mine = await saver.getTuple(thread("shared", { tenant_id: "acme" }));
    const theirs = await saver.getTuple(thread("shared", { tenant_id: "globex" }));
    expect(mine?.checkpoint.channel_values).toEqual({ a: "acme's" });
    expect(mine?.pendingWrites).toEqual([["task-1", "a", "acme write"]]);
    expect(theirs?.checkpoint.channel_values).toEqual({ a: "globex's" });
    expect(theirs?.pendingWrites).toEqual([]);
    // no tenant: the default one, which has nothing
    expect(await saver.getTuple(thread("shared"))).toBeUndefined();
    // a write that names no tenant on a thread two tenants hold is never guessed
    await expect(
      saver.putWrites(thread("shared", { checkpoint_id: "c-1" }), [["a", 1]], "task-2"),
    ).rejects.toThrow(/more than one tenant/u);
    // the tuple's config carries the tenant and the root: the write that follows is of that tree
    await saver.putWrites(mine?.config ?? thread("none"), [["b", "again"]], "task-3");
    const { rows } = await onSchema(
      database.url(),
      "SELECT tenant_id, root_execution_id, task_id FROM agboss_checkpoint_writes WHERE thread_id = 'shared' ORDER BY task_id",
    );
    expect(rows).toEqual([
      { tenant_id: "acme", root_execution_id: "tree-acme", task_id: "task-1" },
      { tenant_id: "acme", root_execution_id: "tree-acme", task_id: "task-3" },
    ]);
  });

  it("a put whose tree differs from the stored checkpoint's is refused, nothing replaced", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const put = (root: string) =>
      saver.put(
        thread("owned", { tenant_id: "acme", root_execution_id: root }),
        {
          ...emptyCheckpoint(),
          id: "c-1",
          channel_values: { a: root },
          channel_versions: { a: 1 },
        },
        META(1),
        { a: 1 },
      );
    await put("tree-1");

    await expect(put("tree-2")).rejects.toThrow(/another tree/u);

    expect(
      (await saver.getTuple(thread("owned", { tenant_id: "acme" })))?.checkpoint.channel_values,
    ).toEqual({
      a: "tree-1",
    });
  });

  it("a write with no tenant named, on a thread of an erased tree, is refused on that tree's fence", async () => {
    const saver = new PostgresCheckpointSaver(connectionTo(database.url()));
    const config = await saver.put(
      thread("gone", { tenant_id: "acme", root_execution_id: "tree-gone" }),
      { ...emptyCheckpoint(), id: "c-1" },
      META(1),
      {},
    );
    await onSchema(
      database.url(),
      "UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'acme' AND root_execution_id = 'tree-gone'",
    );
    const unnamed = thread("gone", { checkpoint_id: config.configurable?.checkpoint_id });

    await expect(
      saver.put(unnamed, { ...emptyCheckpoint(), id: "c-2" }, META(2), {}),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(saver.putWrites(unnamed, [["a", 1]], "task-1")).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
  });
});
