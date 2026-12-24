import type { RunnableConfig } from "@agboss/core/stores";
import { emptyCheckpoint, type PendingWrite } from "@agboss/core/stores";
import { ExecutionError } from "@agboss/core";
import { CheckpointTreeError, writeIndexOf } from "../../src/stores/checkpoints/checkpoint-keys.js";
import { describe, expect, it } from "vitest";
import { PostgresCheckpointSaver } from "../../src/index.js";
import {
  DELETE_CHECKPOINTS,
  DELETE_WRITES,
  GET_LATEST_BY_STEP,
  PUT_CHECKPOINT,
  PUT_REGULAR_WRITE,
  PUT_SPECIAL_WRITE,
} from "../../src/stores/checkpoints/checkpoint-rows.js";
import { scriptedConnection, type Respond, type Sent } from "./recorded-pool.js";

/**
 * What the 2-table saver sends, with no database (agbossjs/agboss#1471, decision 61): the statements a pool that answers
 * what each test scripts is sent, in their order and with their parameters. Each write is one transaction that reads the
 * tree's `erased_at` first; a tree that says erased gets nothing written.
 */
const checkpoint = (id: string) => ({
  ...emptyCheckpoint(),
  id,
  channel_values: { a: 1 },
  channel_versions: { a: 1 },
});
const META = { source: "loop", step: 3, parents: {} } as const;

const config = (fields: Record<string, unknown>): RunnableConfig => ({
  configurable: { thread_id: "t-1", checkpoint_ns: "", ...fields },
});

const NOT_ERASED: Respond = (sql) =>
  sql.includes("FROM agboss_tree_fences") ? [{ is_erased: false }] : undefined;
const ERASED: Respond = (sql) =>
  sql.includes("FROM agboss_tree_fences") ? [{ is_erased: true }] : undefined;

/** A statement that writes one row answers it (the saver reads the count: none means a row of another tree). */
const WRITES = new Set<string>([PUT_CHECKPOINT, PUT_REGULAR_WRITE, PUT_SPECIAL_WRITE]);

const saverOn = (respond: Respond = NOT_ERASED) => {
  const { connection, sent } = scriptedConnection((sql, values) =>
    WRITES.has(sql) ? [{}] : respond(sql, values),
  );
  return { saver: new PostgresCheckpointSaver(connection), sent };
};

const kinds = (sent: readonly Sent[]): string[] =>
  sent.map(({ sql }) => {
    if (sql === PUT_CHECKPOINT) return "put";
    if (sql === PUT_REGULAR_WRITE) return "regular";
    if (sql === PUT_SPECIAL_WRITE) return "special";
    if (sql.startsWith("INSERT INTO agboss_tree_fences")) return "seed";
    if (sql.includes("FROM agboss_tree_fences")) return "erased?";
    if (sql.includes("SELECT DISTINCT tenant_id, root_execution_id")) return "stored tree";
    return sql.split(/\s/u)[0] ?? sql;
  });

const written = (sent: readonly Sent[], sql: string): Sent[] =>
  sent.filter((one) => one.sql === sql);

