import { InterruptMode, type NewStatusTransition } from "@agboss/core";
import {
  cancelFencedOf,
  cancelTreeOf,
  erasedFencedOf,
  pauseFencedOf,
  stopFencedOf,
  type CancelFencedKey,
  type EffectKey,
} from "@agboss/core/stores";
import { z } from "zod";
import type { PoolClient } from "pg";
import { changesOf, firstRowOf } from "../connection/query.js";
import { appendStatus } from "./status-log.js";
import { storeNow } from "./store-time.js";
import {
  refusedIfErased,
  ROOT_TOKEN,
  seededLiveFence,
  seedFence,
  SHARE_LOCK,
  WRITE_LOCK,
  type Tree,
} from "./tree-fence.js";

/**
 * The cancel as a fence on PostgreSQL (agbossjs/agboss#909, #1117, #1336): a tree's durable cancel request is
 * `cancel_requested_at` on the tree's fence row (`agboss_tree_fences`) — keyed by the tree's root, never by a child's
 * lease — set once and never cleared: no retention, release, retire, take or takeover lifts it.
 *
 * The fence is that row's lock. `requestCancel` locks the row `FOR UPDATE`, which waits for every share lock on it; a
 * fenced write reads the row ONCE after its lease and key checks, `FOR SHARE`, so it either holds the lock before the
 * cancel (the cancel then answers after the write's transaction ends) or reads the committed mark (`READ COMMITTED`
 * re-reads the row after waiting for the cancel's lock). A child's key reads its root's row; the row is seeded when
 * there is none, so there is always a row to lock. Lock order: the child's lease row, the effect marks, the fence row;
 * the root lease's token a child's pause check needs is read by a plain unlocked `SELECT`, never locked.
 */

const MARK = `UPDATE agboss_tree_fences SET
    cancel_requested_at = COALESCE(cancel_requested_at, ${storeNow(3)})
  WHERE tenant_id = $1 AND root_execution_id = $2`;

/** Whether the mark is already set, with the row locked: two concurrent cancels act in turn and the second sees the first. */
const LOCK_FOR_CANCEL = `SELECT cancel_requested_at IS NOT NULL AS is_marked FROM agboss_tree_fences
  WHERE tenant_id = $1 AND root_execution_id = $2 ${WRITE_LOCK}`;

const MarkedRow = z.object({ is_marked: z.boolean() });

/** Seeds the tree's fence row when there is none (the name the mark writers have always used). */
export const seedTreeRow = seedFence;

/**
 * The guards of a bound cancel (agbossjs/agboss#1552), each a constant of its own so the mutation shard drops it: the
 * tree is held, no lift is latched, and its hold is the epoch the caller saw (`hold_epoch` is never reset, so the epoch
 * alone would also match a tree already lifted).
 */
const HELD = "AND hold_reason IS NOT NULL";
const UNLIFTED = "AND lift_at IS NULL";
const AT_EPOCH = "AND hold_epoch = $3::numeric";

/**
 * The row of a bound cancel, locked only while it holds the tree at the epoch: under `READ COMMITTED` a row another
 * transaction changes (a lift latched, a hold cleared or raised again) is waited for and its guards read again on the
 * committed version, so the decision is the one under the row's lock. No row: the tree is not held.
 */
const LOCK_HELD_AT = `SELECT cancel_requested_at IS NOT NULL AS is_marked FROM agboss_tree_fences
  WHERE tenant_id = $1 AND root_execution_id = $2 ${HELD} ${UNLIFTED} ${AT_EPOCH} ${WRITE_LOCK}`;

/** What a cancel writes, and the hold epoch it is bound to (agbossjs/agboss#1552), if any. */
interface CancelWrite {
  readonly now: Date | null;
  readonly at: Date;
  readonly transition?: NewStatusTransition | undefined;
  readonly expectedHoldEpoch?: number | undefined;
}

/** The locked row's mark: seeded first for a plain cancel; for a bound one never seeded, `undefined` when not held at the epoch. */
async function lockedForCancel(client: PoolClient, tree: Tree, write: CancelWrite) {
  const key = [tree.tenantId, tree.rootExecutionId];
  const epoch = write.expectedHoldEpoch;
  if (epoch !== undefined) {
    // an erased tree refused first (#1604), its row locked; a bound cancel never seeds
    await refusedIfErased(client, tree, "requestCancel");
    const row = await firstRowOf(client, LOCK_HELD_AT, [...key, epoch]);
    return row === undefined ? undefined : MarkedRow.parse(row);
  }
  await seededLiveFence(client, tree, "requestCancel");
  return MarkedRow.parse(await firstRowOf(client, LOCK_FOR_CANCEL, key));
}

/**
 * Marks the tree's cancel in the caller's transaction: once — a repeat changes nothing. Bound to a hold epoch, only while
 * the row holds the tree at it with no lift latched; otherwise `false` and nothing written — no seed, no mark, no history.
 */
