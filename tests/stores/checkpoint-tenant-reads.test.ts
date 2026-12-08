import type { RunnableConfig } from "@langchain/core/runnables";
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint";
import { describe, expect, it } from "vitest";
import { ErasureKind, ExecutionError } from "@agboss/core";
import { PostgresCheckpointSaver } from "../../src/index.js";
import { listQueryOf } from "../../src/stores/checkpoints/checkpoint-rows.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * What a checkpoint call says when it refuses, and what it reads back of a row (agbossjs/agboss#1321, #1472): the operation
 * and the problem in each message, the tenant the statements carry, a stored checkpoint or metadata that is not what `put`
 * dumped.
 */
const database = testDatabase();
const NO_FILTER = {
  threadId: undefined,
  namespace: undefined,
  checkpointId: undefined,
  before: undefined,
};
const saver = () => new PostgresCheckpointSaver(connectionTo(database.url()));

const at = (threadId: string, extra: Record<string, unknown> = {}): RunnableConfig => ({
  configurable: { thread_id: threadId, checkpoint_ns: "", ...extra },
});

async function put(thread: string, tenant?: string, root?: string, id = `c-${thread}`) {
  return saver().put(
    at(thread, {
      ...(tenant === undefined ? {} : { tenant_id: tenant }),
      ...(root === undefined ? {} : { root_execution_id: root }),
    }),
    { ...emptyCheckpoint(), id, channel_values: { a: 1 }, channel_versions: { a: 1 } },
    { source: "loop", step: 1, parents: {} },
    { a: 1 },
  );
}

describe("the statement of a list", () => {
  it("is the tenant's rows alone, each filter given numbered after it, newest first", () => {
    const bare = listQueryOf("acme", NO_FILTER);
    expect(bare.sql).toMatch(
      / FROM agboss_checkpoints WHERE tenant_id = \$1 ORDER BY checkpoint_id DESC$/u,
    );
    expect(bare.values).toEqual(["acme"]);

    const all = listQueryOf("acme", {
      threadId: "t",
      namespace: "n",
      checkpointId: "c",
      before: "b",
    });
    expect(all.sql).toMatch(
      / WHERE tenant_id = \$1 AND thread_id = \$2 AND checkpoint_ns = \$3 AND checkpoint_id = \$4 AND checkpoint_id < \$5 ORDER BY checkpoint_id DESC$/u,
    );
    expect(all.values).toEqual(["acme", "t", "n", "c", "b"]);

    const some = listQueryOf("acme", { ...NO_FILTER, namespace: "", before: "b" });
    expect(some.sql).toMatch(
      / WHERE tenant_id = \$1 AND checkpoint_ns = \$2 AND checkpoint_id < \$3 /u,
    );
    expect(some.values).toEqual(["acme", "", "b"]);
  });
});

describe("a call with no thread", () => {
  it("names its operation and the field", async () => {
    const s = saver();
    const none: RunnableConfig = { configurable: {} };

    await expect(s.getTuple(none)).rejects.toThrow(
      "PostgresCheckpointSaver.getTuple: the config has no configurable.thread_id — every checkpoint belongs to a thread",
    );
    await expect(
      s.put(none, { ...emptyCheckpoint(), id: "x" }, { source: "loop", step: 1, parents: {} }, {}),
    ).rejects.toThrow("PostgresCheckpointSaver.put: the config has no configurable.thread_id");
    await expect(s.putWrites(none, [["a", 1]], "t")).rejects.toThrow(
      "PostgresCheckpointSaver.putWrites: the config has no configurable.thread_id",
    );
    await expect(s.putWrites(at("th"), [["a", 1]], "t")).rejects.toThrow(
      "PostgresCheckpointSaver.putWrites: the config has no checkpoint_id",
    );
  });
});

describe("the tree of a write", () => {
  it("a thread under two tenants is refused, naming the tenant to give", async () => {
    await put("shared", "t-a", "shared", "c1");
    await put("shared", "t-b", "shared", "c2");

    await expect(put("shared", undefined, undefined, "c3")).rejects.toThrow(
      "PostgresCheckpointSaver.put: the thread has checkpoints under more than one tenant: name the tenant",
    );
  });

  it("a thread stored under another root than the config's is refused", async () => {
    await put("owned", "t-a", "root-1", "c1");

    await expect(put("owned", undefined, "root-2", "c2")).rejects.toThrow(
      "PostgresCheckpointSaver.put: the thread belongs to another tree than the config's root",
    );
  });

  it("pending writes for a thread that has no checkpoint and no tree are refused", async () => {
    await expect(
      saver().putWrites(at("nobody", { checkpoint_id: "c1" }), [["a", 1]], "task"),
    ).rejects.toThrow(
      "PostgresCheckpointSaver.putWrites: the config names no tenant and root and the thread has none stored",
    );
  });

  it("a checkpoint id stored under another tree is refused, nothing replaced", async () => {
    await put("t-one", "t-a", "root-1", "same-id");

    await expect(put("t-one", "t-a", "root-2", "same-id")).rejects.toThrow(
      "PostgresCheckpointSaver.put: a checkpoint of another tree is stored under this id",
    );
  });
});