describe("PostgresCheckpointSaver.put", () => {
  it("is one transaction: the fence row seeded and read FOR SHARE first, then the checkpoint row", async () => {
    const { saver, sent } = saverOn();

    await saver.put(
      config({ tenant_id: "acme", root_execution_id: "tree-1" }),
      checkpoint("c-1"),
      META,
      { a: 1 },
    );

    expect(kinds(sent)).toEqual(["BEGIN", "seed", "erased?", "put", "COMMIT"]);
    expect(sent.find(({ sql }) => sql.includes("FROM agboss_tree_fences"))?.sql).toMatch(
      /FOR SHARE$/u,
    );
    expect(sent.find(({ sql }) => sql.includes("FROM agboss_tree_fences"))?.values).toEqual([
      "acme",
      "tree-1",
    ]);
  });

  it("stores the tenant, the root, the thread, the namespace, the parent and LangGraph's step", async () => {
    const { saver, sent } = saverOn();

    await saver.put(
      config({
        tenant_id: "acme",
        root_execution_id: "tree-1",
        checkpoint_ns: "sub",
        checkpoint_id: "c-0",
      }),
      checkpoint("c-1"),
      META,
      { a: 1 },
    );

    const [row] = written(sent, PUT_CHECKPOINT);
    expect(row?.values.slice(0, 7)).toEqual(["acme", "tree-1", "t-1", "sub", "c-1", "c-0", "json"]);
    expect(row?.values[7]).toBeInstanceOf(Uint8Array);
    expect(row?.values[8]).toBe("json");
    expect(row?.values[10]).toBe(3);
  });

  it.each([
    ["no step", { source: "loop", parents: {} }, -2],
    ["a step that is no number", { source: "loop", step: "3", parents: {} }, -2],
    [
      "a step that is not finite",
      { source: "loop", step: Number.POSITIVE_INFINITY, parents: {} },
      -2,
    ],
    ["a fractional step", { source: "loop", step: 1.5, parents: {} }, 1.5],
  ])("%s: the step stored is the core's stepOf", async (_name, metadata, step) => {
    const { saver, sent } = saverOn();

    await saver.put(config({}), checkpoint("c-1"), metadata as never, {});

    expect(written(sent, PUT_CHECKPOINT)[0]?.values[10]).toBe(step);
  });

  it("a config naming no tenant and no root, on a thread with no rows: the default tenant, the thread id's first segment", async () => {
    const { saver, sent } = saverOn();

    await saver.put(config({ thread_id: "tree-9/child/a/child/b" }), checkpoint("c-1"), META, {});

    expect(kinds(sent)).toEqual(["BEGIN", "stored tree", "seed", "erased?", "put", "COMMIT"]);
    expect(written(sent, PUT_CHECKPOINT)[0]?.values.slice(0, 3)).toEqual([
      "default",
      "tree-9",
      "tree-9/child/a/child/b",
    ]);
  });

  it("a config naming neither takes the tenant and the root the thread's rows store, and checks that tree", async () => {
    const { saver, sent } = saverOn((sql) =>
      sql.includes("SELECT DISTINCT tenant_id, root_execution_id")
        ? [{ tenant_id: "acme", root_execution_id: "tree-1" }]
        : sql.includes("FROM agboss_tree_fences")
          ? [{ is_erased: false }]
          : undefined,
    );

    await saver.put(config({}), checkpoint("c-1"), META, {});

    expect(written(sent, PUT_CHECKPOINT)[0]?.values.slice(0, 2)).toEqual(["acme", "tree-1"]);
    expect(sent.find(({ sql }) => sql.includes("FROM agboss_tree_fences"))?.values).toEqual([
      "acme",
      "tree-1",
    ]);
  });

  it("a config naming only the root takes the tenant from the thread's rows when the root is the stored one", async () => {
    const { saver, sent } = saverOn((sql) =>
      sql.includes("SELECT DISTINCT tenant_id, root_execution_id")
        ? [{ tenant_id: "acme", root_execution_id: "tree-1" }]
        : sql.includes("FROM agboss_tree_fences")
          ? [{ is_erased: false }]
          : undefined,
    );

    await saver.put(config({ root_execution_id: "tree-1" }), checkpoint("c-1"), META, {});

    expect(written(sent, PUT_CHECKPOINT)[0]?.values.slice(0, 2)).toEqual(["acme", "tree-1"]);
  });

  it("answers the checkpoint's own config, with the tenant and the root the given one named", async () => {
    const { saver } = saverOn();

    const named = await saver.put(
      config({ tenant_id: "acme", root_execution_id: "tree-1", checkpoint_ns: "sub" }),
      checkpoint("c-1"),
      META,
      {},
    );
    const bare = await saver.put(config({}), checkpoint("c-2"), META, {});

    expect(named.configurable).toEqual({
      thread_id: "t-1",
      checkpoint_ns: "sub",
      checkpoint_id: "c-1",
      tenant_id: "acme",
      root_execution_id: "tree-1",
    });
    expect(bare.configurable).toEqual({
      thread_id: "t-1",
      checkpoint_ns: "",
      checkpoint_id: "c-2",
    });
  });

  it("a tree erased in phase 2 refuses the write: ExecutionError.Erased, no checkpoint row sent", async () => {
    const { saver, sent } = saverOn(ERASED);

    const failure = await saver
      .put(config({ tenant_id: "acme", root_execution_id: "tree-1" }), checkpoint("c-1"), META, {})
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(ExecutionError.Erased);
    expect(failure).toMatchObject({ tenantId: "acme", rootExecutionId: "tree-1" });
    expect(written(sent, PUT_CHECKPOINT)).toEqual([]);
    expect(kinds(sent).at(-1)).toBe("ROLLBACK");
  });

  it.each([
    ["an empty tenant", { tenant_id: "" }],
    ["a tenant that is no text", { tenant_id: 7 }],
    ["an empty root", { root_execution_id: "" }],
    ["a root that is no text", { root_execution_id: 7 }],
    ["an empty thread id", { thread_id: "" }],
  ])("%s fails the call before any statement", async (_name, fields) => {
    const { saver, sent } = saverOn();

    await expect(saver.put(config(fields), checkpoint("c-1"), META, {})).rejects.toThrow();

    expect(sent).toEqual([]);
  });

  it("a config with no thread fails naming the field, before any statement", async () => {
    const { saver, sent } = saverOn();

    await expect(saver.put({ configurable: {} }, checkpoint("c-1"), META, {})).rejects.toThrow(
      /configurable\.thread_id/u,
    );

    expect(sent).toEqual([]);
  });

  it("a version only the new versions name is kept in the stored checkpoint", async () => {
    const { saver, sent } = saverOn();

    await saver.put(config({}), checkpoint("c-1"), META, { b: 2 });

    const bytes = written(sent, PUT_CHECKPOINT)[0]?.values[7];
    expect(Buffer.from(bytes as Uint8Array).toString("utf8")).toContain('"b":2');
  });

  it("the default versions are LangGraph's own whole numbers, no random fraction", () => {
    const { saver } = saverOn();

    expect(saver.getNextVersion(undefined)).toBe(1);
    expect(saver.getNextVersion(3)).toBe(4);
  });
});

