import { erasedFencedOf, type ExecutionTree } from "@agboss/core/stores";
import { z } from "zod";
import type { PoolClient } from "pg";
import { changesOf, firstRowOf } from "../connection/query.js";

/**
 * The fence row of a tree (`agboss_tree_fences`, agbossjs/agboss#1336): its seed, its locked read and the
 * inheritance of the fence by a lease taken back. Everything that writes a mark seeds the row first (so the
 * locking read that follows always locks a row: `FOR UPDATE` of a row that is not there yet locks nothing, and two
 * concurrent first writes would both read "no mark"), then locks it, then writes. The lock order of a transaction that
 * takes more than one: the child's lease row, `agboss_fenced_effect_marks`, this row, the thread's lock; the root
 * lease's token is read by a plain unlocked `SELECT`, never locked from here.
 */

export type Tree = Pick<ExecutionTree, "tenantId" | "rootExecutionId">;

/** The tree's row is the root's own: no other unique key is ignored by the seed. A constant of its own, so the mutation shard drops it. */
const ROOT_KEY = "(tenant_id, root_execution_id)";

const SEED = `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id)
  VALUES ($1, $2) ON CONFLICT ${ROOT_KEY} DO NOTHING`;

/** Seeds the tree's fence row when there is none. */
export async function seedFence(client: PoolClient, tree: Tree): Promise<void> {
  await changesOf(client, SEED, [tree.tenantId, tree.rootExecutionId]);
}

/**
 * The write lock of a mark, and the share lock of a fenced write's read: a constant of its own, so the mutation shard
 * drops each (agbossjs/agboss#1302).
 */
export const WRITE_LOCK = "FOR UPDATE";
export const SHARE_LOCK = "FOR SHARE";

/**
 * The root lease's current token, read by a plain `SELECT` that takes no lock (a pause or a hold fences the root's
 * token as it is when the write runs; a lease taken meanwhile inherits the fence itself, `inheritFence`).
 */
export const ROOT_TOKEN = `COALESCE((SELECT l.token FROM agboss_execution_leases l
  WHERE l.tenant_id = $1 AND l.root_execution_id = $2), 0)`;

const LOCK_FOR_INHERIT = `SELECT 1 FROM agboss_tree_fences WHERE tenant_id = $1 AND root_execution_id = $2 ${WRITE_LOCK}`;

/**
 * A lease taken back at `token` (`reclaim`, a cluster sync) under an `Immediate` pause or a framework hold inherits the
 * fence, in the lease's own transaction and after its row was written: the fence row is seeded and locked first — waiting for a
 * pause or a hold being written, whose read of the lease token may have been before this lease's commit — then read
 * again, so either that write saw this token, or this one sees that mark. The fence only rises.
 */
export async function inheritFence(client: PoolClient, tree: Tree, token: number): Promise<void> {
  // seeded first: a pause (or hold) whose own seed of the row is not committed yet is waited for here — without the
  // seed the lock below finds no row, the pause's token read predates this lease's commit, and the new token went unfenced
  await seedFence(client, tree);
  await firstRowOf(client, LOCK_FOR_INHERIT, [tree.tenantId, tree.rootExecutionId]);
  await changesOf(
    client,
    `UPDATE agboss_tree_fences SET fenced_through_token = GREATEST(COALESCE(fenced_through_token, 0), $3::integer)
     WHERE tenant_id = $1 AND root_execution_id = $2
       AND ((is_externally_paused AND external_pause_mode = 'immediate') OR hold_reason IS NOT NULL)`,
    [tree.tenantId, tree.rootExecutionId, token],
  );
}

/** Whether the row says erased, the row locked for the write that follows (`WRITE_LOCK`): no row is no erasure. */
const ERASED_LOCK = `SELECT erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
  WHERE tenant_id = $1 AND root_execution_id = $2 ${WRITE_LOCK}`;

const ErasedRow = z.object({ is_erased: z.boolean() });

/**
 * The tombstone of an erased tree (agbossjs/agboss#1604, #1471 decision 25): `writer`'s write of the tree's marks is refused
 * with `ExecutionError.Erased` — naming the tree and the writer, never a value, the refusal the core's stores give — when its
 * fence row says erased. The first thing of the write's transaction, the row locked `FOR UPDATE`: a `markErased` (which
 * locks the same row) either waits for the write, and clears what it wrote, or is read by it. Nothing is written before.
 */
export async function refusedIfErased(
  client: PoolClient,
  tree: Tree,
  writer: string,
): Promise<void> {
  const row = await firstRowOf(client, ERASED_LOCK, [tree.tenantId, tree.rootExecutionId]);
  if (row === undefined || !ErasedRow.parse(row).is_erased) return;
  throw erasedFencedOf({
    scopeKey: "write",
    tenantId: tree.tenantId,
    leaseExecutionId: tree.rootExecutionId,
    rootExecutionId: tree.rootExecutionId,
    token: 0,
    name: writer,
  });
}

/**
 * The row of a write that seeds it: seeded when there is none (a seed of a row `markErased` is inserting waits for it),
 * then locked and refused when erased — the seed writes nothing on an erased row, which always exists.
 */
export async function seededLiveFence(
  client: PoolClient,
  tree: Tree,
  writer: string,
): Promise<void> {
  await seedFence(client, tree);
  await refusedIfErased(client, tree, writer);
}
