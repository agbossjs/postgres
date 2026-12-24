import { DataKey, DataKind, ErasureAction, ErasureKind, type DataMap } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { reachOf, wheresOf, type Reach } from "../../src/stores/erasure/erase-select.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * Which rows an erasure of a scope selects (agbossjs/agboss#1471, D116, D139): the lists a scope reaches, read from the fence
 * rows, the execution ids and the thread owners, and the `WHERE` of a collection over them — each key the collection and the
 * scope share reaching a row, a child through its parent, a collection with no shared key not at all.
 */
const database = testDatabase();
const sql = async (text: string, values: unknown[] = []) =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

describe("reachOf", () => {
  const seed = async (tenant: string) => {
    await sql(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id) VALUES
        ($1, 'r1', 'ann', 'th-1'), ($1, 'r2', 'ann', NULL), ($1, 'r3', 'bob', 'th-3'), ($1, 'r4', NULL, 'th-1'),
        ($1 || '-other', 'r1', 'ann', 'th-1')`,
      [tenant],
    );
    await sql(
      `INSERT INTO agboss_execution_ids (execution_id, tenant_id, root_execution_id) VALUES
        ($1 || '/r1', $1, 'r1'), ($1 || '/r1c', $1, 'r1'), ($1 || '/r2', $1, 'r2'), ($1 || '/r3', $1, 'r3'),
        ($1 || '/r4', $1, 'r4'), ($1 || '/o', $1 || '-other', 'r1')`,
      [tenant],
    );
    await sql(
      `INSERT INTO agboss_threads (tenant_id, id, workflow, owner, created_at, last_active_at) VALUES
        ($1, 'th-own', 'w', 'ann', now(), now()), ($1, 'th-1', 'w', 'ann', now(), now()), ($1, 'th-3', 'w', 'bob', now(), now()),
        ($1 || '-other', 'th-x', 'w', 'ann', now(), now())`,
      [tenant],
    );
  };

  it("an owner's roots, their executions, and its threads from the fence rows and from the records, each once, nothing of another tenant", async () => {
    await seed("rs-1");

    const reach = await reachOf(connectionTo(database.url()).pool, {
      kind: ErasureKind.Owner,
      tenantId: "rs-1",
      ownerId: "ann",
    });

    expect([...reach.roots].sort()).toEqual(["r1", "r2"]);
    expect([...reach.executions].sort()).toEqual(["rs-1/r1", "rs-1/r1c", "rs-1/r2"]);
    expect([...reach.threads].sort()).toEqual(["th-1", "th-own"]);
    expect(reach.scope).toEqual({ kind: ErasureKind.Owner, tenantId: "rs-1", ownerId: "ann" });
  });

  it("a thread's roots and executions, and the thread alone", async () => {
    await seed("rs-2");

    const reach = await reachOf(connectionTo(database.url()).pool, {
      kind: ErasureKind.Thread,
      tenantId: "rs-2",
      threadId: "th-1",
    });

    expect([...reach.roots].sort()).toEqual(["r1", "r4"]);
    expect([...reach.executions].sort()).toEqual(["rs-2/r1", "rs-2/r1c", "rs-2/r4"]);
    expect(reach.threads).toEqual(["th-1"]);
  });
});

describe("wheresOf", () => {
  const collection = (keys: Partial<Record<DataKey, string>>) => ({
    erasure: ErasureAction.Delete,
    keys,
    columns: { tenant_id: DataKind.None },
  });
  const map: DataMap = {
    collections: {
      by_all: collection({
        [DataKey.Tenant]: "tenant_id",
        [DataKey.Root]: "root_id",
        [DataKey.Execution]: "exec_id",
        [DataKey.Owner]: "owner_id",
        [DataKey.Thread]: "thread_id",
      }),
      by_thread: collection({ [DataKey.Tenant]: "tenant_id", [DataKey.Thread]: "thread_id" }),
      by_tenant_only: collection({ [DataKey.Tenant]: "tenant_id" }),
      by_owner: collection({ [DataKey.Tenant]: "tenant_id", [DataKey.Owner]: "owner_id" }),
      no_tenant: collection({ [DataKey.Root]: "root_id" }),
      agboss_pauses: collection({ [DataKey.Tenant]: "tenant_id", [DataKey.Owner]: "owner" }),
      agboss_pause_notices: collection({}),
    },
  };
  const owner = {
    scope: { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "ann" },
    roots: ["r1"],
    executions: ["e1", "e2"],
    threads: ["t1"],
  } as const satisfies Reach;
  const thread = {
    ...owner,
    scope: { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t9" },
  } as const satisfies Reach;

  it("a tenant's scope selects by the tenant alone, and a collection with no tenant key not at all", () => {
    const scope = { kind: ErasureKind.Tenant, tenantId: "acme" } as const;

    expect(wheresOf("by_all", map, scope, undefined)).toEqual([
      { sql: "tenant_id = $1", values: ["acme"] },
    ]);
    expect(wheresOf("no_tenant", map, scope, undefined)).toBeUndefined();
    expect(wheresOf("unknown", map, scope, undefined)).toBeUndefined();
  });

  it("an owner reaches a row by its tree, any execution of it, its own key and a thread it holds — with an owner column, only a row that names none", () => {
    expect(wheresOf("by_all", map, owner.scope, owner)).toEqual([
      {
        sql: "tenant_id = $1 AND (root_id = ANY($2::text[]) OR exec_id = ANY($3::text[]) OR owner_id = $4 OR (thread_id = ANY($5::text[]) AND COALESCE(owner_id, '') = ''))",
        values: ["acme", ["r1"], ["e1", "e2"], "ann", ["t1"]],
      },
    ]);
    expect(wheresOf("by_thread", map, owner.scope, owner)).toEqual([
      { sql: "tenant_id = $1 AND (thread_id = ANY($2::text[]))", values: ["acme", ["t1"]] },
    ]);
    expect(wheresOf("by_owner", map, owner.scope, owner)).toEqual([
      { sql: "tenant_id = $1 AND (owner_id = $2)", values: ["acme", "ann"] },
    ]);
  });

  it("a thread reaches a row by its tree, any execution of it and its own key, never by a list of threads", () => {
    expect(wheresOf("by_all", map, thread.scope, thread)).toEqual([
      {
        sql: "tenant_id = $1 AND (root_id = ANY($2::text[]) OR exec_id = ANY($3::text[]) OR thread_id = $4)",
        values: ["acme", ["r1"], ["e1", "e2"], "t9"],
      },
    ]);
    expect(wheresOf("by_thread", map, thread.scope, thread)).toEqual([
      { sql: "tenant_id = $1 AND (thread_id = $2)", values: ["acme", "t9"] },
    ]);
  });

  it("a collection no key of the scope reaches is not selected, and a child is reached through its parent as well", () => {
    expect(wheresOf("by_tenant_only", map, owner.scope, owner)).toBeUndefined();
    expect(wheresOf("no_tenant", map, owner.scope, owner)).toBeUndefined();
    expect(wheresOf("agboss_pause_notices", map, owner.scope, owner)).toEqual([
      {
        sql: "(tenant_id, pause_id) IN (SELECT tenant_id, pause_id FROM agboss_pauses WHERE tenant_id = $1 AND (owner = $2))",
        values: ["acme", "ann"],
      },
    ]);
  });
});

describe("wheresOf, a child and its parent", () => {
  const collection = (keys: Partial<Record<DataKey, string>>) => ({
    erasure: ErasureAction.Delete,
    keys,
    columns: { tenant_id: DataKind.None },
  });
  const owner = {
    scope: { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "ann" },
    roots: [],
    executions: [],
    threads: [],
  } as const satisfies Reach;

  it("a child whose parent the map does not have, or whose parent the scope cannot reach, is reached by its own keys alone", () => {
    const own = collection({ [DataKey.Tenant]: "tenant_id", [DataKey.Owner]: "owner_id" });
    const noParent: DataMap = { collections: { agboss_pause_notices: own } };
    const unreachable: DataMap = {
      collections: {
        agboss_pause_notices: own,
        agboss_pauses: collection({ [DataKey.Tenant]: "tenant_id" }),
      },
    };
    const lone: DataMap = {
      collections: {
        agboss_pause_notices: collection({ [DataKey.Tenant]: "tenant_id" }),
        agboss_pauses: collection({ [DataKey.Tenant]: "tenant_id" }),
      },
    };

    const expected = [{ sql: "tenant_id = $1 AND (owner_id = $2)", values: ["acme", "ann"] }];
    expect(wheresOf("agboss_pause_notices", noParent, owner.scope, owner)).toEqual(expected);
    expect(wheresOf("agboss_pause_notices", unreachable, owner.scope, owner)).toEqual(expected);
    expect(wheresOf("agboss_pause_notices", lone, owner.scope, owner)).toBeUndefined();
  });
});