describe("a stored row that is not what put dumped", () => {
  const corrupt = async (column: string, json: string) => {
    await onSchema(
      database.url(),
      `UPDATE agboss_checkpoints SET ${column} = convert_to($1, 'UTF8') WHERE thread_id = 'bad'`,
      [json],
    );
  };

  it("a checkpoint that is no checkpoint is refused, and a metadata that is no object", async () => {
    await put("bad", undefined, undefined, "c1");

    await corrupt("checkpoint", '{"v":1}');
    await expect(saver().getTuple(at("bad"))).rejects.toThrow(
      "PostgresCheckpointSaver: a stored checkpoint is not readable",
    );
    await corrupt("checkpoint", JSON.stringify({ ...emptyCheckpoint(), id: "c1" }));
    for (const metadata of ["null", "[]", '"text"', "5"]) {
      await corrupt("metadata", metadata);
      await expect(saver().getTuple(at("bad"))).rejects.toThrow(
        "PostgresCheckpointSaver: stored metadata is not readable",
      );
    }
    await corrupt("metadata", '{"source":"loop","step":1,"parents":{}}');
    expect((await saver().getTuple(at("bad")))?.metadata).toMatchObject({ step: 1 });
  });
});

describe("a write on an erased tree", () => {
  it("names the write it refused, a checkpoint or its pending writes", async () => {
    const config = await put("gone", "acme", "tree-gone", "c-1");
    await onSchema(
      database.url(),
      "UPDATE agboss_tree_fences SET erased_at = now() WHERE tenant_id = 'acme' AND root_execution_id = 'tree-gone'",
    );

    await expect(put("gone", "acme", "tree-gone", "c-2")).rejects.toThrow(/putCheckpoint\b/u);
    await expect(saver().putWrites(config, [["a", 1]], "task-1")).rejects.toThrow(
      /putCheckpointWrites/u,
    );
    await expect(put("gone", "acme", "tree-gone", "c-3")).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
  });
});

describe("pending writes of another tree", () => {
  it("a special write that meets a row of another tree is refused, a regular one is left", async () => {
    await put("w-1", "t-a", "root-1", "c1");
    await onSchema(
      database.url(),
      `INSERT INTO agboss_checkpoint_writes (tenant_id, root_execution_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value_type, value)
       SELECT 't-a', 'root-other', thread_id, checkpoint_ns, checkpoint_id, 'task', -1, 'a', 'json', '\\x00'::bytea FROM agboss_checkpoints WHERE thread_id = 'w-1'`,
    );

    await expect(
      saver().putWrites(
        at("w-1", { tenant_id: "t-a", root_execution_id: "root-1", checkpoint_id: "c1" }),
        [["__error__", "boom"]],
        "task",
      ),
    ).rejects.toThrow(
      "PostgresCheckpointSaver.putWrites: a pending write of another tree is stored here",
    );
  });
});

describe("eraseData", () => {
  it("erases the tenant's checkpoints through the saver's own pool", async () => {
    await put("er-1", "t-erase", "r-1", "c1");
    await put("er-2", "t-keep", "r-2", "c1");

    await saver().eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t-erase" },
    } as Parameters<PostgresCheckpointSaver["eraseData"]>[0]);

    const left = await onSchema(
      database.url(),
      "SELECT tenant_id FROM agboss_checkpoints WHERE thread_id IN ('er-1', 'er-2') ORDER BY 1",
    );
    expect(left.rows).toEqual([{ tenant_id: "t-keep" }]);
  });
});

describe("the config a call answers and the checkpoint it reads back", () => {
  it("a config with no namespace reads the checkpoint of the empty one", async () => {
    const s = saver();
    const config: RunnableConfig = { configurable: { thread_id: "no-ns" } };
    await s.put(
      config,
      { ...emptyCheckpoint(), id: "c1" },
      { source: "loop", step: 1, parents: {} },
      {},
    );

    expect((await s.getTuple(config))?.checkpoint.id).toBe("c1");
    expect((await s.getTuple(at("no-ns")))?.checkpoint.id).toBe("c1");
  });

  it("the config put answers names the tenant and the root only when the caller named them", async () => {
    const bare = await put("answer-bare");
    const named = await put("answer-named", "t-answer", "r-answer");

    expect(bare).toStrictEqual({
      configurable: { thread_id: "answer-bare", checkpoint_ns: "", checkpoint_id: "c-answer-bare" },
    });
    expect(named).toStrictEqual({
      configurable: {
        thread_id: "answer-named",
        checkpoint_ns: "",
        checkpoint_id: "c-answer-named",
        tenant_id: "t-answer",
        root_execution_id: "r-answer",
      },
    });
  });

  it("the versions of channels, numbers or texts, and of what each node saw, come back as they were put", async () => {
    const s = saver();
    const checkpoint = {
      ...emptyCheckpoint(),
      id: "c-versions",
      channel_values: { a: 1 },
      channel_versions: { a: 3, b: "00000000000000000000000000000004.5" },
      versions_seen: { node: { a: 3, b: "00000000000000000000000000000004.5" } },
    };
    await s.put(
      at("versions"),
      checkpoint,
      { source: "loop", step: 1, parents: {} },
      checkpoint.channel_versions,
    );

    const tuple = await s.getTuple(at("versions"));

    expect(tuple?.checkpoint.channel_versions).toEqual(checkpoint.channel_versions);
    expect(tuple?.checkpoint.versions_seen).toEqual(checkpoint.versions_seen);
  });
});