const writesOf = (...pairs: [string, unknown][]): PendingWrite[] => pairs;

describe("PostgresCheckpointSaver.putWrites", () => {
  const at = (fields: Record<string, unknown> = {}) =>
    config({ tenant_id: "acme", root_execution_id: "tree-1", checkpoint_id: "c-1", ...fields });

  it("is one transaction: the fence row read first, then the task's rows in key order, the special ones before the regular", async () => {
    const { saver, sent } = saverOn();

    await saver.putWrites(
      at(),
      writesOf(["a", 1], ["__error__", "boom"], ["b", 2], ["__interrupt__", "wait"]),
      "task-1",
    );

    expect(kinds(sent)).toEqual([
      ...["BEGIN", "seed", "erased?"],
      ...["special", "special", "regular", "regular", "COMMIT"],
    ]);
    const indexes = sent
      .filter(({ sql }) => sql === PUT_SPECIAL_WRITE || sql === PUT_REGULAR_WRITE)
      .map(({ values }) => values[6]);
    // __interrupt__ is -3, __error__ -1 (LangGraph's map); then positions 0 and 2
    expect(indexes).toEqual([-3, -1, 0, 2]);
  });

  it("stores the tree and the key of every row", async () => {
    const { saver, sent } = saverOn();

    await saver.putWrites(at({ checkpoint_ns: "sub" }), writesOf(["a", 1]), "task-1");

    const [row] = written(sent, PUT_REGULAR_WRITE);
    expect(row?.values.slice(0, 9)).toEqual([
      "acme",
      "tree-1",
      "t-1",
      "sub",
      "c-1",
      "task-1",
      0,
      "a",
      "json",
    ]);
    expect(row?.values[9]).toBeInstanceOf(Uint8Array);
  });

  it("two special writes to one channel are one row, the later one", async () => {
    const { saver, sent } = saverOn();

    await saver.putWrites(
      at(),
      writesOf(["__error__", "first"], ["__error__", "second"]),
      "task-1",
    );

    const rows = written(sent, PUT_SPECIAL_WRITE);
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0]?.values[9] as Uint8Array).toString("utf8")).toContain("second");
  });

  it("a regular write never replaces and a special one does: the statements differ in their conflict clause", () => {
    expect(PUT_REGULAR_WRITE).toMatch(/DO NOTHING$/u);
    expect(PUT_SPECIAL_WRITE).toMatch(/DO UPDATE SET/u);
    expect(PUT_REGULAR_WRITE).not.toContain("DO UPDATE");
  });

  it("an erased tree refuses the writes: no row sent", async () => {
    const { saver, sent } = saverOn(ERASED);

    await expect(saver.putWrites(at(), writesOf(["a", 1]), "task-1")).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );

    expect(written(sent, PUT_REGULAR_WRITE)).toEqual([]);
  });

  it("no writes send nothing", async () => {
    const { saver, sent } = saverOn();

    await saver.putWrites(at(), [], "task-1");

    expect(sent).toEqual([]);
  });

  it("a config with no checkpoint id fails, nothing sent", async () => {
    const { saver, sent } = saverOn();

    await expect(
      saver.putWrites(config({ root_execution_id: "tree-1" }), writesOf(["a", 1]), "task-1"),
    ).rejects.toThrow(/checkpoint_id/u);

    expect(sent).toEqual([]);
  });

  it("a config naming no root: the tree the thread's rows store", async () => {
    const { saver, sent } = saverOn((sql) =>
      sql.includes("SELECT DISTINCT tenant_id, root_execution_id")
        ? [{ tenant_id: "acme", root_execution_id: "tree-1" }]
        : sql.includes("FROM agboss_tree_fences")
          ? [{ is_erased: false }]
          : undefined,
    );

    await saver.putWrites(config({ checkpoint_id: "c-1" }), writesOf(["a", 1]), "task-1");

    expect(written(sent, PUT_REGULAR_WRITE)[0]?.values.slice(0, 2)).toEqual(["acme", "tree-1"]);
  });
});

