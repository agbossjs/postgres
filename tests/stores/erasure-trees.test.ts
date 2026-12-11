import { ErasureKind } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { inPoolTransaction } from "../../src/connection/transaction.js";
import { EXECUTION_LEASE_DATA_MAP } from "../../src/stores/data-maps/lease-maps.js";
import { erasedByMap } from "../../src/stores/erasure/erase-by-map.js";
import { markedErased, scopedTrees } from "../../src/stores/erasure/erasure-trees.js";
import { onSchema, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * The trees an erasure's scope reaches and the mark that a tree was erased (agbossjs/agboss#1471): a tenant's trees are
 * its fence rows and the roots no fence row names, an owner's and a thread's only their fence rows', each page by root id in
 * byte order, the keys and flags as the rows carry them; the mark is set once and keeps the keys a row has.
 */
const database = testDatabase();
const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await onSchema(database.url(), text, values)).rows as Record<string, unknown>[];

const fence = (
  tenant: string,
  root: string,
  fields: { owner?: string; thread?: string; cancelled?: boolean; erased?: boolean } = {},
) =>
  sql(
    `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id, cancel_requested_at, erased_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END, CASE WHEN $6::boolean THEN now() END)`,
    [
      tenant,
      root,
      fields.owner ?? null,
      fields.thread ?? null,
      fields.cancelled ?? false,
      fields.erased ?? false,
    ],
  );
const execution = (tenant: string, id: string, root: string) =>
  sql(
    "INSERT INTO agboss_execution_ids (execution_id, tenant_id, root_execution_id) VALUES ($1, $2, $3)",
    [`${tenant}/${id}`, tenant, root],
  );

const seed = async (tenant: string) => {
  await fence(tenant, "r1", { owner: "ann", thread: "t1", cancelled: true });
  await fence(tenant, "r2", { owner: "ann" });
  await fence(tenant, "r3", { owner: "bob", thread: "t3" });
  await fence(tenant, "r4", { thread: "t1", erased: true });
  await fence(tenant, "B-upper");
  await execution(tenant, "r1", "r1");
  await execution(tenant, "r1-child", "r1");
  await execution(tenant, "r5", "r5");
  await execution(tenant, "r5-child", "r5");
};
const pageOf = (tenant: string, scope: object, limit: number, after?: string) =>
  scopedTrees(connectionTo(database.url()).pool, { tenantId: tenant, ...scope } as never, {
    limit,
    after,
  });

describe("scopedTrees", () => {
  it("a tenant's trees are its fence rows and the roots no fence row names, each once, in byte order", async () => {
    await seed("tr-1");
    await fence("tr-other", "r9", { owner: "ann" });

    const page = await pageOf("tr-1", { kind: ErasureKind.Tenant }, 20);

    expect(page.items).toEqual([
      { tenantId: "tr-1", rootExecutionId: "B-upper", isCancelRequested: false, isErased: false },
      {
        tenantId: "tr-1",
        rootExecutionId: "r1",
        ownerId: "ann",
        threadId: "t1",
        isCancelRequested: true,
        isErased: false,
      },
      {
        tenantId: "tr-1",
        rootExecutionId: "r2",
        ownerId: "ann",
        isCancelRequested: false,
        isErased: false,
      },
      {
        tenantId: "tr-1",
        rootExecutionId: "r3",
        ownerId: "bob",
        threadId: "t3",
        isCancelRequested: false,
        isErased: false,
      },
      {
        tenantId: "tr-1",
        rootExecutionId: "r4",
        threadId: "t1",
        isCancelRequested: false,
        isErased: true,
      },
      { tenantId: "tr-1", rootExecutionId: "r5", isCancelRequested: false, isErased: false },
    ]);
    expect(page).not.toHaveProperty("next");
  });

  it("an owner's and a thread's trees are their fence rows' only, of that tenant", async () => {
    await seed("tr-2");
    await fence("tr-2b", "r7", { owner: "ann", thread: "t1" });

    const owner = await pageOf("tr-2", { kind: ErasureKind.Owner, ownerId: "ann" }, 20);
    const thread = await pageOf("tr-2", { kind: ErasureKind.Thread, threadId: "t1" }, 20);

    expect(owner.items.map((tree) => tree.rootExecutionId)).toEqual(["r1", "r2"]);
    expect(thread.items.map((tree) => tree.rootExecutionId)).toEqual(["r1", "r4"]);
  });

  it("a page of no tree has none and names no next", async () => {
    await seed("tr-4");

    const page = await pageOf("tr-4", { kind: ErasureKind.Tenant }, 0);

    expect(page.items).toEqual([]);
    expect(page).not.toHaveProperty("next");
  });

  it("pages by the root after the cursor: a full page names the next, the last page and an exact one name none", async () => {
    await seed("tr-3");
    const tenant = { kind: ErasureKind.Tenant };

    const first = await pageOf("tr-3", tenant, 2);
    const second = await pageOf("tr-3", tenant, 2, first.next);
    const third = await pageOf("tr-3", tenant, 2, second.next);
    const exact = await pageOf("tr-3", tenant, 6);

    expect(first.items.map((tree) => tree.rootExecutionId)).toEqual(["B-upper", "r1"]);
    expect(first.next).toBe("r1");
    expect(second.items.map((tree) => tree.rootExecutionId)).toEqual(["r2", "r3"]);
    expect(second.next).toBe("r3");
    expect(third.items.map((tree) => tree.rootExecutionId)).toEqual(["r4", "r5"]);
    expect(third).not.toHaveProperty("next");
    expect(exact.items).toHaveLength(6);
    expect(exact).not.toHaveProperty("next");
    expect((await pageOf("tr-3", tenant, 5)).next).toBe("r4");
  });
});

