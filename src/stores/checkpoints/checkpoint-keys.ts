import type { RunnableConfig } from "@langchain/core/runnables";
import {
  WRITES_IDX_MAP,
  type CheckpointListOptions,
  type CheckpointTuple,
} from "@langchain/langgraph-checkpoint";
import { z } from "zod";
import { firstRowOf, type Queryable } from "../../connection/query.js";

/**
 * Where a checkpoint is (agbossjs/agboss#1471, decision 61): the keys a saver call reads from its config, the tree it
 * belongs to and the config a stored checkpoint is named by. The rules are the core SQLite saver's: a missing
 * `tenant_id` is the default tenant, an empty or non-text one fails the call, a missing `root_execution_id` is the one the
 * thread's rows already store, else the thread id's first segment.
 */

/** The tenant of a run that names none (the core's `DEFAULT_TENANT_ID`, which the store entry does not export). */
export const DEFAULT_TENANT = "default";

/** A child thread is `<parentThreadId>/child/<executionId>` at any depth (ADR-0022, the core's `CHILD_THREAD_SEPARATOR`). */
const CHILD_THREAD = "/child/";

const Configurable = z.object({
  tenant_id: z.string().min(1).optional(),
  root_execution_id: z.string().min(1).optional(),
  thread_id: z.string().min(1).optional(),
  checkpoint_ns: z.string().optional(),
  checkpoint_id: z.string().min(1).optional(),
});

/** What a config names of a checkpoint; the tenant and the root only when it names them. */
export interface CheckpointKey {
  readonly tenantId: string | undefined;
  readonly rootId: string | undefined;
  readonly threadId: string;
  readonly namespace: string;
  /** The checkpoint id (absent = the latest, or for a `put` the parent). */
  readonly checkpointId: string | undefined;
}

/** The key a config names; a missing `thread_id` fails, naming the field. */
export function keyOf(config: RunnableConfig, operation: string): CheckpointKey {
  const configurable = Configurable.parse(config.configurable ?? {});
  if (configurable.thread_id === undefined) {
    throw new Error(
      `PostgresCheckpointSaver.${operation}: the config has no configurable.thread_id — every checkpoint belongs to a thread`,
    );
  }
  return {
    tenantId: configurable.tenant_id,
    rootId: configurable.root_execution_id,
    threadId: configurable.thread_id,
    namespace: configurable.checkpoint_ns ?? "",
    checkpointId: configurable.checkpoint_id,
  };
}

/** The tree a row belongs to. */
export interface CheckpointTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** The root of a thread nothing names or stores a root for: its id's first segment (a thread that is a child's names its parent's). */
const derivedRootOf = (threadId: string): string => {
  const [first = ""] = threadId.split(CHILD_THREAD, 1);
  return first === "" ? threadId : first;
};

/**
 * The tree of a call: what the config names, else what the thread's rows already store (the config `put` answers carries
 * both, but one from `getTuple` carries neither, and a thread's tree never changes), else the default tenant and the
 * thread id's first segment. Read in the write's own transaction, before the erased check, so a write that names
 * neither is checked against the tree its thread belongs to.
 */
export async function treeOf(database: Queryable, key: CheckpointKey): Promise<CheckpointTree> {
  if (key.tenantId !== undefined && key.rootId !== undefined)
    return { tenantId: key.tenantId, rootExecutionId: key.rootId };
  const stored = StoredTree.safeParse(
    await firstRowOf(
      database,
      "SELECT tenant_id, root_execution_id FROM agboss_checkpoints WHERE thread_id = $1 LIMIT 1",
      [key.threadId],
    ),
  );
  return {
    tenantId: key.tenantId ?? (stored.success ? stored.data.tenant_id : DEFAULT_TENANT),
    rootExecutionId:
      key.rootId ?? (stored.success ? stored.data.root_execution_id : derivedRootOf(key.threadId)),
  };
}

const StoredTree = z.object({ tenant_id: z.string(), root_execution_id: z.string() });

/** The config that names one stored checkpoint; a tenant or root the caller named stays in it, for the call that follows. */
export const configOf = (
  key: Pick<CheckpointKey, "tenantId" | "rootId" | "threadId" | "namespace">,
  checkpointId: string,
): RunnableConfig => ({
  configurable: {
    thread_id: key.threadId,
    checkpoint_ns: key.namespace,
    checkpoint_id: checkpointId,
    ...(key.tenantId === undefined ? {} : { tenant_id: key.tenantId }),
    ...(key.rootId === undefined ? {} : { root_execution_id: key.rootId }),
  },
});

/** The filter of `list(config, { before })`: a thread (or every thread), a namespace, an id, and the ids before one. */
export interface ListFilter {
  readonly threadId: string | undefined;
  readonly namespace: string | undefined;
  readonly checkpointId: string | undefined;
  readonly before: string | undefined;
}

export function listFilterOf(config: RunnableConfig, options: CheckpointListOptions): ListFilter {
  const filter = Configurable.parse(config.configurable ?? {});
  const before =
    options.before === undefined
      ? undefined
      : Configurable.parse(options.before.configurable ?? {});
  return {
    threadId: filter.thread_id,
    namespace: filter.checkpoint_ns,
    checkpointId: filter.checkpoint_id,
    before: before?.checkpoint_id,
  };
}

/** Whether a checkpoint's metadata has every field `list`'s `filter` asks for. */
export const matchesMetadata = (
  tuple: CheckpointTuple,
  options: CheckpointListOptions,
): boolean => {
  const metadata: Readonly<Record<string, unknown>> = tuple.metadata ?? {};
  return Object.entries(options.filter ?? {}).every(([key, value]) => metadata[key] === value);
};

/** The index of the `position`-th write of a task to `channel` (special channels: LangGraph's map, negative). */
export const writeIndexOf = (channel: string, position: number): number =>
  WRITES_IDX_MAP[channel] ?? position;