describe("PostgresCheckpointSaver reads and deletes", () => {
  it("deleteThread deletes the writes, then the checkpoints, by the root or the thread of that id, in one transaction", async () => {
    const { saver, sent } = saverOn();

    await saver.deleteThread("tree-1");

    expect(sent.map(({ sql }) => sql)).toEqual([
      "BEGIN ISOLATION LEVEL READ COMMITTED",
      DELETE_WRITES,
      DELETE_CHECKPOINTS,
      "COMMIT",
    ]);
    expect(written(sent, DELETE_WRITES)[0]?.values).toEqual(["tree-1", null]);
    expect(written(sent, DELETE_CHECKPOINTS)[0]?.values).toEqual(["tree-1", null]);
    for (const sql of [DELETE_WRITES, DELETE_CHECKPOINTS])
      expect(sql).toMatch(
        /tenant_id = COALESCE\(\$2::text,[\s\S]*agboss_execution_ids[\s\S]*'default'\)/u,
      );
  });

  it("deleteThread of a tenant deletes in that tenant only", async () => {
    const { saver, sent } = saverOn();

    await saver.deleteThread("tree-1", "acme");

    expect(written(sent, DELETE_CHECKPOINTS)[0]?.values).toEqual(["tree-1", "acme"]);
  });

  it("latestByStep walks the step index: one statement for the row, one for its writes, a namespace of its own", async () => {
    const { saver, sent } = saverOn();

    expect(
      await saver.latestByStep(config({ checkpoint_ns: "sub", checkpoint_id: "ignored" })),
    ).toBeUndefined();

    expect(sent.map(({ sql }) => sql)).toEqual([GET_LATEST_BY_STEP]);
    expect(sent[0]?.values).toEqual(["default", "t-1", "sub"]);
    expect(GET_LATEST_BY_STEP).toMatch(/ORDER BY step DESC, checkpoint_id DESC LIMIT 1/u);
  });

  it.each([
    ["no `configurable`", {}],
    ["no thread", { configurable: {} }],
    ["a thread that is no text", { configurable: { thread_id: 5 } }],
    ["a namespace that is no text", { configurable: { thread_id: "5", checkpoint_ns: 7 } }],
  ])(
    "latestByStep of %s answers nothing and asks the database nothing (agbossjs/postgres#129)",
    async (_name, given) => {
      const { saver, sent } = saverOn();

      expect(await saver.latestByStep(given as RunnableConfig)).toBeUndefined();

      expect(sent).toEqual([]);
    },
  );

  it("getTuple names the latest by id when the config names none, the checkpoint when it does", async () => {
    const { saver, sent } = saverOn();

    await saver.getTuple(config({}));
    await saver.getTuple(config({ checkpoint_id: "c-1" }));

    expect(sent[0]?.sql).toMatch(/ORDER BY checkpoint_id DESC LIMIT 1$/u);
    expect(sent[0]?.values).toEqual(["default", "t-1", ""]);
    expect(sent[1]?.sql).toMatch(/checkpoint_id = \$4$/u);
    expect(sent[1]?.values).toEqual(["default", "t-1", "", "c-1"]);
  });

  it("list filters by the thread, the namespace, the id and the ids before one, newest first", async () => {
    const { saver, sent } = saverOn();

    const found: unknown[] = [];
    for await (const tuple of saver.list(config({ checkpoint_ns: "" }), {
      before: { configurable: { checkpoint_id: "c-9" } },
    }))
      found.push(tuple);

    expect(found).toEqual([]);
    expect(sent[0]?.sql).toMatch(
      /WHERE tenant_id = \$1 AND thread_id = \$2 AND checkpoint_ns = \$3 AND checkpoint_id < \$4 ORDER BY checkpoint_id DESC$/u,
    );
    expect(sent[0]?.values).toEqual(["default", "t-1", "", "c-9"]);
  });

  it("list of a config with no filter is still of one tenant", async () => {
    const { saver, sent } = saverOn();

    for await (const tuple of saver.list({})) expect(tuple).toBeUndefined();

    expect(sent[0]?.sql).toMatch(/WHERE tenant_id = \$1 ORDER BY checkpoint_id DESC$/u);
    expect(sent[0]?.values).toEqual(["default"]);
  });

  it("every read is of the tenant the config names: the checkpoint, the newest by step, the list, the writes", async () => {
    const row = {
      tenant_id: "acme",
      root_execution_id: "tree-1",
      thread_id: "t-1",
      checkpoint_ns: "",
      checkpoint_id: "c-1",
      parent_checkpoint_id: "c-0",
      checkpoint_type: "json",
      checkpoint: Buffer.from(
        JSON.stringify({
          v: 4,
          id: "c-1",
          ts: "t",
          channel_values: {},
          channel_versions: {},
          versions_seen: {},
        }),
      ),
      metadata_type: "json",
      metadata: Buffer.from("{}"),
    };
    const { saver, sent } = saverOn((sql) => (sql === GET_LATEST_BY_STEP ? [row] : undefined));
    const mine = config({ tenant_id: "acme" });

    const tuple = await saver.latestByStep(mine);
    await saver.getTuple(mine);
    for await (const unused of saver.list(mine)) expect(unused).toBeUndefined();

    expect(sent.map(({ values }) => values[0])).toEqual(
      ["acme", "acme", "acme", "acme", "acme"].slice(0, sent.length),
    );
    // the tuple's configs carry the tenant and the root of the row, so a write that follows is of that tree
    expect(tuple?.config.configurable).toMatchObject({
      tenant_id: "acme",
      root_execution_id: "tree-1",
      checkpoint_id: "c-1",
    });
    expect(tuple?.parentConfig?.configurable).toMatchObject({
      tenant_id: "acme",
      root_execution_id: "tree-1",
      checkpoint_id: "c-0",
    });
  });
});

