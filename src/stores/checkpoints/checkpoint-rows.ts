import type {
  BaseCheckpointSaver,
  Checkpoint,
  CheckpointMetadata,
  CheckpointTuple,
} from "@langchain/langgraph-checkpoint";
import { z } from "zod";
import { rowsOf, type Queryable } from "../../connection/query.js";
import { configOf, type ListFilter } from "./checkpoint-keys.js";

/**
 * The rows of `PostgresCheckpointSaver` (agbossjs/agboss#1471, decision 61): `agboss_checkpoints` (one per checkpoint of a
 * thread and namespace, the parent's id kept) and `agboss_checkpoint_writes` (a task's pending writes of one
 * checkpoint), the values as `this.serde` dumps them with their type, inline as `bytea`. The statements are constants of
 * their own, so each clause a guarantee rests on is a mutant a test has to kill.
 */

/** What a checkpoint is read with (not the tree it belongs to, nor `step`, which only orders). */
const CHECKPOINT_COLUMNS = `thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id,
  checkpoint_type, checkpoint, metadata_type, metadata`;

/** The checkpoint of a key, or the newest id of the thread and namespace. */
export const GET_BY_ID = `SELECT ${CHECKPOINT_COLUMNS} FROM agboss_checkpoints
  WHERE thread_id = $1 AND checkpoint_ns = $2 AND checkpoint_id = $3`;
export const GET_LATEST = `SELECT ${CHECKPOINT_COLUMNS} FROM agboss_checkpoints
  WHERE thread_id = $1 AND checkpoint_ns = $2 ORDER BY checkpoint_id DESC LIMIT 1`;

/**
 * The checkpoint of a thread and namespace newest by LangGraph's step, then by the greatest id by code point (`COLLATE "C"`
 * columns, #1115): one walk of `agboss_checkpoints_latest_by_step`, no sort. The step is in the row `put` writes, so the
 * answer is never stale or half-written.
 */
export const GET_LATEST_BY_STEP = `SELECT ${CHECKPOINT_COLUMNS} FROM agboss_checkpoints
  WHERE thread_id = $1 AND checkpoint_ns = $2 ORDER BY step DESC, checkpoint_id DESC LIMIT 1`;

/** A task's pending writes of one checkpoint, in LangGraph's own order (task, then index). */
const WRITES_OF = `SELECT task_id, channel, value_type, value FROM agboss_checkpoint_writes
  WHERE thread_id = $1 AND checkpoint_ns = $2 AND checkpoint_id = $3 ORDER BY task_id, idx`;

/**
 * One checkpoint written or written again under its id: its bytes, parent, tree and step replace the stored ones. The
 * statement runs in the transaction that read the tree's `erased_at`.
 */
export const PUT_CHECKPOINT = `INSERT INTO agboss_checkpoints (tenant_id, root_execution_id, thread_id, checkpoint_ns,
    checkpoint_id, parent_checkpoint_id, checkpoint_type, checkpoint, metadata_type, metadata, step)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  ON CONFLICT (thread_id, checkpoint_ns, checkpoint_id) DO UPDATE SET
    tenant_id = EXCLUDED.tenant_id, root_execution_id = EXCLUDED.root_execution_id,
    parent_checkpoint_id = EXCLUDED.parent_checkpoint_id, checkpoint_type = EXCLUDED.checkpoint_type,
    checkpoint = EXCLUDED.checkpoint, metadata_type = EXCLUDED.metadata_type, metadata = EXCLUDED.metadata,
    step = EXCLUDED.step`;

const INSERT_WRITE = `INSERT INTO agboss_checkpoint_writes (tenant_id, root_execution_id, thread_id, checkpoint_ns,
    checkpoint_id, task_id, idx, channel, value_type, value)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  ON CONFLICT (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)`;

/**
 * A regular write is kept as first written, and the statement locks no row it leaves alone: a task written again (a
 * replay) never waits for the rows another holds (agbossjs/agboss#1321, #149). A constant of its own, so the mutation
 * shard drops it.
 */
export const PUT_REGULAR_WRITE = `${INSERT_WRITE} DO NOTHING`;

/**
 * A special write (an error, an interrupt, a resume) replaces its own row — the one the task's earlier write left at the
 * same fixed index. A constant of its own, so the mutation shard drops it.
 */
export const PUT_SPECIAL_WRITE = `${INSERT_WRITE} DO UPDATE SET
    channel = EXCLUDED.channel, value_type = EXCLUDED.value_type, value = EXCLUDED.value`;

/**
 * The tree's checkpoints and writes, deleted by the root alone or by the thread of that id, never by a range or a prefix of
 * thread ids (agbossjs/agboss#1321d): no id can reach another tree's rows.
 */
