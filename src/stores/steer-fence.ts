import type {
  ExecutionTree,
  PendingSteer,
  SteerClaim,
  SteerRecorded,
  SteerRecording,
} from "@agboss/core";
import type { PoolClient } from "pg";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../connection/query.js";
import { escapedJsonOf } from "./nul-escape.js";
import {
  assertSteerable,
  claimedSteerOf,
  pendingSteerOfRow,
  steerStatusRowOf,
} from "./steer-rules.js";
import { isStartBlocked } from "./erasure/erasure-claim.js";
import { lockedForClaim } from "./erasure/erasure-jobs.js";
import { appendStatus, lastStatusOf, lockedThread } from "./status-log.js";
import { refusedIfErased, seedFence, WRITE_LOCK, type Tree } from "./tree-fence.js";

/**
 * A tree's pending directive on PostgreSQL (agbossjs/agboss#1529): the column `pending_steer` (`jsonb`, strings NUL-escaped,
 * no actor) of its row of `agboss_tree_fences` (migration 0002). Every write is one transaction: under the tenant's shared
 * erasure lock (an erasure opening waits for the steer, or the steer reads its block — as a claim of an execution id), the
 * fence row seeded when there is none, then locked `FOR UPDATE` — so a cancel, a stop, a hold or phase 2's `markErased`
 * (each locking the same row) either waits for the steer or is read by it — then, in agbossjs/agboss#1336 Decision 46's
 * lock order, the thread's history lock (`appendStatus`). A claim and a clear are compare-and-sets under the same row lock.
 */

const FenceRow = z.object({
  is_erased: z.boolean(),
  is_cancelled: z.boolean(),
  is_stopped: z.boolean(),
  is_held: z.boolean(),
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  pending_steer: z.unknown(),
});

/** The tree's row as a steer reads it; `lock` the row lock (none for a plain read). */
const fenceSql = (lock: string): string =>
  `SELECT erased_at IS NOT NULL AS is_erased, cancel_requested_at IS NOT NULL AS is_cancelled,
     stop_mode IS NOT NULL AS is_stopped, hold_reason IS NOT NULL AS is_held, owner_id, thread_id, pending_steer
   FROM agboss_tree_fences WHERE tenant_id = $1 AND root_execution_id = $2 ${lock}`;

const LOCKED_FENCE = fenceSql(WRITE_LOCK);
const READ_FENCE = fenceSql("");

async function fenceOf(database: Queryable, tree: Tree, sql: string) {
  const row = await firstRowOf(database, sql, [tree.tenantId, tree.rootExecutionId]);
  return row === undefined ? undefined : FenceRow.parse(row);
}

/** The directive, written over the row's (`NULL` clears it); the row is there and locked. */
const WRITE_STEER = `UPDATE agboss_tree_fences SET pending_steer = $3::jsonb
  WHERE tenant_id = $1 AND root_execution_id = $2`;

/**
 * The owner and thread the steer names, kept where the row has none (a seed row the steer made): an erasure by owner or
 * thread finds the tree by them, so its directive never outlives it. A row's own keys are never replaced.
 */
const KEEP_KEYS = `UPDATE agboss_tree_fences SET
    owner_id = COALESCE(owner_id, $3::text), thread_id = COALESCE(thread_id, $4::text)
  WHERE tenant_id = $1 AND root_execution_id = $2`;

const written = (client: PoolClient, tree: Tree, steer: PendingSteer | null): Promise<number> =>
  changesOf(client, WRITE_STEER, [
    tree.tenantId,
    tree.rootExecutionId,
    steer === null ? null : escapedJsonOf(steer),
  ]);

/** The tree's directive, claimed or not; `undefined` when it has none. */
export async function pendingSteerOn(
  database: Queryable,
  tree: ExecutionTree,
): Promise<PendingSteer | undefined> {
  return pendingSteerOfRow((await fenceOf(database, tree, READ_FENCE))?.pending_steer, tree);
}

/** `recordSteer` in the caller's transaction: its checks, its write and its status-history row; `at` the history row's time. */
export async function recordedSteer(
  client: PoolClient,
  tree: ExecutionTree,
  recording: SteerRecording,
  at: Date,
): Promise<SteerRecorded> {
  await lockedForClaim(client, tree.tenantId);
  await seedFence(client, tree);
  // seeded above: the locked read finds the row
  const row = FenceRow.parse(
    await firstRowOf(client, LOCKED_FENCE, [tree.tenantId, tree.rootExecutionId]),
  );
  await assertSteerable(tree, recording, row, (keys) => isStartBlocked(client, keys));
  const stored = pendingSteerOfRow(row.pending_steer, tree);
  await changesOf(client, KEEP_KEYS, [
    ...[tree.tenantId, tree.rootExecutionId],
    ...[recording.ownerId ?? null, recording.transition.threadId],
  ]);
  await written(client, tree, { ...recording.steer });
  // the thread's lock before its last row is read: the row a steer keeps is the status as it is (Decision 46's order)
  await lockedThread(client, recording.transition);
  const last = await lastStatusOf(client, recording.transition);
  await appendStatus(client, steerStatusRowOf(last, recording.transition), at);
  return { superseded: stored?.claimKey === undefined ? stored : undefined };
}

/** `claimSteer` in the caller's transaction: read under the row's lock, written only by the first claim. */
export async function claimedSteer(
  client: PoolClient,
  tree: ExecutionTree,
  steerId: string,
  claimKey: string,
): Promise<SteerClaim | undefined> {
  const row = await fenceOf(client, tree, LOCKED_FENCE);
  const claim = claimedSteerOf(pendingSteerOfRow(row?.pending_steer, tree), steerId, claimKey);
  if (claim?.isFirst === true) await written(client, tree, claim.steer);
  return claim;
}

/** `clearSteer` in the caller's transaction: the directive cleared only while it is still `steerId`. */
export async function clearedSteer(
  client: PoolClient,
  tree: ExecutionTree,
  steerId: string,
): Promise<PendingSteer | undefined> {
  // an erased tree's row takes no write but markErased's (#1604)
  await refusedIfErased(client, tree, "clearSteer");
  const row = await fenceOf(client, tree, LOCKED_FENCE);
  const stored = pendingSteerOfRow(row?.pending_steer, tree);
  if (stored?.steerId !== steerId) return undefined;
  await written(client, tree, null);
  return stored;
}
