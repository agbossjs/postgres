import {
  DataKey,
  ErasureKind,
  type DataMap,
  type DataMapCollection,
  type ErasureScope,
} from "@agboss/core";
import { rowsOf, type Queryable } from "../../connection/query.js";

/**
 * Which rows of a collection an erasure of a scope selects (agbossjs/agboss#1471, ADR-0037, D139): every key the collection
 * and the scope share, any one of them reaching a row — by its tree's root, by any execution of the tree, by the scope's
 * own key, by a thread of the scope — as a `WHERE` over the lists the erasure read once, before anything is deleted, from
 * the tree-fence rows it keeps (a crashed erasure reads the same lists again) and the records' thread owners.
 */

/** The condition of a selection and its parameters, from `$<first>` on. */
export interface Where {
  readonly sql: string;
  readonly values: readonly unknown[];
}

/** The trees, executions and threads a scope below a tenant reaches. */
export interface Reach {
  readonly scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>;
  readonly roots: readonly string[];
  readonly executions: readonly string[];
  /** The threads an owner holds: the union of the threads its fence rows name and the threads the records say it owns (D116). */
  readonly threads: readonly string[];
}

const strings = (rows: readonly unknown[], column: string): string[] =>
  rows.map((row) => String(Reflect.get(row as object, column)));

/** Reads the lists a scope below a tenant reaches: its fence rows' roots, their executions, an owner's threads. */
export async function reachOf(
  database: Queryable,
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
): Promise<Reach> {
  const [column, key] =
    scope.kind === ErasureKind.Owner ? ["owner_id", scope.ownerId] : ["thread_id", scope.threadId];
  const roots = strings(
    await rowsOf(
      database,
      `SELECT root_execution_id FROM agboss_tree_fences WHERE tenant_id = $1 AND ${column} = $2`,
      [scope.tenantId, key],
    ),
    "root_execution_id",
  );
  const executions = strings(
    await rowsOf(
      database,
      `SELECT execution_id FROM agboss_execution_ids WHERE tenant_id = $1 AND root_execution_id = ANY($2::text[])`,
      [scope.tenantId, roots],
    ),
    "execution_id",
  );
  // an owner's threads: the ones its fence rows name and the ones its records say it owns, both before the first delete (D116)
  const threads =
    scope.kind === ErasureKind.Owner
      ? strings(
          await rowsOf(
            database,
            `SELECT thread_id AS t FROM agboss_tree_fences WHERE tenant_id = $1 AND owner_id = $2 AND thread_id IS NOT NULL
             UNION SELECT id AS t FROM agboss_threads WHERE tenant_id = $1 AND owner = $2`,
            [scope.tenantId, scope.ownerId],
          ),
          "t",
        )
      : [scope.threadId];
  return { scope, roots, executions, threads };
}

/**
 * What an owner's threads add. A collection that carries the owner is selected by it (and by root and execution), never by a
 * thread id another claim named: of its rows only one that names no owner is the owner's by lying in such a thread, and a row
 * another owner names is never taken through a thread.
 */
const throughThreads = (thread: string, owner: string | undefined, threads: string): string => {
  const inThreads = `${thread} = ANY(${threads}::text[])`;
  return owner === undefined ? inThreads : `(${inThreads} AND COALESCE(${owner}, '') = '')`;
};

/** The `WHERE` of a collection below a tenant: any key it shares with the scope reaches a row. */
function belowTenant(
  collection: DataMapCollection,
  reach: Reach,
  first: number,
): Where | undefined {
  const { keys } = collection;
  const tenant = keys[DataKey.Tenant];
  if (tenant === undefined) return undefined;
  const values: unknown[] = [reach.scope.tenantId];
  const at = (value: unknown): string => {
    values.push(value);
    return `$${String(first + values.length - 1)}`;
  };
  const alternatives: string[] = [];
  const root = keys[DataKey.Root];
  if (root !== undefined) alternatives.push(`${root} = ANY(${at(reach.roots)}::text[])`);
  const execution = keys[DataKey.Execution];
  if (execution !== undefined)
    alternatives.push(`${execution} = ANY(${at(reach.executions)}::text[])`);
  const [ownKey, ownValue] =
    reach.scope.kind === ErasureKind.Owner
      ? [keys[DataKey.Owner], reach.scope.ownerId]
      : [keys[DataKey.Thread], reach.scope.threadId];
  if (ownKey !== undefined) alternatives.push(`${ownKey} = ${at(ownValue)}`);
  const thread = keys[DataKey.Thread];
  if (thread !== undefined && reach.scope.kind === ErasureKind.Owner)
    alternatives.push(throughThreads(thread, keys[DataKey.Owner], at(reach.threads)));
  if (alternatives.length === 0) return undefined;
  return { sql: `${tenant} = $${String(first)} AND (${alternatives.join(" OR ")})`, values };
}

/** A collection that hangs on a parent row: its columns, the parent collection and the parent's columns. */
interface ChildLink {
  readonly columns: readonly string[];
  readonly parent: string;
  readonly parentColumns: readonly string[];
}

/**
 * Collections the scope's keys cannot select (or not every way), reached through the parent row they hang on. A link by a
 * composite key names every column of it: a pause id is unique within a tenant, not across (D139).
 */
export const CHILDREN: Readonly<Record<string, ChildLink>> = {
  agboss_pause_notices: {
    columns: ["tenant_id", "pause_id"],
    parent: "agboss_pauses",
    parentColumns: ["tenant_id", "pause_id"],
  },
  agboss_a2a_messages: {
    columns: ["tenant_id", "task_id"],
    parent: "agboss_a2a_tasks",
    parentColumns: ["tenant_id", "task_id"],
  },
};

/** The link of a collection that hangs on a parent row, and the parent's collection when the map has it. */
function childOf(
  name: string,
  map: DataMap,
): { readonly link: ChildLink; readonly parent: DataMapCollection } | undefined {
  const link = CHILDREN[name];
  if (link === undefined) return undefined;
  const parent = map.collections[link.parent];
  return parent === undefined ? undefined : { link, parent };
}

/** The selections of a collection, each a `WHERE`: by its own keys, and through its parent. `undefined` when it cannot be reached. */
export function wheresOf(
  name: string,
  map: DataMap,
  scope: ErasureScope,
  reach: Reach | undefined,
): readonly Where[] | undefined {
  const collection = map.collections[name];
  if (collection === undefined) return undefined;
  if (reach === undefined) {
    const tenant = collection.keys[DataKey.Tenant];
    return tenant === undefined ? undefined : [{ sql: `${tenant} = $1`, values: [scope.tenantId] }];
  }
  const found: Where[] = [];
  const direct = belowTenant(collection, reach, 1);
  if (direct !== undefined) found.push(direct);
  const child = childOf(name, map);
  if (child !== undefined) {
    const via = belowTenant(child.parent, reach, 1);
    if (via !== undefined)
      found.push({
        sql: `(${child.link.columns.join(", ")}) IN (SELECT ${child.link.parentColumns.join(", ")} FROM ${child.link.parent} WHERE ${via.sql})`,
        values: via.values,
      });
  }
  return found.length === 0 ? undefined : found;
}