describe("markedErased", () => {
  const mark = (tree: Parameters<typeof markedErased>[1]) =>
    inPoolTransaction(connectionTo(database.url()).pool, (client) => markedErased(client, tree));
  const rowOf = async (tenant: string, root: string) =>
    (
      await sql(
        "SELECT erased_at IS NOT NULL AS is_erased, owner_id, thread_id, external_pause_reason FROM agboss_tree_fences WHERE tenant_id = $1 AND root_execution_id = $2",
        [tenant, root],
      )
    )[0];

  it("a tree with no row gets one, with the keys it was started for, and is marked once", async () => {
    expect(
      await mark({ tenantId: "mk-1", rootExecutionId: "r", ownerId: "ann", threadId: "t" }),
    ).toBe(true);
    expect(await rowOf("mk-1", "r")).toEqual({
      is_erased: true,
      owner_id: "ann",
      thread_id: "t",
      external_pause_reason: null,
    });
    expect(await mark({ tenantId: "mk-1", rootExecutionId: "r" })).toBe(false);
    await mark({ tenantId: "mk-1", rootExecutionId: "keyless" });
    expect(await rowOf("mk-1", "keyless")).toMatchObject({ owner_id: null, thread_id: null });
  });

  it("keeps the keys a row has, fills the ones it lacks, and clears the pause's free-text reason", async () => {
    await fence("mk-2", "kept", { owner: "ann" });
    await sql(
      "UPDATE agboss_tree_fences SET external_pause_reason = 'a secret' WHERE tenant_id = 'mk-2'",
    );

    await mark({ tenantId: "mk-2", rootExecutionId: "kept", ownerId: "other", threadId: "t-new" });

    expect(await rowOf("mk-2", "kept")).toEqual({
      is_erased: true,
      owner_id: "ann",
      thread_id: "t-new",
      external_pause_reason: null,
    });
  });
});

describe("an erasure asked again", () => {
  const pool = () => connectionTo(database.url()).pool;
  const mark = (tree: Parameters<typeof markedErased>[1]) =>
    inPoolTransaction(pool(), (client) => markedErased(client, tree));
  const erase = (tenantId: string) =>
    erasedByMap(pool(), EXECUTION_LEASE_DATA_MAP, { kind: ErasureKind.Tenant, tenantId });
  /** Each fence row of the tenant by its root, with the transaction that last wrote it (`xmin`): a rewrite moves it. */
  const versionsOf = async (tenant: string) =>
    sql(
      "SELECT root_execution_id, xmin::text AS version FROM agboss_tree_fences WHERE tenant_id = $1 ORDER BY root_execution_id",
      [tenant],
    );

  it("rewrites no fence row it already marked and cleared: neither the mark nor the clear writes a tuple, and the clear counts none", async () => {
    await fence("ag-1", "r1", { owner: "ann", thread: "t1" });
    await fence("ag-1", "r2");
    await sql(
      "UPDATE agboss_tree_fences SET external_pause_reason = 'a secret' WHERE tenant_id = 'ag-1'",
    );
    const trees = [
      { tenantId: "ag-1", rootExecutionId: "r1", ownerId: "ann", threadId: "t1" },
      { tenantId: "ag-1", rootExecutionId: "r2" },
    ];
    for (const tree of trees) await mark(tree);
    expect((await erase("ag-1")).cleared).toEqual({ agboss_tree_fences: 0 });
    await sql(
      "UPDATE agboss_tree_fences SET external_pause_reason = 'set again' WHERE tenant_id = 'ag-1' AND root_execution_id = 'r2'",
    );
    expect((await erase("ag-1")).cleared, "only the row with a reason to clear").toEqual({
      agboss_tree_fences: 1,
    });
    const before = await versionsOf("ag-1");

    for (const tree of trees) expect(await mark(tree)).toBe(false);
    const again = await erase("ag-1");

    expect(again.cleared).toEqual({ agboss_tree_fences: 0 });
    expect(await versionsOf("ag-1"), "no fence row was rewritten").toEqual(before);
  });

  it("still fills a key an erased row lacks and still clears a reason set on it since, each on its own", async () => {
    await fence("ag-2", "r", { erased: true });
    const rowOf = async () =>
      (
        await sql(
          "SELECT owner_id, thread_id, external_pause_reason FROM agboss_tree_fences WHERE tenant_id = 'ag-2'",
        )
      )[0];

    await mark({ tenantId: "ag-2", rootExecutionId: "r", ownerId: "ann" });
    expect(await rowOf()).toEqual({
      owner_id: "ann",
      thread_id: null,
      external_pause_reason: null,
    });
    await mark({ tenantId: "ag-2", rootExecutionId: "r", ownerId: "ann", threadId: "t" });
    expect(await rowOf()).toEqual({ owner_id: "ann", thread_id: "t", external_pause_reason: null });
    await sql(
      "UPDATE agboss_tree_fences SET external_pause_reason = 'late' WHERE tenant_id = 'ag-2'",
    );
    await mark({ tenantId: "ag-2", rootExecutionId: "r", ownerId: "ann", threadId: "t" });
    expect(await rowOf()).toEqual({ owner_id: "ann", thread_id: "t", external_pause_reason: null });
  });
});
