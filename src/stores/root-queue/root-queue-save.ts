import type { EnqueueRootOutcome, QueuedRootExecution } from "@agboss/core";
import type pg from "pg";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf } from "../../connection/query.js";
import { inPoolTransaction } from "../../connection/transaction.js";
import { heldErased, SHARE_LOCK } from "../tree-fence.js";
import { INSERT, rootOf, valuesOf } from "./root-queue-rows.js";

/**
 * Saving a root into `agboss_root_execution_queue` (agbossjs/agboss#1614): the erasure, replay and business-key checks and
 * the insert, in one transaction. Two instances queueing one business key are ordered by an advisory lock on the key (the
 * unique index would refuse the second with an error, never a replay); two queueing one id by `ON CONFLICT DO NOTHING`.
 */

const ErasedRow = z.object({ is_erased: z.boolean() });

/** The lock that orders the writers of one business key (a constant of its own, so the mutation shard drops it). */
const LOCK_KEY = "SELECT pg_advisory_xact_lock(hashtextextended($1, 1614))";

/**
 * Whether the tree of a root already queued was erased: its fence row says so. The row, when there is one, is share-locked to
 * the end of the transaction. None is seeded: nothing of that root is written here, and its key may be held by a writer
 * waiting for the business key this transaction holds.
 */
async function isErased(client: pg.PoolClient, stored: QueuedRootExecution): Promise<boolean> {
  const row = await firstRowOf(
    client,
    `SELECT erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
     WHERE tenant_id = $1 AND root_execution_id = $2 ${SHARE_LOCK}`,
    [stored.tenantId, stored.executionId],
  );
  return row !== undefined && ErasedRow.parse(row).is_erased;
}

/** The business keys of the root, in one order whoever asks: the current secret's digest and, in a rotation, the previous one's. */
const keysOf = (root: QueuedRootExecution): readonly string[] =>
  [...new Set([root.idempotencyKeyDigest, root.previousKeyDigest])]
    .filter((digest): digest is string => digest !== undefined)
    .sort();

/** The root queued under this id, if any: an enqueue again of it replays it. */
async function sameRoot(
  client: pg.PoolClient,
  root: Pick<QueuedRootExecution, "tenantId" | "executionId">,
): Promise<QueuedRootExecution | undefined> {
  const row = await firstRowOf(
    client,
    "SELECT * FROM agboss_root_execution_queue WHERE tenant_id = $1 AND execution_id = $2",
    [root.tenantId, root.executionId],
  );
  return row === undefined ? undefined : rootOf(row);
}

/** The business key of a row that ran out, cleared: it replays nothing, and the key is free again. */
async function cleared(client: pg.PoolClient, stored: QueuedRootExecution): Promise<void> {
  await changesOf(
    client,
    `UPDATE agboss_root_execution_queue SET idempotency_key_digest = NULL, fingerprint = NULL,
       idempotency_expires_at = NULL WHERE tenant_id = $1 AND execution_id = $2`,
    [stored.tenantId, stored.executionId],
  );
}

/** Whether `stored` was queued for the very input of `root`: its fingerprint is either of the new row's. */
const isSameInput = (stored: QueuedRootExecution, root: QueuedRootExecution): boolean =>
  stored.fingerprint !== undefined &&
  (stored.fingerprint === root.fingerprint || stored.fingerprint === root.previousFingerprint);

/** What a live business key of a stored row says of the new root, `undefined` when none is live. */
async function keyedOutcome(
  client: pg.PoolClient,
  root: QueuedRootExecution,
  now: Date,
): Promise<EnqueueRootOutcome | undefined> {
  const found = await rowsOf(
    client,
    `SELECT * FROM agboss_root_execution_queue WHERE tenant_id = $1 AND idempotency_key_digest = ANY($2::text[])
     ORDER BY execution_id COLLATE "C"`,
    [root.tenantId, keysOf(root)],
  );
  for (const row of found) {
    const stored = rootOf(row);
    const until = stored.idempotencyExpiresAt;
    if (until instanceof Date && until.getTime() <= now.getTime()) {
      await cleared(client, stored);
      continue;
    }
    // an erased root's row — tombstoned, or its tree's fence already erased — is refused, never replayed
    if (stored.erased === true || (await isErased(client, stored))) return { kind: "erased" };
    return isSameInput(stored, root) ? { kind: "replayed", row: stored } : { kind: "conflict" };
  }
  return undefined;
}

/** Saves `root` as `Queued` unless its tree was erased or it is a replay; in the caller's transaction. */
async function savedIn(
  client: pg.PoolClient,
  root: QueuedRootExecution,
  now: Date,
): Promise<EnqueueRootOutcome> {
  // held to the commit, fence row or none: an erasure is either read here, or waits for the insert and then erases it
  if (await heldErased(client, { tenantId: root.tenantId, rootExecutionId: root.executionId }))
    return { kind: "erased" };
  for (const key of keysOf(root))
    await firstRowOf(client, LOCK_KEY, [JSON.stringify(["root-key", root.tenantId, key])]);
  const same = await sameRoot(client, root);
  if (same !== undefined)
    return same.erased === true ? { kind: "erased" } : { kind: "replayed", row: same };
  const outcome = await keyedOutcome(client, root, now);
  if (outcome !== undefined) return outcome;
  const inserted = await firstRowOf(client, INSERT, valuesOf(root));
  if (inserted !== undefined) return { kind: "enqueued", row: rootOf(inserted) };
  // another instance queued this very id between the look and the insert: its row is the replay
  const raced = await sameRoot(client, root);
  return raced?.erased === true || raced === undefined
    ? { kind: "erased" }
    : { kind: "replayed", row: raced };
}

/** `enqueue`: the decision and the insert in one transaction, at the `Clock`'s `now`. */
export const savedRoot = (
  pool: pg.Pool,
  root: QueuedRootExecution,
  now: Date,
): Promise<EnqueueRootOutcome> => inPoolTransaction(pool, (client) => savedIn(client, root, now));