export const DELETE_WRITES = `DELETE FROM agboss_checkpoint_writes WHERE root_execution_id = $1 OR thread_id = $1`;
export const DELETE_CHECKPOINTS = `DELETE FROM agboss_checkpoints WHERE root_execution_id = $1 OR thread_id = $1`;

const Bytes = z.instanceof(Uint8Array);

const CheckpointRow = z.object({
  thread_id: z.string(),
  checkpoint_ns: z.string(),
  checkpoint_id: z.string(),
  parent_checkpoint_id: z.string().nullable(),
  checkpoint_type: z.string(),
  checkpoint: Bytes,
  metadata_type: z.string(),
  metadata: Bytes,
});
type CheckpointRow = z.infer<typeof CheckpointRow>;

const WriteRow = z.object({
  task_id: z.string(),
  channel: z.string(),
  value_type: z.string(),
  value: Bytes,
});

type PendingWrites = NonNullable<CheckpointTuple["pendingWrites"]>;

/** The `WHERE` of `list(config, { before })` and its parameters. */
export function listQueryOf(filter: ListFilter): {
  readonly sql: string;
  readonly values: string[];
} {
  const conditions: readonly (readonly [string, string | undefined])[] = [
    ["thread_id =", filter.threadId],
    ["checkpoint_ns =", filter.namespace],
    ["checkpoint_id =", filter.checkpointId],
    ["checkpoint_id <", filter.before],
  ];
  const used = conditions.flatMap(([sql, value]) => (value === undefined ? [] : [{ sql, value }]));
  const where = used.map((item, index) => `${item.sql} $${String(index + 1)}`).join(" AND ");
  return {
    sql: `SELECT ${CHECKPOINT_COLUMNS} FROM agboss_checkpoints ${where === "" ? "" : `WHERE ${where}`} ORDER BY checkpoint_id DESC`,
    values: used.map((item) => item.value),
  };
}

export const checkpointRowOf = (row: unknown): CheckpointRow => CheckpointRow.parse(row);

const LoadedCheckpoint = z.looseObject({
  v: z.number(),
  id: z.string(),
  ts: z.string(),
  channel_values: z.record(z.string(), z.unknown()),
  channel_versions: z.record(z.string(), z.union([z.number(), z.string()])),
  versions_seen: z.record(z.string(), z.record(z.string(), z.union([z.number(), z.string()]))),
});

const isCheckpoint = (value: unknown): value is Checkpoint =>
  LoadedCheckpoint.safeParse(value).success;

/** A loaded checkpoint, checked: what `put` dumped. */
function checkpointOf(loaded: unknown): Checkpoint {
  if (!isCheckpoint(loaded))
    throw new Error("PostgresCheckpointSaver: a stored checkpoint is not readable");
  return loaded;
}

const isMetadata = (value: unknown): value is CheckpointMetadata =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Loaded metadata, checked: an object. */
function metadataOf(loaded: unknown): CheckpointMetadata {
  if (!isMetadata(loaded))
    throw new Error("PostgresCheckpointSaver: stored metadata is not readable");
  return loaded;
}

/** A checkpoint's pending writes, read after its row. */
export async function pendingWritesOf(
  database: Queryable,
  serde: BaseCheckpointSaver["serde"],
  row: CheckpointRow,
): Promise<PendingWrites> {
  const found = await rowsOf(database, WRITES_OF, [
    row.thread_id,
    row.checkpoint_ns,
    row.checkpoint_id,
  ]);
  return Promise.all(
    found.map(async (stored): Promise<PendingWrites[number]> => {
      const write = WriteRow.parse(stored);
      return [write.task_id, write.channel, await serde.loadsTyped(write.value_type, write.value)];
    }),
  );
}

/** The tuple of a stored row: the checkpoint and metadata the serde loads, the writes read with them. */
export async function tupleOf(
  database: Queryable,
  serde: BaseCheckpointSaver["serde"],
  row: CheckpointRow,
): Promise<CheckpointTuple> {
  const here = {
    tenantId: undefined,
    rootId: undefined,
    threadId: row.thread_id,
    namespace: row.checkpoint_ns,
  };
  const tuple: CheckpointTuple = {
    config: configOf(here, row.checkpoint_id),
    checkpoint: checkpointOf(await serde.loadsTyped(row.checkpoint_type, row.checkpoint)),
    metadata: metadataOf(await serde.loadsTyped(row.metadata_type, row.metadata)),
    pendingWrites: await pendingWritesOf(database, serde, row),
  };
  return row.parent_checkpoint_id === null
    ? tuple
    : { ...tuple, parentConfig: configOf(here, row.parent_checkpoint_id) };
}
