import type { RunnableConfig } from "@langchain/core/runnables";

/**
 * The tree a checkpoint row belongs to (agbossjs/agboss#1321d): the framework names it in the
 * config's `configurable.root_execution_id`, and the saver stores it on the row (`root_id`) so a
 * tree's checkpoints are deleted by it, never by a range or a prefix of thread ids. Pure functions
 * of the configs and the statements that store the root: what the saver's writes are made of.
 */

/** The configurable key naming a thread's tree: the root execution id, written with every row. */
export const ROOT_EXECUTION_ID_KEY = "root_execution_id";

/** The checkpoint id a config names (`undefined`: none, or a config with no `configurable`). */
export const checkpointIdOf = (config: RunnableConfig): unknown =>
  config.configurable?.checkpoint_id;

/**
 * The config a `put` answers, with the tree's root the given config named: the next `put` is given
 * this config (LangGraph chains them), and a child checkpoint written without its root would be
 * given the thread id's first segment by the table's trigger — another tree's root for a thread
 * whose id merely looks like a child's.
 */
export function withRoot(written: RunnableConfig, given: RunnableConfig): RunnableConfig {
  const root: unknown = given.configurable?.[ROOT_EXECUTION_ID_KEY];
  if (typeof root !== "string" || root === "") return written;
  return { ...written, configurable: { ...written.configurable, [ROOT_EXECUTION_ID_KEY]: root } };
}

/** The key of the row a root is stored on, and the root: from the config the row was written under. */
export interface RootedRow {
  readonly root: string;
  readonly threadId: string;
  readonly namespace: unknown;
  readonly checkpointId: string;
}

/**
 * A row whose stored root is already the one to store is neither written nor locked: the table's
 * trigger stores the thread id's first segment at insert, which is the config's root for every
 * thread but a remote child's, so the statements below change — and lock — nothing on the common
 * path. Many tasks of one super-step write their pending writes at once (a fan-out of 80 children
 * joining after a recovery): rewriting every row each time made their statements wait on one
 * another for no change (agbossjs/agboss#1321). A constant of its own, so the mutation shard drops it.
 */
const NOT_ROOTED = "AND root_id IS DISTINCT FROM $1::text";

/** Stores the root on the checkpoint row a `put` wrote: one row, by its primary key. */
export const ROOT_CHECKPOINT = `UPDATE checkpoints SET root_id = $1::text
  WHERE thread_id = $2 AND checkpoint_ns = $3 AND checkpoint_id = $4 ${NOT_ROOTED}`;

/**
 * The pending writes of the one task a `putWrites` wrote (`$5`), never the other tasks' rows of the
 * checkpoint: two tasks' statements then touch disjoint rows. Before it, every task's statement
 * rewrote every pending write of the checkpoint, and two such multi-row `UPDATE`s, each visiting the
 * rows in the order of its own scan, deadlocked (40P01, agbossjs/agboss#1321: example 14's batch
 * failed in its recovery). A constant of its own, so the mutation shard drops it.
 */
const OF_TASK = "AND task_id = $5";

/**
 * The rows are locked first, in the primary key's order (`idx` within the task), so two statements
 * on one task's rows — a task written again by its next holder — wait for one another and never
 * deadlock. A constant of its own, so the mutation shard drops it.
 */
const IN_KEY_ORDER = "ORDER BY idx FOR UPDATE";

/** Stores the root on the pending writes of the task `putWrites` wrote, locked in key order. */
export const ROOT_WRITES = `WITH due AS MATERIALIZED (
    SELECT idx FROM checkpoint_writes
    WHERE thread_id = $2 AND checkpoint_ns = $3 AND checkpoint_id = $4 ${OF_TASK} ${NOT_ROOTED}
    ${IN_KEY_ORDER}
  )
  UPDATE checkpoint_writes AS w SET root_id = $1::text FROM due
  WHERE w.thread_id = $2 AND w.checkpoint_ns = $3 AND w.checkpoint_id = $4 AND w.task_id = $5
    AND w.idx = due.idx`;

/** The root to store on the row `checkpointId` of `config`'s thread; `undefined` when the config names no root, no thread or the row has no id. */
export function rootedRowOf(config: RunnableConfig, checkpointId: unknown): RootedRow | undefined {
  const configurable: unknown = config.configurable;
  if (typeof configurable !== "object" || configurable === null) return undefined;
  const root: unknown = Reflect.get(configurable, ROOT_EXECUTION_ID_KEY);
  const threadId: unknown = Reflect.get(configurable, "thread_id");
  if (typeof root !== "string" || root === "" || typeof threadId !== "string") return undefined;
  if (typeof checkpointId !== "string") return undefined;
  const namespace: unknown = Reflect.get(configurable, "checkpoint_ns") ?? "";
  return { root, threadId, namespace, checkpointId };
}