describe("PostgresCheckpointSaver never writes into a tree it guessed (agbossjs/agboss#1471)", () => {
  const stored =
    (...trees: [string, string][]): Respond =>
    (sql) =>
      sql.includes("SELECT DISTINCT tenant_id, root_execution_id")
        ? trees.map(([tenant_id, root_execution_id]) => ({ tenant_id, root_execution_id }))
        : sql.includes("FROM agboss_tree_fences")
          ? [{ is_erased: true }]
          : undefined;

  it("a write that names no tenant on an erased tree is refused, the fence read for the tree the thread's rows store", async () => {
    const { saver, sent } = saverOn(stored(["acme", "tree-1"]));

    await expect(saver.put(config({}), checkpoint("c-1"), META, {})).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    await expect(
      saver.putWrites(config({ checkpoint_id: "c-1" }), writesOf(["a", 1]), "task-1"),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);

    expect(
      sent.filter(({ sql }) => sql.includes("FROM agboss_tree_fences")).map(({ values }) => values),
    ).toEqual([
      ["acme", "tree-1"],
      ["acme", "tree-1"],
    ]);
    expect(written(sent, PUT_CHECKPOINT)).toEqual([]);
    expect(written(sent, PUT_REGULAR_WRITE)).toEqual([]);
  });

  it("a thread stored under more than one tenant is never guessed: a write that names none is refused before the fence", async () => {
    const { saver, sent } = saverOn(stored(["acme", "tree-1"], ["globex", "tree-2"]));

    await expect(saver.put(config({}), checkpoint("c-1"), META, {})).rejects.toBeInstanceOf(
      CheckpointTreeError,
    );

    expect(sent.some(({ sql }) => sql.includes("tree_fences"))).toBe(false);
  });

  it("a root the config names and the thread's stored tree contradicts is refused", async () => {
    const { saver } = saverOn(stored(["acme", "tree-1"]));

    await expect(
      saver.put(config({ root_execution_id: "tree-2" }), checkpoint("c-1"), META, {}),
    ).rejects.toBeInstanceOf(CheckpointTreeError);
  });

  it("pending writes with no tenant and root named and none stored are refused: it is not the thread's first write", async () => {
    const { saver, sent } = saverOn();

    await expect(
      saver.putWrites(config({ checkpoint_id: "c-1" }), writesOf(["a", 1]), "task-1"),
    ).rejects.toBeInstanceOf(CheckpointTreeError);

    expect(written(sent, PUT_REGULAR_WRITE)).toEqual([]);
  });

  it("a checkpoint of another tree stored under the id leaves the put with no row written: refused", async () => {
    const { connection } = scriptedConnection((sql) =>
      sql.includes("FROM agboss_tree_fences") ? [{ is_erased: false }] : undefined,
    );
    const saver = new PostgresCheckpointSaver(connection);

    await expect(
      saver.put(
        config({ tenant_id: "acme", root_execution_id: "tree-1" }),
        checkpoint("c-1"),
        META,
        {},
      ),
    ).rejects.toBeInstanceOf(CheckpointTreeError);
  });

  it("the statements never update the tenant or the tree on conflict, and the tenant is in every conflict target", () => {
    for (const sql of [PUT_CHECKPOINT, PUT_REGULAR_WRITE, PUT_SPECIAL_WRITE]) {
      expect(sql).toMatch(/ON CONFLICT \(tenant_id, thread_id, checkpoint_ns, checkpoint_id/u);
      const update = sql.split("DO UPDATE SET")[1] ?? "";
      expect(update.split("WHERE")[0]).not.toMatch(/tenant_id|root_execution_id/u);
    }
    expect(PUT_CHECKPOINT).toMatch(
      /WHERE agboss_checkpoints\.root_execution_id = EXCLUDED\.root_execution_id/u,
    );
    expect(PUT_SPECIAL_WRITE).toMatch(
      /WHERE agboss_checkpoint_writes\.root_execution_id = EXCLUDED\.root_execution_id/u,
    );
  });
});

describe("writeIndexOf", () => {
  it("LangGraph's special channels have their fixed negative indexes; any other channel its position", () => {
    expect(
      ["__error__", "__scheduled__", "__interrupt__", "__resume__", "messages"].map((channel) =>
        writeIndexOf(channel, 7),
      ),
    ).toEqual([-1, -2, -3, -4, 7]);
  });
});