export async function markCancel(
  client: PoolClient,
  tree: Tree,
  write: CancelWrite,
): Promise<boolean> {
  const locked = await lockedForCancel(client, tree, write);
  if (locked === undefined) return false;
  await changesOf(client, MARK, [tree.tenantId, tree.rootExecutionId, write.now]);
  // the mark and its history row are one transaction (#1341d), written only when this call set it
  if (write.transition !== undefined && !locked.is_marked)
    await appendStatus(client, write.transition, write.at);
  return true;
}

/** The one read of a fenced write: the marks, the erasure and, for a child's key, the root lease's token (unlocked). */
const FIND = `SELECT cancel_requested_at IS NOT NULL AS is_cancelled, stop_mode, fenced_through_token,
    erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
  WHERE tenant_id = $1 AND root_execution_id = $2 ${SHARE_LOCK}`;

const FenceRow = z.object({
  is_cancelled: z.boolean(),
  stop_mode: z.string().nullable(),
  fenced_through_token: z.number().nullable(),
  is_erased: z.boolean(),
});

const RootToken = z.object({ token: z.number() });

/** The root lease's token, read without a lock; 0 when the root has no lease row yet. */
async function rootTokenOf(client: PoolClient, tree: Tree): Promise<number> {
  const row = await firstRowOf(client, `SELECT ${ROOT_TOKEN} AS token`, [
    tree.tenantId,
    tree.rootExecutionId,
  ]);
  return RootToken.parse(row).token;
}

/**
 * The tree's fences of a fenced write, in its transaction, after the lease and the mark and — for an effect — the key's
 * lookup, all from the tree's fence row (read `FOR SHARE`, once, so a child's key is checked against its root): an
 * erased tree (phase 2 of an erasure) → `EffectErasedError`'s family (`erasedFencedOf`); a pause fenced the root lease
 * through a token (#1341c) — a write of the root's lease at or below it is stale, and so is a child's while the root's
 * current token is the fenced one → `ExecutionPauseFencedError` (`pauseFencedOf`); an `Immediate` stop with no cancel
 * (#1341b) → `ExecutionStopFencedError`; a cancel request and a key that is not an undo's → `ExecutionError.CancelFenced`.
 * Nothing written or sent.
 */
export async function checkCancel(client: PoolClient, key: EffectKey): Promise<void> {
  const tree = cancelTreeOf(key);
  await seedFence(client, tree);
  const row = FenceRow.parse(await firstRowOf(client, FIND, [tree.tenantId, tree.rootExecutionId]));
  if (row.is_erased) throw erasedFencedOf(key);
  const fenced = row.fenced_through_token;
  if (fenced !== null && (await isStale(client, key, tree, fenced))) throw pauseFencedOf(key);
  if (!row.is_cancelled && row.stop_mode === InterruptMode.Immediate) throw stopFencedOf(key);
  if (key.isCompensation === true) return;
  if (row.is_cancelled) throw cancelFencedOf(key);
}

/** Whether the key's write is below the pause's fence: the root's own by its token, a child's by the root's current one. */
async function isStale(
  client: PoolClient,
  key: EffectKey,
  tree: Tree,
  fenced: number,
): Promise<boolean> {
  if (key.leaseExecutionId === tree.rootExecutionId) return key.token <= fenced;
  return fenced >= (await rootTokenOf(client, tree));
}

const ERASED = `SELECT erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
  WHERE tenant_id = $1 AND root_execution_id = $2 ${SHARE_LOCK}`;

const ErasedRow = z.object({ is_erased: z.boolean() });

/**
 * The erasure fence alone, for a write that stores a payload but is no new send (an outbound call's result or failure,
 * agbossjs/agboss#1471, D25): the tree's fence row is seeded, then read `FOR SHARE`, in the write's own transaction, so a
 * phase 2 that marks the tree erased either waits for the write or is read by it; an erased tree refuses the write.
 */
export async function checkNotErased(client: PoolClient, key: EffectKey): Promise<void> {
  await refuseErasedTree(client, cancelTreeOf(key), key);
}

/**
 * The same read for a write that has no effect key (a checkpoint, a pending write): the refusal is the one the core's
 * stores give, `scopeKey` "write", the tree's root as its lease, naming the writer and never a value.
 */
export function checkTreeNotErased(client: PoolClient, tree: Tree, writer: string): Promise<void> {
  return refuseErasedTree(client, tree, {
    scopeKey: "write",
    tenantId: tree.tenantId,
    leaseExecutionId: tree.rootExecutionId,
    rootExecutionId: tree.rootExecutionId,
    token: 0,
    name: writer,
  });
}

async function refuseErasedTree(
  client: PoolClient,
  tree: Tree,
  refusal: CancelFencedKey,
): Promise<void> {
  await seedFence(client, tree);
  // the fence row was seeded above: it is there to be read
  const row = await firstRowOf(client, ERASED, [tree.tenantId, tree.rootExecutionId]);
  if (ErasedRow.parse(row).is_erased) throw erasedFencedOf(refusal);
}
